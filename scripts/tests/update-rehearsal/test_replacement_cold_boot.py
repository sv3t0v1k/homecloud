"""Finite local contracts, not actual signed guest or physical-disk evidence."""
import hashlib
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import time
import unittest

COLD = runpy.run_path(str(Path(__file__).with_name('replacement-cold-boot.py')))
F = COLD['fixture']
FIRST = '11000000-0000-4000-8000-000000000001'
SECOND = '22000000-0000-4000-8000-000000000002'
THIRD = '33000000-0000-4000-8000-000000000003'
DATA = {'fixture_id':'f00d1234beef','manifest':'1'*64,'boot_id':FIRST,'channel':'test','project':'homecloud-test-fixture',
        'generation':'hc_20261222T043200Z_0123456789abcdef','source_key':'archive',
        'old_profile_sha256':'5'*64,'old_overlay_sha256':'6'*64}
REQUEST = F.canonical_record({'format':'homecloud-replacement-request-v1','channel':DATA['channel'],
          'project':DATA['project'],'manifest_sha256':DATA['manifest'],'generation':DATA['generation'],
          'source_key':DATA['source_key'],'old_overlay_sha256':DATA['old_overlay_sha256'],
          'desired_profile_sha256':'7'*64})
PROOF = {'format':'homecloud-replacement-mixed-v1','fixture_id':DATA['fixture_id'],
          'manifest':DATA['manifest'],'boot_id':SECOND,'request_sha256':hashlib.sha256(REQUEST).hexdigest(),
          'new_profile_sha256':'7'*64,'old_overlay_sha256':DATA['old_overlay_sha256'],
          'marker':[1,2],'stage_mount_id':349}


class ClosedColdContract(unittest.TestCase):
    def test_exact_systemd_order_points_to_real_generated_unit_name(self):
        stage,final=COLD['boot_paths']('archive')
        unit=subprocess.check_output(['/usr/bin/systemd-escape','--path','--suffix=mount',str(final)]).decode().strip()
        raw=COLD['boot_unit'](stage,final,unit)
        self.assertIn(f'RequiredBy={unit}\n'.encode(),raw)
        self.assertIn(f'Before={unit} local-fs.target shutdown.target\n'.encode(),raw)
        self.assertEqual(raw.count(b'/usr/bin/mount --make-private '),2)
        with self.assertRaises(ValueError):
            COLD['boot_unit'](stage,final,'other.mount')

    def test_actual_third_boot_and_exact_mixed_pair_are_required(self):
        self.assertEqual(COLD['load_mixed'](F.canonical_record(PROOF),DATA,REQUEST,THIRD),PROOF)
        for proof,request,boot in ((PROOF,REQUEST,FIRST),(PROOF,REQUEST,SECOND),
                ({**PROOF,'old_overlay_sha256':'9'*64},REQUEST,THIRD),
                ({**PROOF,'new_profile_sha256':DATA['old_profile_sha256']},REQUEST,THIRD),
                ({**PROOF,'marker':[1,False]},REQUEST,THIRD),
                (PROOF,REQUEST+b'\n',THIRD)):
            with self.assertRaises(ValueError):
                COLD['load_mixed'](F.canonical_record(proof),DATA,request,boot)


@unittest.skipUnless(os.environ.get('HC_TEST_STRACE_DELAY')=='1','explicit native strace fixture only')
class SyntheticTimedExchange(unittest.TestCase):
    def test_actual_unmodified_rename_exit_exposes_only_mixed_pair(self):
        probe=subprocess.run(['/usr/bin/strace','-qq','-e','trace=renameat2','-e',
                              'inject=renameat2:delay_exit=15s:when=1','-o','/dev/null','--','/usr/bin/true'],
                             stdout=subprocess.PIPE,stderr=subprocess.PIPE,check=False,timeout=10)
        if probe.returncode and b'PTRACE_TRACEME: Operation not permitted' in probe.stderr:
            self.skipTest('local sandbox forbids ptrace; hosted KVM guest requires actual strace capability')
        self.assertEqual(probe.returncode,0)
        code='''import ctypes,os,sys
def exchange(a,b):
    if ctypes.CDLL(None,use_errno=True).renameat2(-100,os.fsencode(a),-100,os.fsencode(b),2)!=0:
        raise OSError(ctypes.get_errno(),"exchange")
exchange('profile','prepared-profile')
exchange('overlay','prepared-overlay')
'''
        with tempfile.TemporaryDirectory() as work:
            folder=Path(work)
            expected={'profile':b'old-profile','prepared-profile':b'new-profile',
                      'overlay':b'old-overlay','prepared-overlay':b'new-overlay'}
            for name, value in expected.items():
                (folder/name).write_bytes(value)
            command=['/usr/bin/strace','-qq','-e','trace=renameat2','-e',
                     'inject=renameat2:delay_exit=15s:when=1','-o','/dev/null','--',
                     sys.executable,'-IB','-c',code]
            proc=subprocess.Popen(command,cwd=folder,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE,start_new_session=True)
            try:
                until=time.monotonic()+8
                while time.monotonic()<until and proc.poll() is None:
                    pair=((folder/'profile').read_bytes(),(folder/'overlay').read_bytes())
                    if pair==(b'new-profile',b'old-overlay'):
                        self.assertEqual(os.getpgid(proc.pid),proc.pid)
                        os.killpg(proc.pid,signal.SIGKILL)
                        proc.communicate(timeout=10)
                        self.assertEqual(proc.returncode,-signal.SIGKILL)
                        self.assertEqual(((folder/'profile').read_bytes(),(folder/'overlay').read_bytes()),pair)
                        break
                    time.sleep(.02)
                else:
                    self.fail('native disposable rename exit did not expose a proven mixed pair')
            finally:
                if proc.poll() is None:
                    os.killpg(proc.pid,signal.SIGKILL)
                    proc.communicate(timeout=10)


if __name__=='__main__':
    unittest.main()
