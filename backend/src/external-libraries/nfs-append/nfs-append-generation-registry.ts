import { constants as C } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { AppendWorkerClaim } from "./nfs-append-supervision";
import type { NfsAppendSource } from "./nfs-append-profile";
import { check, exact, uuid } from "./nfs-append-writer-wire";

const ROOT = "/run/homecloud/maintenance",
  DIR = "nfs-append-generations";
const O_PATH = 0x200000;
const SHA = /^[0-9a-f]{64}$/;
export interface AppendGenerationReceipt {
  readonly format: "homecloud-nfs-append-generation-v1";
  readonly generationId: string;
  readonly sourceIdentity: string;
  readonly containerId: string;
  readonly bootId: string;
  readonly authoritySha256: string;
  readonly phase: "active" | "retired";
  readonly startedAt: string;
  readonly cgroup: string;
}
export function parseAppendGenerationReceipt(
  input: unknown,
): AppendGenerationReceipt {
  const r = exact(input, [
    "format",
    "generationId",
    "sourceIdentity",
    "containerId",
    "bootId",
    "authoritySha256",
    "phase",
    "startedAt",
    "cgroup",
  ]);
  check(
    r.format === "homecloud-nfs-append-generation-v1" &&
      uuid(r.generationId) &&
      uuid(r.bootId) &&
      typeof r.sourceIdentity === "string" &&
      /^nfs-append-v1:[0-9a-f]{64}$/.test(r.sourceIdentity) &&
      typeof r.containerId === "string" &&
      SHA.test(r.containerId) &&
      typeof r.authoritySha256 === "string" &&
      SHA.test(r.authoritySha256) &&
      (r.phase === "active" || r.phase === "retired") &&
      typeof r.startedAt === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
        r.startedAt,
      ) &&
      !r.startedAt.startsWith("0001-") &&
      (r.cgroup === `/system.slice/docker-${r.containerId}.scope` ||
        r.cgroup === `/docker/${r.containerId}`),
  );
  return Object.freeze(r as unknown as AppendGenerationReceipt);
}
export function verifyAppendMaintenanceMount(table: string): string {
  check(typeof table === "string" && Buffer.byteLength(table) <= 256 * 1024);
  let result: string | undefined;
  for (const row of table.split("\n")) {
    if (!row) continue;
    const fields = row.split(" "),
      target = fields[4];
    check(!target?.startsWith(ROOT + "/"));
    if (target !== ROOT) continue;
    const sep = fields.indexOf("-"),
      flags = fields[5]?.split(",") ?? [];
    check(
      !result &&
        /^[1-9][0-9]{0,19}$/.test(fields[0]) &&
        sep >= 6 &&
        fields.length === sep + 4 &&
        ["ext4", "xfs"].includes(fields[sep + 1]) &&
        flags.includes("ro") &&
        !flags.includes("rw") &&
        fields[sep + 3].split(",").includes("rw") &&
        !fields[sep + 3].split(",").includes("ro"),
    );
    result = fields[0];
  }
  check(result);
  return result;
}
async function bounded(fd: FileHandle, max: number): Promise<string> {
  const b = Buffer.alloc(max + 1);
  let at = 0;
  while (at <= max) {
    const { bytesRead } = await fd.read(b, at, b.length - at, null);
    if (!bytesRead) break;
    at += bytesRead;
    check(at <= max);
  }
  return b.subarray(0, at).toString("utf8");
}
async function proc(path: string, max: number) {
  const fd = await open(path, "r");
  try {
    return await bounded(fd, max);
  } finally {
    await fd.close();
  }
}
async function requireMount(fd: FileHandle, mount: string) {
  const ids = [
    ...(await proc(`/proc/self/fdinfo/${fd.fd}`, 4096)).matchAll(
      /^mnt_id:\s*([0-9]+)$/gm,
    ),
  ];
  check(ids.length === 1 && ids[0][1] === mount);
}
async function readRegistry(name: string): Promise<AppendGenerationReceipt> {
  check(
    process.platform === "linux" &&
      (name === "active.json" || /^retired-[0-9a-f-]{36}\.json$/.test(name)),
  );
  const id = verifyAppendMaintenanceMount(
    await proc("/proc/self/mountinfo", 256 * 1024),
  );
  const root = await open(ROOT, O_PATH | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    const st = await root.stat();
    check(st.uid === 0 && st.gid === 0 && (st.mode & 0o7777) === 0o711);
    await requireMount(root, id);
    const dir = await open(
      `/proc/self/fd/${root.fd}/${DIR}`,
      C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW,
    );
    try {
      const ds = await dir.stat();
      check(ds.uid === 0 && ds.gid === 0 && (ds.mode & 0o7777) === 0o755);
      await requireMount(dir, id);
      const f = await open(
        `/proc/self/fd/${dir.fd}/${name}`,
        C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK,
      );
      try {
        const before = await f.stat();
        check(
          before.isFile() &&
            before.uid === 0 &&
            before.gid === 0 &&
            before.nlink === 1 &&
            (before.mode & 0o7777) === 0o644 &&
            before.size > 0 &&
            before.size <= 4096,
        );
        await requireMount(f, id);
        const receipt = parseAppendGenerationReceipt(
          JSON.parse(await bounded(f, 4096)),
        );
        const freshRoot = await open(
          ROOT,
          O_PATH | C.O_DIRECTORY | C.O_NOFOLLOW,
        );
        try {
          const rs = await freshRoot.stat();
          check(rs.dev === st.dev && rs.ino === st.ino);
          await requireMount(freshRoot, id);
          const freshDir = await open(
            `/proc/self/fd/${freshRoot.fd}/${DIR}`,
            C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW,
          );
          try {
            const d = await freshDir.stat();
            check(
              d.dev === ds.dev &&
                d.ino === ds.ino &&
                d.uid === 0 &&
                d.gid === 0 &&
                (d.mode & 0o7777) === 0o755,
            );
            await requireMount(freshDir, id);
            const fresh = await open(
              `/proc/self/fd/${freshDir.fd}/${name}`,
              C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK,
            );
            try {
              const a = await fresh.stat();
              check(
                a.dev === before.dev &&
                  a.ino === before.ino &&
                  a.size === before.size &&
                  a.mtimeMs === before.mtimeMs &&
                  a.ctimeMs === before.ctimeMs &&
                  a.uid === 0 &&
                  a.gid === 0 &&
                  a.nlink === 1 &&
                  (a.mode & 0o7777) === 0o644,
              );
              await requireMount(fresh, id);
            } finally {
              await fresh.close();
            }
          } finally {
            await freshDir.close();
          }
        } finally {
          await freshRoot.close();
        }
        check(
          verifyAppendMaintenanceMount(
            await proc("/proc/self/mountinfo", 256 * 1024),
          ) === id,
        );
        return receipt;
      } finally {
        await f.close();
      }
    } finally {
      await dir.close();
    }
  } finally {
    await root.close();
  }
}
export async function assertActiveNfsAppendGeneration(
  p: NfsAppendSource,
  generationId: string,
): Promise<void> {
  check(uuid(generationId));
  const r = await readRegistry("active.json");
  check(
    r.phase === "active" &&
      r.generationId === generationId &&
      r.sourceIdentity === p.identity,
  );
}
export async function verifyRetiredNfsAppendGeneration(
  claim: AppendWorkerClaim,
): Promise<boolean> {
  try {
    check(uuid(claim.generationId));
    const r = await readRegistry(`retired-${claim.generationId}.json`);
    return (
      r.phase === "retired" &&
      r.generationId === claim.generationId &&
      r.sourceIdentity === claim.sourceIdentity
    );
  } catch {
    return false;
  }
}
