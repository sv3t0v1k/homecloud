#!/usr/bin/env python3
"""Mandatory in the disposable signed guest; native Linux amd64 tmpfs MOVE only."""
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import unittest


def verify_native_move_namespace(preflight):
    if sys.platform != 'linux' or platform.machine() != 'x86_64':
        raise RuntimeError('Native replacement MOVE smoke requires Linux amd64')
    preflight = Path(preflight).resolve(strict=True)
    # A disposable root guest already has CAP_SYS_ADMIN. An unprivileged
    # local Linux fixture can opt into its own user namespace to get it there.
    unshare = ['/usr/bin/unshare']
    if os.geteuid() != 0:
        unshare += ['--user', '--map-root-user']
    unshare += ['--mount', '--propagation', 'private', '--fork']
    with tempfile.TemporaryDirectory(prefix='hc-replacement-move-') as work:
        root = Path(work)
        (root/'from').mkdir()
        (root/'to').mkdir()
        outer = os.readlink('/proc/self/ns/mnt')
        code = """
import os,runpy,subprocess,sys
from pathlib import Path
if os.readlink('/proc/self/ns/mnt') == sys.argv[1]:
    raise SystemExit('Native MOVE smoke did not enter its own mount namespace')
root=Path(sys.argv[2])
p=runpy.run_path(sys.argv[3])
subprocess.run(['/usr/bin/mount','-t','tmpfs','-o','size=1m,mode=0700','tmpfs',str(root/'from')],check=True)
(root/'from'/'fixture').write_bytes(b'isolated native mount fixture')
src=os.open(root/'from',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
dst=os.open(root/'to',os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW)
old=p['_ext_move_mount_id'](src)
p['_ext_linux_move_mount'](src,dst)
final=os.open(root/'to',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
assert old==p['_ext_move_mount_id'](src)==p['_ext_move_mount_id'](final)
assert os.fstat(src).st_ino==os.fstat(final).st_ino
assert (root/'to'/'fixture').read_bytes()==b'isolated native mount fixture'
assert not list((root/'from').iterdir())
"""
        subprocess.run([*unshare, sys.executable, '-IB', '-c', code,
                        outer, str(root), str(preflight)],
                       stdin=subprocess.DEVNULL, check=True, timeout=30)
        if any(next((root/name).iterdir(), None) is not None for name in ('from', 'to')):
            raise RuntimeError('unexpected host-visible mount fixture')


class NativeMoveMountNamespaceTests(unittest.TestCase):
    def test_actual_linux_fd_move_mount_tmpfs_only(self):
        verify_native_move_namespace(Path(__file__).with_name('preflight.py'))


if __name__ == '__main__':
    unittest.main()
