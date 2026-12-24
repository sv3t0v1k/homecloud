import { promises as fs } from 'node:fs';
import type { DataSource } from 'typeorm';
import { UploadMaintenanceService } from './upload-maintenance.service';
import { requireSsdUpdateAdmission } from './ssd-update-admission';

const admin = { userId: 7, sessionVersion: '1' };
const root = '/run/homecloud/maintenance';
const before = process.env.HOMECLOUD_MAINTENANCE_REQUIRED;
afterEach(() => { jest.restoreAllMocks(); if (before === undefined) delete process.env.HOMECLOUD_MAINTENANCE_REQUIRED; else process.env.HOMECLOUD_MAINTENANCE_REQUIRED = before; });
function fixture(role = 'ADMIN') {
  const state = { paused: false, locked: false, pending: 2, empty: false };
  const tx = {
    findOne: jest.fn(async () => ({ id: 7, sessionVersion: '1', isActive: true, role })),
    query: jest.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('pg_try_advisory_xact_lock_shared')) return [{ acquired: !state.locked }];
      if (sql.includes('SET LOCAL lock_timeout')) return [];
      if (sql.includes('pg_advisory_xact_lock(')) { if (state.locked) throw Object.assign(new Error(), { code: '55P03' }); return []; }
      if (sql.includes('UPDATE upload_admission_settings')) { state.paused = values![0] as boolean; return [{ manual_paused: state.paused }]; }
      if (sql.includes('SELECT manual_paused')) return state.empty ? [] : [{ manual_paused: state.paused }];
      if (sql.includes('FROM upload_sessions')) return [{ pending: state.pending }];
      throw Error('unexpected query: ' + sql);
    }),
  };
  const db = { transaction: (work: (arg: typeof tx) => unknown) => work(tx) } as unknown as DataSource;
  return { tx, state, service: new UploadMaintenanceService(db) };
}
it('rejects new admissions during manual pause and accepts after resume', async () => {
  const { tx, state, service } = fixture();
  expect(await service.set(admin, true)).toEqual({ manualPaused: true, hostInhibited: false, coordinationBusy: false, pending: 2 });
  await expect(requireSsdUpdateAdmission(tx as never)).rejects.toMatchObject({ status: 503, response: { code: 'UPLOAD_MAINTENANCE_PAUSED' } });
  state.pending = 0;
  expect(await service.status(admin)).toMatchObject({ manualPaused: true, pending: 0 });
  await service.set(admin, false);
  await expect(requireSsdUpdateAdmission(tx as never)).resolves.toBeUndefined();
});
it('never clears the actual host inhibit when releasing a manual pause', async () => {
  process.env.HOMECLOUD_MAINTENANCE_REQUIRED = '1';
  jest.spyOn(fs, 'lstat').mockImplementation(async path => path === root ? { isDirectory: () => true, uid: 0, gid: 0, mode: 0o40711 } as never : {} as never);
  const { tx, state, service } = fixture();
  state.paused = true;
  expect(await service.set(admin, false)).toMatchObject({ manualPaused: false, hostInhibited: true });
  await expect(requireSsdUpdateAdmission(tx as never)).rejects.toMatchObject({ status: 503, response: { code: 'SSD_UPLOAD_ADMISSION_PAUSED' } });
});
it('distinguishes a busy coordination lock from a live automatic marker and does not override either', async () => {
  const { state, service } = fixture(); state.locked = true;
  expect(await service.status(admin)).toMatchObject({ hostInhibited: false, coordinationBusy: true });
  await expect(service.set(admin, true)).rejects.toMatchObject({ status: 409 });
  expect(state.paused).toBe(false);
});
it('refuses non-admin or stale identity before reading state or mutating it', async () => {
  const { tx, service } = fixture('USER');
  await expect(service.status(admin)).rejects.toMatchObject({ status: 403 });
  await expect(service.set(admin, true)).rejects.toMatchObject({ status: 403 });
  await expect(service.set({ ...admin, sessionVersion: '2' }, true)).rejects.toMatchObject({ status: 401 });
  expect(tx.query).not.toHaveBeenCalled();
});
it('missing policy must not reopen admissions or claim a known status', async () => {
  const { state, tx, service } = fixture(); state.empty = true;
  await expect(requireSsdUpdateAdmission(tx as never)).rejects.toMatchObject({ status: 503 });
  await expect(service.status(admin)).rejects.toMatchObject({ status: 503 });
});
