import { randomUUID } from "node:crypto";
import {
  NfsAppendChildSupervisor,
  isReapedAppendChild,
  type AppendWorkerClaim,
} from "./nfs-append-supervision";
function claim(s: NfsAppendChildSupervisor): AppendWorkerClaim {
  return {
    claimId: randomUUID(),
    operationId: randomUUID(),
    ownerId: randomUUID(),
    sourceIdentity: "nfs-append-v1:" + "1".repeat(64),
    generationId: s.generationId,
    action: "stage",
    revision: "1",
    intentDigest: null,
  };
}
describe("actual child reap fence (no NFS IO, no global queue)", () => {
  it("only a real closed child yields an immutable witness, not a copied object", async () => {
    const s = new NfsAppendChildSupervisor(),
      c = claim(s);
    const r = await s.run(
      c,
      {
        file: process.execPath,
        args: ["-e", "process.stdout.write('receipt')"],
      },
      2000,
    );
    expect(isReapedAppendChild(r)).toBe(true);
    expect(Object.isFrozen(r)).toBe(true);
    expect(isReapedAppendChild({ ...r })).toBe(false);
    expect(r.claim).toEqual(c);
    expect(r.exitCode).toBe(0);
    expect(r.failure).toBeNull();
    expect(r.stdout).toBe("receipt");
    expect(s.hasActive(c.operationId)).toBe(false);
  });
  it("a closed claim and stale revision are spent for its generation, even before DB receipt is committed", async () => {
    const s = new NfsAppendChildSupervisor(),
      c = claim(s);
    const spec = {
      file: process.execPath,
      args: ["-e", "process.stdout.write('once')"],
    };
    expect((await s.run(c, spec, 2000)).stdout).toBe("once");
    await expect(s.run(c, spec, 2000)).rejects.toThrow();
    await expect(
      s.run({ ...c, claimId: randomUUID() }, spec, 2000),
    ).rejects.toThrow();
    await expect(
      s.run({ ...c, operationId: randomUUID() }, spec, 2000),
    ).rejects.toThrow();
    expect(
      (await s.run({ ...c, claimId: randomUUID(), revision: "2" }, spec, 2000))
        .stdout,
    ).toBe("once");
  });
  it("timeout does not authorize next same-operation child until actual close; independent operation runs", async () => {
    const s = new NfsAppendChildSupervisor(),
      a = claim(s),
      b = claim(s);
    const pending = s.run(
      a,
      { file: process.execPath, args: ["-e", "setTimeout(()=>{},5000)"] },
      80,
    );
    expect(s.hasActive(a.operationId)).toBe(true);
    await expect(
      s.run(
        { ...a, claimId: randomUUID() },
        { file: process.execPath, args: ["-e", ""] },
        1000,
      ),
    ).rejects.toThrow();
    const other = await s.run(
      b,
      {
        file: process.execPath,
        args: ["-e", "process.stdout.write('independent')"],
      },
      2000,
    );
    expect(other.stdout).toBe("independent");
    const result = await pending;
    expect(isReapedAppendChild(result)).toBe(true);
    expect(result.failure).toBe("timeout");
    expect(result.stdout).toBe("");
    expect(s.hasActive(a.operationId)).toBe(false);
  });
  it("bounded malformed child output and foreign generation fail closed", async () => {
    const s = new NfsAppendChildSupervisor(),
      c = claim(s);
    await expect(
      s.run(
        { ...c, generationId: randomUUID() },
        { file: process.execPath, args: ["-e", ""] },
        1000,
      ),
    ).rejects.toThrow();
    const r = await s.run(
      c,
      {
        file: process.execPath,
        args: ["-e", "process.stdout.write('x'.repeat(100000))"],
      },
      2000,
    );
    expect(r.failure).toBe("overflow");
    expect(r.stdout).toBe("");
    expect(isReapedAppendChild(r)).toBe(true);
    expect(s.hasActive(c.operationId)).toBe(false);
  });
});
