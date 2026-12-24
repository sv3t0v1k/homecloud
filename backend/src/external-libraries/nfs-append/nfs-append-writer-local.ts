import { constants as C } from "node:fs";
import { open } from "node:fs/promises";
import { dirname } from "node:path";
import { NFS_APPEND_UID, NFS_APPEND_GID } from "./nfs-append-profile";
import { WRITER_SOCKET, check } from "./nfs-append-writer-wire";
const root = dirname(WRITER_SOCKET);
export function verifyIpcMount(
  table: string,
  role: "reader" | "writer",
): string {
  check(typeof table === "string" && Buffer.byteLength(table) <= 256 * 1024);
  let id: string | undefined;
  for (const l of table.split("\n")) {
    if (!l) continue;
    const f = l.split(" ");
    check(!f[4]?.startsWith(root + "/")); // Never a separately mounted socket.
    if (f[4] !== root) continue;
    const sep = f.indexOf("-"),
      mode = role === "reader" ? "ro" : "rw",
      flags = f[5]?.split(",") ?? [];
    check(
      !id &&
        /^[1-9][0-9]{0,19}$/.test(f[0]) &&
        sep >= 6 &&
        f.length === sep + 4 &&
        ["tmpfs", "ext4", "xfs"].includes(f[sep + 1]) &&
        f[3].startsWith("/") &&
        flags.includes(mode) &&
        !flags.includes(mode === "rw" ? "ro" : "rw") &&
        f[sep + 3].split(",").includes("rw") &&
        !f[sep + 3].split(",").includes("ro"),
    );
    id = f[0];
  }
  check(id);
  return id;
}
async function boundedLocalFile(path: string, max: number): Promise<string> {
  const fd = await open(path, "r");
  try {
    const b = Buffer.allocUnsafe(max + 1);
    let at = 0;
    while (at <= max) {
      const { bytesRead } = await fd.read(b, at, b.length - at, null);
      if (!bytesRead) break;
      at += bytesRead;
    }
    check(at <= max);
    return b.subarray(0, at).toString("utf8");
  } finally {
    await fd.close();
  }
}
// The host pins the namespace and exclusive writers. Reject underlay, NFS,
// wrong permissions, another visible bind, nested mount/overmounted socket
// before trusting this channel. Only local /proc and approved IPC metadata;
// no export is opened by the backend or the long-lived writer daemon.
export async function assertLocalIpc(role: "reader" | "writer"): Promise<void> {
  check(process.platform === "linux");
  const mid = verifyIpcMount(
    await boundedLocalFile("/proc/self/mountinfo", 256 * 1024),
    role,
  );
  const fd = await open(root, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    const st = await fd.stat(),
      info = await boundedLocalFile("/proc/self/fdinfo/" + fd.fd, 4096);
    check(
      st.isDirectory() &&
        st.uid === NFS_APPEND_UID &&
        st.gid === NFS_APPEND_GID &&
        (st.mode & 0o7777) === 0o700,
    );
    const ids = [...info.matchAll(/^mnt_id:\s*([0-9]+)$/gm)];
    check(ids.length === 1 && ids[0][1] === mid);
  } finally {
    await fd.close();
  }
}
