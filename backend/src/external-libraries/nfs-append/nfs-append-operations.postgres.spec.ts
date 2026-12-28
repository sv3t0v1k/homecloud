import { randomUUID, createHash } from "node:crypto";
import { DataSource } from "typeorm";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { prepareAppend } from "./nfs-append-intent";
import {
  NfsAppendChildSupervisor,
  type AppendWorkerClaim,
  type AppendWorkerAction,
} from "./nfs-append-supervision";
import {
  AppendOperationRepository,
  createNfsAppendOperationsSchema,
  type AppendOperation,
} from "./nfs-append-operations";
import { visibleNfsAppendEntry } from "./nfs-append-read-policy";

const socket = process.env.HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET;
const pg = socket ? describe : describe.skip;
const p = parseNfsAppendProfile({
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "1".repeat(64),
  markerHandleSha256: "2".repeat(64),
  markerSha256: "3".repeat(64),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
});
const p2 = parseNfsAppendProfile({
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas-two",
  server: "10.77.0.2",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "a".repeat(64),
  markerHandleSha256: "b".repeat(64),
  markerSha256: "c".repeat(64),
  stagingHandleSha256: "d".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "e".repeat(64),
});
const sha = createHash("sha256").update("abc").digest("hex");
const fh = "6".repeat(64);
const auth = () => ({ authorizationId: randomUUID(), accessRevision: "17" });
function ref(o: AppendOperation) {
  return {
    operationId: o.reservation.operationId,
    ownerId: o.reservation.ownerId,
  };
}
function prepared(o: AppendOperation) {
  return prepareAppend(p, o.reservation, {
    kind: "file",
    handleSha256: fh,
    nlink: 1,
    sha256: sha,
    size: "3",
  });
}
const supervisor = new NfsAppendChildSupervisor();
function reply(
  claim: AppendWorkerClaim,
  result: unknown,
  override: Record<string, unknown> = {},
) {
  const payload = JSON.stringify({
    claimId: claim.claimId,
    operationId: claim.operationId,
    ownerId: claim.ownerId,
    sourceIdentity: claim.sourceIdentity,
    intentDigest: claim.intentDigest,
    result,
    ...override,
  });
  return supervisor.run(
    claim,
    {
      file: process.execPath,
      args: ["-e", "process.stdout.write(process.argv[1])", payload],
    },
    2000,
  );
}
function lost(claim: AppendWorkerClaim) {
  return supervisor.run(
    claim,
    { file: process.execPath, args: ["-e", "process.exit(73)"] },
    2000,
  );
}
pg("draft durable NFS append operations (actual isolated PG)", () => {
  let db: DataSource;
  let repo: AppendOperationRepository;
  beforeAll(async () => {
    // Only the dedicated temporary Unix socket initialized for this suite.
    if (
      !/^\/tmp\/hc110-nfs-append-ops-pg\.[A-Za-z0-9]+\/socket$/.test(
        socket ?? "",
      )
    )
      throw Error("refusing non-fixture database");
    db = new DataSource({
      type: "postgres",
      host: socket,
      port: 55439,
      username: "fixture",
      database: "postgres",
      entities: [],
      synchronize: false,
    });
    await db.initialize();
  });
  beforeEach(async () => {
    await db.query("DROP TABLE IF EXISTS nfs_append_operations");
    await createNfsAppendOperationsSchema(db);
    repo = new AppendOperationRepository(
      db,
      undefined,
      async (manager) => {
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        return true;
      },
      async () => true,
    );
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query("DROP TABLE IF EXISTS nfs_append_operations");
      await db.destroy();
    }
  });
  const request = () => ({
    operationId: randomUUID(),
    finalName: "report.txt",
    sha256: sha,
    size: "3",
  });
  async function reserve() {
    return repo.reserve(p, "18", request());
  }
  async function stage(o: AppendOperation) {
    const c = await repo.claim(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "stage",
    );
    return repo.finish(
      p,
      ref(c),
      await reply(c.claim!, { state: "prepared", prepared: prepared(o) }),
    );
  }
  it("isolates resumable capture rows from all legacy journal paths", async () => {
    const r = request();
    const reservation = await repo.reserve(p, "18", r);
    const capture = {
      stageHandleSha256: null,
      allocated: false,
      cursor: { size: "3", offset: "0", last: null },
      pendingPart: null,
      cancelRequested: false,
    };
    await expect(
      db.query(
        "UPDATE nfs_append_operations SET protocol='append-resumable-v1',capture=$2,stage_allowed=false WHERE operation_id=$1",
        [r.operationId, JSON.stringify(capture)],
      ),
    ).rejects.toThrow();
    const id = randomUUID();
    const next = {
      ...reservation.reservation,
      operationId: id,
      stageName: "hc-" + id.replace(/-/g, ""),
    };
    await db.query(
      `INSERT INTO nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,protocol,capture,stage_allowed)
       VALUES($1,18,$2,$3,$4,'append-resumable-v1',$5,false)`,
      [
        id,
        p.identity,
        next.stageName,
        JSON.stringify(next),
        JSON.stringify(capture),
      ],
    );
    const captureRef = { operationId: id, ownerId: "18" };
    expect(await repo.load(p, captureRef)).toBeNull();
    await expect(
      repo.reserve(p, "18", { ...r, operationId: id }),
    ).rejects.toThrow();
    await expect(
      repo.claim(p, captureRef, "0", supervisor.generationId, "stage"),
    ).rejects.toThrow();
    await expect(
      repo.cancelReserved(p, captureRef, "0", async () => true),
    ).rejects.toThrow();
    await expect(
      db.query(
        "UPDATE nfs_append_operations SET protocol='append-v3',capture=NULL WHERE operation_id=$1",
        [id],
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "UPDATE nfs_append_operations SET capture='{}'::jsonb WHERE operation_id=$1",
        [id],
      ),
    ).rejects.toThrow();
    await expect(
      db.query(
        "UPDATE nfs_append_operations SET phase='done' WHERE operation_id=$1",
        [id],
      ),
    ).rejects.toThrow();
    expect(
      await db.query(
        "SELECT protocol,revision::text FROM nfs_append_operations WHERE operation_id=$1",
        [id],
      ),
    ).toEqual([{ protocol: "append-resumable-v1", revision: "0" }]);
  });
  it("durably binds resumable claims, exact part retry and publication", async () => {
    const captureRepo = new AppendOperationRepository(
      db,
      undefined,
      async () => true,
      async () => true,
      "append-resumable-v1",
    );
    const r = request();
    let o = await captureRepo.reserve(p, "18", r);
    expect(o.capture?.cursor.offset).toBe("0");
    await expect(
      captureRepo.claim(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        "stage",
      ),
    ).rejects.toThrow();
    const step = async (
      action: AppendWorkerAction,
      result: unknown,
      part?: unknown,
    ) => {
      o = await captureRepo.claimCapture(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        action,
        part,
      );
      o = await captureRepo.finish(
        p,
        ref(o),
        result === null ? await lost(o.claim!) : await reply(o.claim!, result),
      );
    };
    await step("capture-create", { state: "created", stageHandleSha256: fh });
    expect(o.capture?.stageHandleSha256).toBe(fh);
    await step("capture-allocate", null);
    expect(o.capture?.allocated).toBe(false);
    await step("capture-allocate", { state: "allocated" });
    expect(o.capture?.allocated).toBe(true);
    const part = { offset: "0", bytes: 3, sha256: sha };
    await step("capture-chunk", null, part);
    expect(o.capture?.pendingPart).toEqual(part);
    expect(o.capture?.cursor.offset).toBe("0");
    await expect(
      captureRepo.claimCapture(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        "capture-chunk",
        { ...part, sha256: "f".repeat(64) },
      ),
    ).rejects.toThrow();
    const cursor = { size: "3", offset: "3", last: part };
    await step("capture-chunk", { state: "written", cursor }, part);
    expect(o.capture?.cursor).toEqual(cursor);
    expect(o.capture?.pendingPart).toBeNull();
    await step("capture-chunk", { state: "written", cursor }, part);
    await step("capture-verify", { state: "prepared", prepared: prepared(o) });
    expect(o.phase).toBe("prepared");
    await expect(repo.load(p, ref(o))).resolves.toBeNull();
    expect((await repo.pendingVisibility(p)).handles).toContain(fh);
    o = await captureRepo.claimPublish(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      async () => auth(),
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "linked" }),
    );
    o = await captureRepo.claim(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "reconcile",
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "done" }),
    );
    expect(o.phase).toBe("done");
    expect((await repo.pendingVisibility(p)).handles).not.toContain(fh);
  });
  it("never adopts a stage when CREATE receipt is lost; cancellation intent is sticky", async () => {
    const captureRepo = new AppendOperationRepository(
      db,
      undefined,
      async () => true,
      async () => true,
      "append-resumable-v1",
    );
    let o = await captureRepo.reserve(p, "18", request());
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-create",
    );
    o = await captureRepo.finish(p, ref(o), await lost(o.claim!));
    for (const action of [
      "capture-create",
      "capture-allocate",
      "capture-cancel",
    ] as const)
      await expect(
        captureRepo.claimCapture(
          p,
          ref(o),
          o.revision,
          supervisor.generationId,
          action,
        ),
      ).rejects.toThrow();
    o = await captureRepo.reserve(p, "18", request());
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-create",
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "created", stageHandleSha256: fh }),
    );
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-cancel",
      undefined,
      async () => true,
    );
    o = await captureRepo.finish(p, ref(o), await lost(o.claim!));
    expect(o.capture?.cancelRequested).toBe(true);
    await expect(
      captureRepo.claimCapture(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        "capture-allocate",
      ),
    ).rejects.toThrow();
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-cancel",
      undefined,
      async () => true,
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "cancelled" }),
    );
    expect(o.phase).toBe("cancelled");
  });
  it("cancels only an unspent reservation or exact pre-publication stage", async () => {
    const captureRepo = new AppendOperationRepository(
      db,
      undefined,
      async () => true,
      async () => true,
      "append-resumable-v1",
    );
    let o = await captureRepo.reserve(p, "18", request());
    o = await captureRepo.cancelEmptyCapture(
      p,
      ref(o),
      o.revision,
      async () => true,
    );
    expect(o.phase).toBe("cancelled");
    o = await captureRepo.reserve(p, "18", request());
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-create",
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "created", stageHandleSha256: fh }),
    );
    expect((await repo.pendingVisibility(p)).handles).toContain(fh);
    await expect(
      captureRepo.cancelEmptyCapture(p, ref(o), o.revision, async () => true),
    ).rejects.toThrow();
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-allocate",
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "allocated" }),
    );
    const part = { offset: "0", bytes: 3, sha256: sha };
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-chunk",
      part,
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, {
        state: "written",
        cursor: {
          size: "3",
          offset: "3",
          last: { ...part, sha256: "f".repeat(64) },
        },
      }),
    );
    expect(o.capture?.cursor.offset).toBe("0");
    expect(o.holdReason).toBe("uncertain");
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-chunk",
      part,
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, {
        state: "written",
        cursor: { size: "3", offset: "3", last: part },
      }),
    );
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-verify",
    );
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "prepared", prepared: prepared(o) }),
    );
    o = await captureRepo.claimCapture(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "capture-cancel",
      undefined,
      async () => true,
    );
    expect(o.prepared).toBeNull();
    o = await captureRepo.finish(
      p,
      ref(o),
      await reply(o.claim!, { state: "cancelled" }),
    );
    expect(o.phase).toBe("cancelled");
    expect((await repo.pendingVisibility(p)).handles).not.toContain(fh);
  });
  it("reservation is idempotent and owner/source bound; concurrent different input cannot replace", async () => {
    const owner = "17",
      r = request();
    const [a, b] = await Promise.all([
      repo.reserve(p, owner, r),
      repo.reserve(p, owner, r),
    ]);
    expect(a).toEqual(b);
    expect(a.phase).toBe("reserved");
    expect(a.revision).toBe("0");
    await expect(
      repo.reserve(p, owner, { ...r, finalName: "other" }),
    ).rejects.toThrow();
    await expect(repo.reserve(p, "18", r)).rejects.toThrow();
    await expect(repo.reserve(p2, owner, r)).rejects.toThrow();
    expect(
      await repo.load(p, { operationId: r.operationId, ownerId: "18" }),
    ).toBeNull();
    expect(
      await repo.load(p2, { operationId: r.operationId, ownerId: owner }),
    ).toBeNull();
  });
  it("cancels only proved empty reserved operation, retains tombstone and never replays", async () => {
    const o = await reserve();
    const stopped = await repo.cancelReserved(
      p,
      ref(o),
      o.revision,
      async () => true,
    );
    expect(stopped.phase).toBe("cancelled");
    expect(stopped.stageAllowed).toBe(false);
    await expect(
      repo.claim(p, ref(o), stopped.revision, supervisor.generationId, "stage"),
    ).rejects.toThrow();
    await expect(
      repo.claim(
        p,
        ref(o),
        stopped.revision,
        supervisor.generationId,
        "inspect",
      ),
    ).rejects.toThrow();
    const pending = await reserve();
    const c = await repo.claim(
      p,
      ref(pending),
      pending.revision,
      supervisor.generationId,
      "stage",
    );
    await expect(
      repo.cancelReserved(p, ref(c), c.revision, async () => true),
    ).rejects.toThrow();
    const uncertain = await repo.finish(p, ref(c), await lost(c.claim!));
    await expect(
      repo.cancelReserved(
        p,
        ref(uncertain),
        uncertain.revision,
        async () => true,
      ),
    ).rejects.toThrow();
    const q = await repo.claim(
      p,
      ref(uncertain),
      uncertain.revision,
      supervisor.generationId,
      "inspect",
    );
    const missing = await repo.finish(
      p,
      ref(q),
      await reply(q.claim!, { state: "missing" }),
    );
    expect(missing.stageAllowed).toBe(true);
    await expect(
      repo.cancelReserved(p, ref(missing), missing.revision, async () => false),
    ).rejects.toThrow();
    await expect(
      repo.cancelReserved(p, ref(missing), missing.revision, async () => true),
    ).resolves.toMatchObject({ phase: "cancelled", stageAllowed: false });
  });
  it("requires explicitly authorized exact positive conflict; lost discard ACK cannot permit LINK again and preserves terminal intent", async () => {
    const prepared = await stage(await reserve()),
      r = ref(prepared),
      foreign = "9".repeat(64);
    await expect(
      repo.claimDiscardConflict(
        p,
        r,
        prepared.revision,
        supervisor.generationId,
        async () => true,
      ),
    ).rejects.toThrow();
    const linked = await repo.claimPublish(
      p,
      r,
      prepared.revision,
      supervisor.generationId,
      async () => auth(),
    );
    const waiting = await repo.finish(
      p,
      r,
      await reply(linked.claim!, { state: "exists" }),
    );
    const rec = await repo.claim(
      p,
      r,
      waiting.revision,
      supervisor.generationId,
      "reconcile",
    );
    const conflict = await repo.finish(
      p,
      r,
      await reply(rec.claim!, {
        state: "conflict-keep-stage",
        foreignHandleSha256: foreign,
      }),
    );
    expect(conflict.conflictFinalHandleSha256).toBe(foreign);
    await expect(
      repo.claimDiscardConflict(
        p,
        r,
        conflict.revision,
        supervisor.generationId,
        async () => false,
      ),
    ).rejects.toThrow();
    const discard = await repo.claimDiscardConflict(
      p,
      r,
      conflict.revision,
      supervisor.generationId,
      async () => true,
    );
    expect(discard.conflictDiscardApproved).toBe(true);
    await expect(
      repo.claim(p, r, discard.revision, supervisor.generationId, "reconcile"),
    ).rejects.toThrow();
    const unknown = await repo.finish(p, r, await lost(discard.claim!));
    expect(unknown.conflictDiscardApproved).toBe(true);
    expect(unknown.conflictFinalHandleSha256).toBe(foreign);
    await expect(
      repo.claimPublish(
        p,
        r,
        unknown.revision,
        supervisor.generationId,
        async () => auth(),
      ),
    ).rejects.toThrow();
    await expect(
      repo.claim(p, r, unknown.revision, supervisor.generationId, "reconcile"),
    ).rejects.toThrow();
    const retry = await repo.claimDiscardConflict(
      p,
      r,
      unknown.revision,
      supervisor.generationId,
      async () => true,
    );
    const wrong = await repo.finish(
      p,
      r,
      await reply(retry.claim!, {
        state: "discarded",
        foreignHandleSha256: "8".repeat(64),
      }),
    );
    expect(wrong.phase).toBe("publishing");
    const again = await repo.claimDiscardConflict(
      p,
      r,
      wrong.revision,
      supervisor.generationId,
      async () => true,
    );
    const final = await repo.finish(
      p,
      r,
      await reply(again.claim!, {
        state: "discarded",
        foreignHandleSha256: foreign,
      }),
    );
    expect(final.phase).toBe("cancelled");
    expect(final.intent).toEqual(conflict.intent);
    expect(final.conflictFinalHandleSha256).toBe(foreign);
    expect(final.claim).toBeNull();
    await expect(
      repo.claimDiscardConflict(
        p,
        r,
        final.revision,
        supervisor.generationId,
        async () => true,
      ),
    ).rejects.toThrow();
    expect((await repo.pendingVisibility(p)).handles).toEqual([]);
  });
  it("CREATE admission is DB-only and mandatory even with intact reservation", async () => {
    const noReserve = new AppendOperationRepository(db);
    await expect(noReserve.reserve(p, "17", request())).rejects.toThrow();
    const [{ n }] = await db.query(
      "SELECT count(*)::int AS n FROM nfs_append_operations",
    );
    expect(n).toBe(0);
    const o = await reserve();
    const noAdmission = new AppendOperationRepository(db);
    await expect(
      noAdmission.claim(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        "stage",
      ),
    ).rejects.toThrow();
    expect((await repo.load(p, ref(o)))?.claim).toBeNull();
    const deny = new AppendOperationRepository(
      db,
      undefined,
      async (manager) => {
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        await manager.query("SELECT 1");
        return false;
      },
    );
    await expect(
      deny.claim(p, ref(o), o.revision, supervisor.generationId, "stage"),
    ).rejects.toThrow();
    expect((await repo.load(p, ref(o)))?.stageAllowed).toBe(true);
  });
  it("one operation claim is durable CAS; forged/replayed receipt cannot release it, independent owner not blocked", async () => {
    const o = await reserve(),
      other = await reserve();
    const outputs = await Promise.allSettled([
      repo.claim(p, ref(o), o.revision, supervisor.generationId, "stage"),
      repo.claim(p, ref(o), o.revision, supervisor.generationId, "stage"),
    ]);
    const active = outputs.filter((x) => x.status === "fulfilled");
    expect(active).toHaveLength(1);
    const c = (active[0] as PromiseFulfilledResult<AppendOperation>).value;
    const independent = await repo.claim(
      p,
      ref(other),
      other.revision,
      supervisor.generationId,
      "stage",
    );
    expect(independent.claim).not.toBeNull();
    await expect(
      repo.finish(p, ref(o), { claim: c.claim, stdout: "forged", exitCode: 0 }),
    ).rejects.toThrow();
    const recovered = new AppendOperationRepository(db);
    expect((await recovered.load(p, ref(o)))?.claim).toEqual(c.claim);
    await expect(
      recovered.claim(
        p,
        ref(o),
        c.revision,
        supervisor.generationId,
        "inspect",
      ),
    ).rejects.toThrow();
    const witness = await reply(c.claim!, {
      state: "prepared",
      prepared: prepared(o),
    });
    const ready = await recovered.finish(p, ref(o), witness);
    expect(ready.phase).toBe("prepared");
    expect(ready.claim).toBeNull();
    await expect(repo.finish(p, ref(o), witness)).rejects.toThrow();
    await expect(repo.finish(p, ref(other), witness)).rejects.toThrow();
    await repo.finish(p, ref(other), await lost(independent.claim!));
  });
  it("lost prepare ACK consumes CREATE allowance; only verified inspect may reenable missing or record prepared", async () => {
    const o = await reserve();
    const c = await repo.claim(
      p,
      ref(o),
      o.revision,
      supervisor.generationId,
      "stage",
    );
    const unknown = await repo.finish(p, ref(o), await lost(c.claim!));
    expect(unknown.phase).toBe("reserved");
    expect(unknown.stageAllowed).toBe(false);
    expect(unknown.claim).toBeNull();
    await expect(
      repo.claim(p, ref(o), unknown.revision, supervisor.generationId, "stage"),
    ).rejects.toThrow();
    const inspect = await repo.claim(
      p,
      ref(o),
      unknown.revision,
      supervisor.generationId,
      "inspect",
    );
    const missing = await repo.finish(
      p,
      ref(o),
      await reply(inspect.claim!, { state: "missing" }),
    );
    expect(missing.stageAllowed).toBe(true);
    const second = await repo.claim(
      p,
      ref(o),
      missing.revision,
      supervisor.generationId,
      "stage",
    );
    const lostAgain = await repo.finish(p, ref(o), await lost(second.claim!));
    const i2 = await repo.claim(
      p,
      ref(o),
      lostAgain.revision,
      supervisor.generationId,
      "inspect",
    );
    const hold = await repo.finish(
      p,
      ref(o),
      await reply(i2.claim!, { state: "hold" }),
    );
    expect(hold.stageAllowed).toBe(false);
    expect(hold.holdReason).toBe("partial-stage");
    const i3 = await repo.claim(
      p,
      ref(o),
      hold.revision,
      supervisor.generationId,
      "inspect",
    );
    const ready = await repo.finish(
      p,
      ref(o),
      await reply(i3.claim!, { state: "prepared", prepared: prepared(o) }),
    );
    expect(ready.phase).toBe("prepared");
    expect(ready.prepared).toEqual(prepared(o));
  });
  it("publish admission commits intent, LINK cannot retry blindly, recovery+new ACL keeps exact immutable intent", async () => {
    const ready = await stage(await reserve());
    await expect(
      repo.authorizePublish(
        p,
        ref(ready),
        ready.revision,
        supervisor.generationId,
        async () => null,
      ),
    ).rejects.toThrow();
    const admission = await repo.authorizePublish(
      p,
      ref(ready),
      ready.revision,
      supervisor.generationId,
      async (manager) => {
        expect(manager.queryRunner?.isTransactionActive).toBe(true);
        await manager.query("SELECT 1");
        return auth();
      },
    );
    expect(admission.phase).toBe("publishing");
    expect(admission.linkAllowed).toBe(true);
    const intent = admission.intent;
    expect(intent).not.toBeNull();
    const link = await repo.claim(
      p,
      ref(admission),
      admission.revision,
      supervisor.generationId,
      "link",
    );
    expect(link.linkAllowed).toBe(false);
    expect(link.claim?.intentDigest).toBe(intent?.intentDigest);
    const unknown = await repo.finish(p, ref(link), await lost(link.claim!));
    await expect(
      repo.claim(
        p,
        ref(unknown),
        unknown.revision,
        supervisor.generationId,
        "link",
      ),
    ).rejects.toThrow();
    await expect(
      repo.authorizeRetry(
        p,
        ref(unknown),
        unknown.revision,
        supervisor.generationId,
        async () => auth(),
      ),
    ).rejects.toThrow();
    const rec = await repo.claim(
      p,
      ref(unknown),
      unknown.revision,
      supervisor.generationId,
      "reconcile",
    );
    const retry = await repo.finish(
      p,
      ref(rec),
      await reply(rec.claim!, { state: "retry-exact-intent" }),
    );
    expect(retry.intent).toEqual(intent);
    expect(retry.linkAllowed).toBe(false);
    await expect(
      repo.authorizeRetry(
        p,
        ref(retry),
        retry.revision,
        supervisor.generationId,
        async () => null,
      ),
    ).rejects.toThrow();
    const again = await repo.authorizeRetry(
      p,
      ref(retry),
      retry.revision,
      supervisor.generationId,
      async () => auth(),
    );
    expect(again.intent).toEqual(intent);
    expect(again.linkAllowed).toBe(true);
    const l2 = await repo.claim(
      p,
      ref(again),
      again.revision,
      supervisor.generationId,
      "link",
    );
    const linked = await repo.finish(
      p,
      ref(l2),
      await reply(l2.claim!, { state: "linked" }),
    );
    expect(linked.phase).toBe("publishing");
    const r2 = await repo.claim(
      p,
      ref(linked),
      linked.revision,
      supervisor.generationId,
      "reconcile",
    );
    const done = await repo.finish(
      p,
      ref(r2),
      await reply(r2.claim!, { state: "done" }),
    );
    expect(done.phase).toBe("done");
    expect(done.intent).toEqual(intent);
    expect(done.claim).toBeNull();
    await expect(
      repo.claim(p, ref(done), done.revision, supervisor.generationId, "link"),
    ).rejects.toThrow();
  });
  it("unused committed LINK admission cannot be consumed by a restarted generation", async () => {
    const ready = await stage(await reserve());
    const admitted = await repo.authorizePublish(
      p,
      ref(ready),
      ready.revision,
      supervisor.generationId,
      async () => auth(),
    );
    const restarted = new NfsAppendChildSupervisor();
    await expect(
      repo.claim(
        p,
        ref(admitted),
        admitted.revision,
        restarted.generationId,
        "link",
      ),
    ).rejects.toThrow();
    const rec = await repo.claim(
      p,
      ref(admitted),
      admitted.revision,
      restarted.generationId,
      "reconcile",
    );
    const envelope = (claim: AppendWorkerClaim, result: unknown) =>
      JSON.stringify({
        claimId: claim.claimId,
        operationId: claim.operationId,
        ownerId: claim.ownerId,
        sourceIdentity: claim.sourceIdentity,
        intentDigest: claim.intentDigest,
        result,
      });
    const proof = await restarted.run(
      rec.claim!,
      {
        file: process.execPath,
        args: [
          "-e",
          "process.stdout.write(process.argv[1])",
          envelope(rec.claim!, { state: "retry-exact-intent" }),
        ],
      },
      2000,
    );
    const retry = await repo.finish(p, ref(rec), proof);
    const admittedAgain = await repo.authorizeRetry(
      p,
      ref(retry),
      retry.revision,
      restarted.generationId,
      async () => auth(),
    );
    expect(admittedAgain.intent).toEqual(admitted.intent);
    await expect(
      repo.claim(
        p,
        ref(admittedAgain),
        admittedAgain.revision,
        supervisor.generationId,
        "link",
      ),
    ).rejects.toThrow();
    const link = await repo.claim(
      p,
      ref(admittedAgain),
      admittedAgain.revision,
      restarted.generationId,
      "link",
    );
    await repo.finish(
      p,
      ref(link),
      await restarted.run(
        link.claim!,
        { file: process.execPath, args: ["-e", "process.exit(73)"] },
        2000,
      ),
    );
  });
  it("wrong child envelope remains uncertain; no cross-claim prepared adoption", async () => {
    const o = await reserve(),
      c = await repo.claim(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        "stage",
      );
    const wrong = await reply(
      c.claim!,
      { state: "prepared", prepared: prepared(o) },
      { claimId: randomUUID() },
    );
    const result = await repo.finish(p, ref(o), wrong);
    expect(result.phase).toBe("reserved");
    expect(result.stageAllowed).toBe(false);
    expect(result.prepared).toBeNull();
    expect(result.holdReason).toBe("uncertain");
  });
  it("orphaned durable claim never expires or frees itself, explicit trusted generation reap contract only", async () => {
    const o = await reserve(),
      c = await repo.claim(
        p,
        ref(o),
        o.revision,
        supervisor.generationId,
        "stage",
      );
    const restarted = new AppendOperationRepository(db);
    await expect(
      restarted.claim(
        p,
        ref(o),
        c.revision,
        new NfsAppendChildSupervisor().generationId,
        "inspect",
      ),
    ).rejects.toThrow();
    await expect(restarted.reapOrphan(p, ref(o), c.revision)).rejects.toThrow();
    const denied = new AppendOperationRepository(db, async (claim) => {
      expect(claim).toEqual(c.claim);
      return false;
    });
    await expect(denied.reapOrphan(p, ref(o), c.revision)).rejects.toThrow();
    expect((await restarted.load(p, ref(o)))?.claim).toEqual(c.claim);
    // This test double represents the future trusted HOST attestation, not a TTL.
    const trusted = new AppendOperationRepository(db, async (claim) => {
      expect(claim).toEqual(c.claim);
      return true;
    });
    const reaped = await trusted.reapOrphan(p, ref(o), c.revision);
    expect(reaped.claim).toBeNull();
    expect(reaped.stageAllowed).toBe(false);
    const next = await restarted.claim(
      p,
      ref(o),
      reaped.revision,
      supervisor.generationId,
      "inspect",
    );
    expect(next.claim?.action).toBe("inspect");
    await restarted.finish(p, ref(o), await lost(next.claim!));
  });
  it("pending visibility snapshot excludes own unfinished FH, not foreign final name", async () => {
    const ready = await stage(await reserve());
    const evidence = await repo.pendingVisibility(p);
    expect(evidence).toEqual({
      sourceIdentity: p.identity,
      complete: true,
      handles: [fh],
    });
    const entry = {
      parts: ["inbox", "report.txt"],
      ancestorHandles: [p.rootHandleSha256, p.uploadHandleSha256],
      handleSha256: fh,
      type: "file",
      nlink: 1,
    };
    expect(visibleNfsAppendEntry(p, entry, evidence)).toBe(false);
    expect(
      visibleNfsAppendEntry(
        p,
        { ...entry, handleSha256: "7".repeat(64) },
        evidence,
      ),
    ).toBe(true);
    expect(await repo.pendingVisibility(p2)).toEqual({
      sourceIdentity: p2.identity,
      complete: true,
      handles: [],
    });
    const admitted = await repo.authorizePublish(
      p,
      ref(ready),
      ready.revision,
      supervisor.generationId,
      async () => auth(),
    );
    const rec = await repo.claim(
      p,
      ref(admitted),
      admitted.revision,
      supervisor.generationId,
      "reconcile",
    );
    await repo.finish(p, ref(rec), await reply(rec.claim!, { state: "done" }));
    expect((await repo.pendingVisibility(p)).handles).toEqual([]);
  });
});
