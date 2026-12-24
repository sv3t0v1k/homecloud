import { fork } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SecureFilesystem } from "./secure-filesystem";
import { inspectBodySlots, lockSessionDirectory, ssdBodySlotName, SSD_BODY_SLOTS } from "./ssd-data-lease";

(process.platform === "linux" ? describe : describe.skip)("multi-user kernel leases", () => {
  let root: string, boundary: SecureFilesystem;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-body-leases-")); boundary = new SecureFilesystem(root, fs.lstatSync(root)); });
  afterEach(() => { boundary.close(); fs.rmSync(root, { recursive: true, force: true }); });

  it("caps simultaneous duplicate bodies independent of process and recovers a hole without ignoring later occupied slots", () => {
    expect(inspectBodySlots(root, boundary).occupied).toBe(0);
    expect(fs.readdirSync(root)).toEqual([]);
    const slots: number[] = [];
    try {
      for (let i = 0; i < SSD_BODY_SLOTS; i++) {
        const grant = inspectBodySlots(root, boundary, true); slots.push(grant.fd!);
        expect(grant.occupied).toBe(i + 1);
      }
      expect(() => inspectBodySlots(root, boundary, true)).toThrow("busy");
      fs.closeSync(slots[1]); slots[1] = -1;
      expect(inspectBodySlots(root, boundary).occupied).toBe(SSD_BODY_SLOTS - 1);
      const grant = inspectBodySlots(root, boundary, true); slots[1] = grant.fd!;
      expect(grant.occupied).toBe(SSD_BODY_SLOTS);
    } finally { slots.filter(fd => fd >= 0).forEach(fd => fs.closeSync(fd)); }
    expect(inspectBodySlots(root, boundary).occupied).toBe(0);
  });

  it("retains maintenance and same-file fences independently of DB, then frees the worker's kernel slot on death", async () => {
    const a = "12345678-0000-4000-8000-0123456789ab", b = "12345678-0000-4000-8000-0123456789ac";
    for (const name of [a, b, ssdBodySlotName(0)]) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    const child = fork(path.resolve(__dirname, "../../test/ssd-multiuser-lock-worker.cjs"), [root, a, ssdBodySlotName(0)], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const ready = once(child, "message"), exited = once(child, "exit");
    let stderr = ""; child.stderr!.on("data", chunk => { stderr += String(chunk).slice(0, 1000); });
    const host = boundary.directory(root);
    try {
      const [m] = await Promise.race([ready, exited.then(() => { throw Error("Worker failed: " + stderr); })]);
      expect(m).toEqual({ held: true });
      expect(() => boundary.lock(host)).toThrow();
      expect(() => lockSessionDirectory(boundary, path.join(root, a))).toThrow();
      fs.closeSync(lockSessionDirectory(boundary, path.join(root, b)));
      expect(inspectBodySlots(root, boundary).occupied).toBe(1);
      child.kill("SIGKILL"); await exited;
      expect(inspectBodySlots(root, boundary).occupied).toBe(0);
      fs.closeSync(lockSessionDirectory(boundary, path.join(root, a)));
      boundary.lock(host);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited; fs.closeSync(host);
    }
  }, 15000);
});
