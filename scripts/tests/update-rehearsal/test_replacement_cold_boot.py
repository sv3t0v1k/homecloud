"""Finite local contracts, not actual signed guest or physical-disk evidence."""
import hashlib
import os
from pathlib import Path
import runpy
import signal
import stat
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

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


def fixture_capture():
    control = b'fixed synthetic authority'
    digest = hashlib.sha256(control).hexdigest()
    uuid_plan = {key:f'44000000-0000-4000-8000-{index:012d}'
                 for index,key in enumerate(('oldsource','newsource','wrongsource','journal','offsite','snapshot'),1)}
    first_boot = {**DATA,
        'format':'homecloud-replacement-first-boot-v1',
        'old_uuid':uuid_plan['oldsource'],
        'registry_uuid':uuid_plan['journal'],'offsite_uuid':uuid_plan['offsite'],
        'snapshot_uuid':uuid_plan['snapshot'],'old_profile_sha256':digest,
        'old_overlay_sha256':digest,'source_receipt_sha256':digest,'app_receipt_sha256':digest,
        'app_generation':'hc_20261222T043210Z_1123456789abcdef',
        'external_files':{'fixture.bin':digest},'registry_markers':{'r-fixture':digest,'u-fixture':digest},
        'internal_canary':{'name':'app.bin','id':1,'sha256':digest,'size':1}}
    return uuid_plan, first_boot, control


def fixture_path(*parts):
    path = Path(*parts)
    if path == COLD['BOOT']:
        return mock.Mock(**{'read_text.return_value':SECOND+'\n'})
    if path == Path('/dev/virtio-ports/hc.status'):
        return mock.Mock(**{'stat.return_value':SimpleNamespace(st_mode=stat.S_IFCHR)})
    return path


def fixture_read_root(uuid_plan, first_boot, control):
    def read_root(path, mode, limit, **_):
        if path == COLD['second']['PROOF']:
            return F.canonical_record(first_boot)
        if path == COLD['second']['DISKS']:
            return F.canonical_record(uuid_plan)
        assert mode == 0o600
        return control
    return read_root


class ClosedColdContract(unittest.TestCase):
    def test_cold_driver_keeps_exact_failed_check_without_raw_exception(self):
        second = COLD['second']
        driver = second['complete_after_cold']
        verifier = COLD['verify_cold_boot']
        target = COLD['boot_paths'](DATA['source_key'])[1]
        with (
            mock.patch.dict(driver.__globals__,{'PHASE':'GUARD','RESUME_CHECK':None,
                'load_cold_fixture':lambda:SimpleNamespace(verify_cold_boot=verifier)}),
            mock.patch.dict(verifier.__globals__,{'BOOT':mock.Mock(**{'read_text.return_value':THIRD+'\n'})}),
            mock.patch.dict(second,{'require_signed_install':mock.Mock()}),
            mock.patch.multiple(F,_guest_disposable_guard=mock.Mock(),
                               _root_file=mock.Mock(side_effect=PermissionError(13,'synthetic-private'))),
        ):
            with self.assertRaises(PermissionError) as failed:
                driver(DATA,DATA,REQUEST,[],target)
            self.assertEqual(driver.__globals__['PHASE'],'COLD_GUARD')
            detail = F.resume_failure(driver.__globals__['RESUME_CHECK'],failed.exception)
            self.assertEqual(detail,{'check':'COLD_PRIOR_MIXED','reason':'OS_EACCES'})
            self.assertTrue(F.valid_resume_failure('COLD_GUARD',detail))

    def test_exact_systemd_order_points_to_real_generated_unit_name(self):
        stage,final=COLD['boot_paths']('archive')
        unit=subprocess.check_output(['/usr/bin/systemd-escape','--path','--suffix=mount',str(final)]).decode().strip()
        raw=COLD['boot_unit'](stage,final,unit)
        self.assertIn(f'RequiredBy={unit}\n'.encode(),raw)
        self.assertIn(f'Before={unit} local-fs.target shutdown.target\n'.encode(),raw)
        self.assertEqual(raw.count(b'/usr/bin/mount --make-private '),2)
        with self.assertRaises(ValueError):
            COLD['boot_unit'](stage,final,'other.mount')

    def test_second_boot_uses_same_durable_marker_to_choose_replace_or_resume(self):
        second = COLD['second']
        main = second['main']
        marker = Path('/etc/hc-fixture-replacement-mixed.json')
        uuid_plan, first_boot, control = fixture_capture()

        class ReachedReplacementBoundary(Exception):
            pass

        for continued in (False,True):
            with self.subTest(continued=continued):
                exists = mock.Mock(return_value=continued)
                replace = mock.Mock(side_effect=ReachedReplacementBoundary)
                resume = mock.Mock()
                verify = mock.Mock()
                with (
                    mock.patch.dict(main.__globals__,{'Path':fixture_path,
                        'os':SimpleNamespace(path=SimpleNamespace(lexists=exists)),
                        'require_signed_install':verify,'exact_product_binding':mock.Mock(),
                        'block_devices':mock.Mock(return_value={}), 'observed_mount':mock.Mock(),
                        'sha_tree_files':mock.Mock(),'wait_database':mock.Mock(),
                        'private_boundaries':replace,'complete_after_cold':resume}),
                    mock.patch.multiple(F,_root_file=fixture_read_root(uuid_plan,first_boot,control),
                                        _root_directory=mock.Mock(),
                                        _guest_disposable_guard=mock.Mock()),
                ):
                    if continued:
                        main()
                        replace.assert_not_called()
                        self.assertEqual(resume.call_count,1)
                        self.assertEqual(resume.call_args.args[1:3],(first_boot,control))
                    else:
                        with self.assertRaises(ReachedReplacementBoundary):
                            main()
                        replace.assert_called_once_with(*COLD['boot_paths'](DATA['source_key']))
                        resume.assert_not_called()
                exists.assert_called_once_with(marker)
                self.assertEqual(verify.call_count,1)
        self.assertEqual(COLD['MIXED'],marker)

    def test_second_boot_accepts_recycled_ids_but_only_moves_the_same_live_target(self):
        second = COLD['second']
        main = second['main']
        stage,final = COLD['boot_paths'](DATA['source_key'])
        devices = {'target':'/dev/fixture-target','wrong':'/dev/fixture-wrong'}
        for case, expected in (
                ('recycled',None),('wrong_uuid','fixture mount identity differs'),
                ('retained_mount','disposable extent still mounted after umount'),
                ('wrong_device','wrong replacement extent shares the target device'),
                ('changed_root','replacement target root differs or is not empty'),
                ('nonempty','replacement target root differs or is not empty'),
                ('moved_again','mixed publication mount differs from the native MOVE')):
            with self.subTest(case=case):
                uuid_plan, first_boot, control = fixture_capture()
                mounts = []
                state = {'stage':None,'final':None}
                witness = []

                class Extent(type(Path())):
                    def mkdir(self, **kw):
                        self_outer.assertEqual(kw,{'mode':0o700,'exist_ok':True})

                    def iterdir(self):
                        if self == stage and case == 'nonempty' and len(mounts) == 3:
                            return iter((self/'unexpected.bin',))
                        return iter(())

                    def lstat(self):
                        self_outer.assertEqual(self,stage)
                        record = state['stage']
                        return SimpleNamespace(
                            st_uid=1001,st_gid=65533,st_mode=stat.S_IFDIR|0o700,
                            st_dev=41 if record['kind']=='target' or case=='wrong_device' else 42,
                            st_ino=3 if case=='changed_root' and len(mounts)==3 else 2)

                self_outer = self
                def guest_path(*parts):
                    path = fixture_path(*parts)
                    return Extent(path) if path in (stage.parent,final.parent) else path

                def command(*argv, timeout=180, check=True):
                    if argv[0] == '/usr/bin/findmnt':
                        dest = Path(argv[argv.index('--mountpoint')+1])
                        by_path = {stage:state['stage'],final:state['final'],second['REGISTRY']:{
                            'uuid':uuid_plan['journal'],'id':200}}
                        row = by_path[dest]
                        if '--json' not in argv:
                            return subprocess.CompletedProcess(argv,0 if row else 1)
                        self.assertIsNotNone(row)
                        return subprocess.CompletedProcess(argv,0,F.canonical_record({'filesystems':[{
                            'id':row['id'],'uuid':row['uuid'],'target':str(dest),'fstype':'ext4',
                            'options':'rw,nosuid,nodev','fsroot':'/'}]}))
                    if argv[0] == '/usr/bin/mount':
                        self.assertEqual(argv[1:3],('-o','rw'))
                        self.assertEqual(argv[-1],str(stage))
                        self.assertIsNone(state['stage'])
                        kind, = [name for name, dev in devices.items() if dev == argv[-2]]
                        mounts.append(kind)
                        right_uuid = uuid_plan['newsource' if kind=='target' else 'wrongsource']
                        if case=='wrong_uuid' and len(mounts)==3:
                            right_uuid = uuid_plan['wrongsource']
                        # Real Linux/legacy findmnt can recycle a mount ID after umount.
                        state['stage'] = {'kind':kind,'uuid':right_uuid,'id':174}
                    elif argv[0] == '/usr/bin/umount':
                        self.assertEqual(argv[1:],(str(stage),))
                        self.assertIsNotNone(state['stage'])
                        if case != 'retained_mount':
                            state['stage'] = None
                    else:
                        self.assertEqual(argv,(second['WORKER'],'recovery-replace',
                                               first_boot['generation'],first_boot['source_key']))
                        self.assertEqual(state['stage']['kind'],'wrong')
                        witness.append('wrong-signed-refusal')
                        return subprocess.CompletedProcess(argv,1)
                    return subprocess.CompletedProcess(argv,0)

                def interrupt(worker, data, approval):
                    self.assertEqual(mounts,['target','wrong','target'])
                    self.assertEqual(witness,['wrong-signed-refusal'])
                    self.assertIsNone(state['final'])
                    state['final'],state['stage'] = state['stage'],None
                    if case == 'moved_again':
                        state['final']['id'] = 175
                    return [1,2]

                persist = mock.Mock()
                emit = mock.Mock()
                with (
                    mock.patch.dict(main.__globals__,{'Path':guest_path,'command':command,
                        'require_signed_install':mock.Mock(),'exact_product_binding':mock.Mock(),
                        'block_devices':mock.Mock(return_value=devices),'sha_tree_files':mock.Mock(),
                        'wait_database':mock.Mock(),'private_boundaries':mock.Mock(),
                        'install_fstab':mock.Mock(),'load_cold_fixture':mock.Mock(),
                        'prepare_fresh_extent':mock.Mock(),'interrupt_at_mixed_pair':interrupt,
                        'persist_mixed_fixture':persist,'emit':emit}),
                    mock.patch.multiple(F,_root_file=fixture_read_root(uuid_plan,first_boot,control),
                                        _root_directory=mock.Mock(),_guest_disposable_guard=mock.Mock(),
                                        write_guest_replacement_request=mock.Mock(return_value=Path('/synthetic-proof'))),
                    mock.patch('os.path.lexists',return_value=False),
                ):
                    if expected:
                        with self.assertRaisesRegex(ValueError,expected):
                            main()
                        persist.assert_not_called()
                        emit.assert_not_called()
                    else:
                        main()
                        self.assertEqual(persist.call_args.args[1:],(control,[1,2],174))
                        self.assertEqual(emit.call_args.args[0]['phase'],'REPLACEMENT_MIXED_FENCED')

    def test_mixed_marker_is_exclusive_private_and_consumable_by_cold_verifier(self):
        write = COLD['second']['persist_mixed_fixture']
        boot = COLD['BOOT'].read_text().strip()
        with tempfile.TemporaryDirectory() as work:
            marker = Path(work)/COLD['MIXED'].name
            with mock.patch.dict(write.__globals__,{'MIXED':marker}):
                write(DATA,REQUEST,PROOF['marker'],PROOF['stage_mount_id'])
                self.assertEqual(stat.S_IMODE(marker.stat().st_mode),0o600)
                raw = marker.read_bytes()
                self.assertEqual(COLD['load_mixed'](raw,DATA,REQUEST,THIRD),{**PROOF,'boot_id':boot})
                with self.assertRaises(FileExistsError):
                    write(DATA,REQUEST,[12,34],999)
                self.assertEqual(marker.read_bytes(),raw)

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
