import { readSync, writeFileSync } from "node:fs";
import { executeNfsWorkerRequest } from "./nfs-worker-core";
import { linuxNfsWorkerIo } from "./nfs-native-port";

// Only the internal supervisor launches this single-request process. All NFS
// filesystem work, metadata and close occur here. Never register as a service.
function main(): void {
  const limit = 16 * 1024;
  const bytes = Buffer.alloc(limit + 1);
  let size = 0;
  while (size <= limit) {
    const n = readSync(0, bytes, size, bytes.length - size, null);
    if (!n) break;
    size += n;
  }
  if (size > limit) throw new Error("NFS request unavailable");
  const request: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"));
  const result = executeNfsWorkerRequest(request, linuxNfsWorkerIo());
  writeFileSync(1, JSON.stringify(result));
}
if (require.main === module) {
  try {
    main();
  } catch {
    process.exitCode = 1;
  }
}
