import { promises as fs } from "node:fs";
import { requireSsdUpdateAdmission } from "./ssd-update-admission";

const root = "/run/homecloud/maintenance";
const marker = root + "/maintenance.inhibit";
const edge = `${root}/site-edge.pending.json`;
const qualified = { isDirectory: () => true, uid: 0, gid: 0, mode: 0o40711 };
const missing = Object.assign(new Error("not found"), { code: "ENOENT" });
const denied = Object.assign(new Error("cannot check"), { code: "EACCES" });
const oldFlag = process.env.HOMECLOUD_MAINTENANCE_REQUIRED;

beforeEach(() => { process.env.HOMECLOUD_MAINTENANCE_REQUIRED = "1"; });
afterEach(() => {
  jest.restoreAllMocks();
  if (oldFlag === undefined) delete process.env.HOMECLOUD_MAINTENANCE_REQUIRED;
  else process.env.HOMECLOUD_MAINTENANCE_REQUIRED = oldFlag;
});

it("checks the live inhibit after it acquires the shared transaction lock", async () => {
  const events: string[] = [];
  const query = jest.fn(async () => { events.push("sql"); return [{ acquired: true }]; });
  jest.spyOn(fs, "lstat").mockImplementation(async path => {
    if (path === root) return qualified as never;
    expect(path).toBe(marker);
    events.push("marker");
    return {} as never;
  });
  await expect(requireSsdUpdateAdmission({ query: query as Parameters<typeof requireSsdUpdateAdmission>[0]["query"] })).rejects.toMatchObject({
    response: { code: "SSD_UPLOAD_ADMISSION_PAUSED" },
  });
  expect(events).toEqual(["sql", "marker"]);
});

it("permits admission after the exact inhibit is removed", async () => {
  const query = jest.fn(async (sql: string) => sql.includes("manual_paused") ? [{ manual_paused: false }] : [{ acquired: true }]);
  jest.spyOn(fs, "lstat").mockImplementation(async path => {
    if (path === root) return qualified as never;
    throw missing;
  });
  await expect(requireSsdUpdateAdmission({ query: query as Parameters<typeof requireSsdUpdateAdmission>[0]["query"] })).resolves.toBeUndefined();
});

it("does not interpret absent mount or inspection failure as an absent inhibit", async () => {
  const query = jest.fn(async (sql: string) => sql.includes("manual_paused") ? [{ manual_paused: false }] : [{ acquired: true }]);
  for (const [failPath, error] of [[root, missing], [marker, denied]] as const) {
    jest.spyOn(fs, "lstat").mockImplementation(async path => {
      if (path === failPath) throw error;
      return qualified as never;
    });
    await expect(requireSsdUpdateAdmission({ query: query as Parameters<typeof requireSsdUpdateAdmission>[0]["query"] })).rejects.toMatchObject({
      response: { code: "SSD_UPLOAD_ADMISSION_UNAVAILABLE" },
    });
    jest.restoreAllMocks();
  }
});

it("denies new admissions for durable site-edge intent even without the old inhibitor", async () => {
  const query = jest.fn(async (_sql: string) => [{ acquired: true }]);
  jest.spyOn(fs, "lstat").mockImplementation(async path => {
    if (path === root) return qualified as never;
    if (path === marker) throw missing;
    if (path === edge) return {} as never; // any object, including broken symlink, closes admission
    throw Error("unexpected path");
  });
  await expect(requireSsdUpdateAdmission({ query: query as Parameters<typeof requireSsdUpdateAdmission>[0]["query"] })).rejects.toMatchObject({
    response: { code: "SSD_UPLOAD_ADMISSION_PAUSED" },
  });
});

it("denies writes while a durable NAS capture activation is pending, including before inhibit publication or during restart", async () => {
  const query = jest.fn(async (_sql: string) => [{ acquired: true }]);
  jest.spyOn(fs, "lstat").mockImplementation(async path => {
    if (path === root) return qualified as never;
    if (path === marker || path === edge) throw missing;
    if (path === root + "/nfs-capture.pending.json") return {} as never;
    throw Error("unexpected path");
  });
  await expect(requireSsdUpdateAdmission({ query: query as Parameters<typeof requireSsdUpdateAdmission>[0]["query"] })).rejects.toMatchObject({
    response: { code: "SSD_UPLOAD_ADMISSION_PAUSED" },
  });
});
