#!/usr/bin/env python3
"""Exercise the actual Linux flock probe, independently of Docker."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

parser = argparse.ArgumentParser()
parser.add_argument("--addon", type=Path, required=True)
options, rest = parser.parse_known_args()
ADDON = options.addon.resolve(strict=True)
sys.argv[1:] = rest
NODE = """
const fs = require('node:fs');
const native = require(process.argv[1]);
const fd = fs.openSync(process.argv[2], fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
try { console.log(JSON.stringify(native.ssdStartupLease(fd, false))); }
finally { fs.closeSync(fd); }
"""


# The CI shell suite separately uses real read-only Docker binds and startup
# phases. Here only mount/uid/hostname metadata is simulated; the supervisor's
# liveness decision is the production JS with the compiled Linux addon.
SUPERVISOR = """
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const base = '/run/homecloud/maintenance';
const directory = process.argv[3];
const hostname = 'aaaaaaaaaaaa';
const resolve = input => typeof input === 'string' &&
    (input === base || input.startsWith(base + '/'))
  ? directory + input.slice(base.length) : input;
const lstat = fs.lstatSync, fstat = fs.fstatSync, open = fs.openSync;
const read = fs.readFileSync, real = fs.realpathSync;
const adaptOwner = info => {
  info.uid = typeof info.uid === 'bigint' ? 0n : 0;
  info.gid = typeof info.gid === 'bigint' ? 0n : 0;
  return info;
};
fs.lstatSync = (name, ...args) => name === resolve(name)
  ? lstat(name, ...args) : adaptOwner(lstat(resolve(name), ...args));
fs.fstatSync = (...args) => adaptOwner(fstat(...args));
fs.openSync = (name, ...args) => open(resolve(name), ...args);
fs.readFileSync = (name, ...args) => name === '/proc/self/mountinfo'
  ? '1 0 0:1 / ' + base + ' ro - bind fake rw\\n' : read(resolve(name), ...args);
fs.realpathSync = (name, ...args) => name === base ? base : real(name, ...args);
os.hostname = () => hostname;
const load = Module._load;
Module._load = function(specifier, ...args) {
  if (specifier === '../dist/uploads/secure-filesystem.js') return {SecureFilesystem: class {}};
  if (specifier === '../native/secure-fs.node') return load.call(this, process.argv[1], ...args);
  return load.call(this, specifier, ...args);
};
process.env.HOMECLOUD_MAINTENANCE_REQUIRED = '1';
process.env.UPLOAD_SSD_ENABLED = 'true';
process.env.STORAGE_PATH = '/storage';
const { assertMaintenanceAllowed } = require(process.argv[2]);
try { assertMaintenanceAllowed(null, process.argv[4] !== 'operator'); console.log('ADMITTED'); }
catch (error) {
  if (error.message !== 'Maintenance startup is inhibited') throw error;
  console.log('REFUSED');
}
"""


class LeaseProbe(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.permit = Path(temporary.name) / "permit"
        self.permit.touch(mode=0o644)

    def probe(self, path=None):
        value = subprocess.check_output(
            ["node", "-e", NODE, str(ADDON), str(path or self.permit)], text=True,
        )
        return json.loads(value)

    def test_only_a_live_exclusive_holder_is_admission(self):
        self.assertIs(self.probe(), False)
        with self.permit.open("rb") as holder:
            fcntl.flock(holder, fcntl.LOCK_SH | fcntl.LOCK_NB)
            self.assertIs(self.probe(), False)
            fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIs(self.probe(), True)
        self.assertIs(self.probe(), False)

    def test_killed_holder_cannot_reauthorize_from_stale_file(self):
        holder = subprocess.Popen(
            [sys.executable, "-c",
             "import fcntl,sys,time; f=open(sys.argv[1],'rb'); "
             "fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); time.sleep(20)",
             str(self.permit)], stdout=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(holder.stdout.readline().strip(), "ready")
            self.assertIs(self.probe(), True)
        finally:
            holder.kill()
            holder.wait(timeout=3)
            holder.stdout.close()
        self.assertTrue(self.permit.exists())
        self.assertIs(self.probe(), False)


    def supervisor(self, directory, mode="backend"):
        supervisor = Path(__file__).resolve().parents[2] / "backend/docker/copy-root-fence-supervisor.cjs"
        return subprocess.check_output(
            ["node", "-e", SUPERVISOR, str(ADDON), str(supervisor), str(directory), mode],
            text=True,
        ).strip()

    def test_supervisor_admits_holder_but_not_stale_inode_or_operator(self):
        directory = self.permit.parent
        directory.chmod(0o711)
        marker = directory / "maintenance.inhibit"
        marker.touch(mode=0o600)
        info = marker.stat()
        lease = directory / f"ssd-update-start.aaaaaaaaaaaa.{info.st_dev}.{info.st_ino}"
        lease.touch(mode=0o644)
        self.assertEqual(self.supervisor(directory), "REFUSED")
        with lease.open("rb") as holder:
            fcntl.flock(holder, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.supervisor(directory), "ADMITTED")
            self.assertEqual(self.supervisor(directory, "operator"), "REFUSED")
            replacement = directory / "replacement"
            replacement.touch(mode=0o600)
            replacement.replace(marker)
            self.assertEqual(self.supervisor(directory), "REFUSED")
        self.assertTrue(lease.exists())
        self.assertEqual(self.supervisor(directory), "REFUSED")


if __name__ == "__main__":
    unittest.main()
