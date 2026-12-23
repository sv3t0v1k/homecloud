import contextlib
import errno
import io
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

host = runpy.run_path(str(Path(__file__).with_name('replacement-native-host.py')))
guest = runpy.run_path(str(Path(__file__).with_name('guest.py')))
nonce='0123456789ab'
candidate = {'channel':'test','tag':'test-'+'1'*40,'commit':'1'*40,'manifest':'2'*64}
env={'GITHUB_ACTIONS':'true','CI_RUNNER_KIND':'github-hosted','RUNNER_OS':'Linux','RUNNER_ARCH':'X64',
     'GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_REPOSITORY':'sv3t0v1k/homecloud',
     'GITHUB_REF':'refs/heads/main','GITHUB_REF_PROTECTED':'true','GITHUB_ACTOR':'sv3t0v1k',
     'GITHUB_TRIGGERING_ACTOR':'sv3t0v1k','HC_REPLACEMENT_CHANNEL':'test'}


class Contract(unittest.TestCase):

    @contextlib.contextmanager
    def hosted_kvm(self, *, opens=(), devices=(), open_device=None, replace_env=None,
                   real_uid=1001, effective_uid=1001, parent_mode=0o755, platform='linux',
                   acl_error=None):
        device = SimpleNamespace(st_mode=stat.S_IFCHR|0o660, st_uid=0, st_dev=42,
                                 st_ino=19, st_rdev=os.makedev(10,232))
        choices = iter(devices)
        directory = SimpleNamespace(st_mode=stat.S_IFDIR|parent_mode,st_uid=0)
        def lstat(path):
            if path == '/dev':
                return directory
            self.assertEqual(path,'/dev/kvm')
            override = next(choices,{})
            if isinstance(override, OSError):
                raise override
            return SimpleNamespace(**{**vars(device),**override})
        bound_os=SimpleNamespace(
            environ={**env, 'RUNNER_ENVIRONMENT':'github-hosted',
                     'GITHUB_WORKFLOW_REF':'sv3t0v1k/homecloud/.github/workflows/test-signed-native-replacement.yml@refs/heads/main',
                     **(replace_env or {})},
            getuid=lambda:real_uid, geteuid=lambda:effective_uid, lstat=mock.Mock(side_effect=lstat),
            O_RDWR=os.O_RDWR, O_NOFOLLOW=os.O_NOFOLLOW, O_CLOEXEC=os.O_CLOEXEC,
            major=os.major, minor=os.minor,
            open=mock.Mock(side_effect=opens), fstat=mock.Mock(return_value=SimpleNamespace(
                **{**vars(device),**(open_device or {})})), close=mock.Mock(),
        )
        acl = mock.Mock(side_effect=acl_error)
        with (mock.patch.dict(host['boot'].__globals__,{'os':bound_os,'sys':SimpleNamespace(platform=platform),
                  'subprocess':SimpleNamespace(run=acl, DEVNULL=subprocess.DEVNULL,
                                               SubprocessError=subprocess.SubprocessError)}),
              contextlib.redirect_stdout(io.StringIO()) as output):
            yield bound_os, acl, output

    def test_kvm_device_acl_is_refreshed_only_after_denial_for_same_runner(self):
        target=host['pin']('test')
        denied=PermissionError(errno.EACCES,'synthetic sensitive value')
        with self.hosted_kvm(opens=[91,denied,92,denied,93]) as (system,acl,output):
            for phase in ('capture','replace','resume'):
                host['require_kvm_access'](target,phase,1001)
        self.assertEqual(system.open.call_args_list,5*[mock.call(
            '/dev/kvm',os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC)])
        self.assertEqual(system.close.call_args_list,[mock.call(91),mock.call(92),mock.call(93)])
        expected=mock.call(['/usr/bin/sudo','-n','--','/usr/bin/setfacl','--no-mask','-m',
                            'u:1001:rw-','--','/dev/kvm'], stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=10)
        self.assertEqual(acl.call_args_list,[expected,expected])
        self.assertEqual(output.getvalue().splitlines(),[
            'HC_NATIVE_KVM_ACCESS phase=replace acl_refreshed=true',
            'HC_NATIVE_KVM_ACCESS phase=resume acl_refreshed=true',
        ])

    def test_kvm_capture_initial_denial_recovers_without_workflow_grant(self):
        target=host['pin']('test')
        denied=PermissionError(errno.EACCES,'only the errno matters')
        with self.hosted_kvm(opens=[denied,91]) as (system,acl,output):
            host['require_kvm_access'](target,'capture',1001)
        self.assertEqual(acl.call_count,1)
        system.close.assert_called_once_with(91)
        self.assertEqual(output.getvalue(),'HC_NATIVE_KVM_ACCESS phase=capture acl_refreshed=true\n')

    def test_kvm_authority_wrong_device_or_other_errno_never_grants_acl(self):
        target=host['pin']('test')
        for change in (
            {'replace_env':{'RUNNER_ENVIRONMENT':'self-hosted'}},
            {'replace_env':{'CI_RUNNER_KIND':'self-hosted'}},
            {'replace_env':{'GITHUB_WORKFLOW_REF':'other'}},
            {'replace_env':{'GITHUB_TRIGGERING_ACTOR':'other'}},
            {'replace_env':{'GITHUB_REF_PROTECTED':'false'}},
            {'platform':'darwin'}, {'real_uid':0,'effective_uid':0},
            {'effective_uid':0}, {'real_uid':1002,'effective_uid':1002},
            {'parent_mode':0o777},
            {'devices':[{'st_mode':stat.S_IFLNK|0o777}]},
            {'devices':[{'st_mode':stat.S_IFREG|0o660}]},
            {'devices':[{'st_rdev':os.makedev(1,3)}]},
            {'devices':[{'st_uid':1001}]},
            {'devices':[OSError(errno.ENOENT,'not printed')]},
            {'opens':[OSError(errno.EPERM,'not printed')]},
            {'opens':[OSError(errno.ENOENT,'not printed')]},
        ):
            with self.subTest(case=change), self.hosted_kvm(**change) as (_,acl,output):
                with self.assertRaises((ValueError,OSError)):
                    host['require_kvm_access'](target,'replace',1001)
                acl.assert_not_called()
                self.assertEqual(output.getvalue(),'')
        with self.hosted_kvm() as (system,acl,_):
            with self.assertRaises(ValueError):
                host['require_kvm_access']({**target,'manifest':'0'*64},'replace',1001)
            with self.assertRaises(ValueError):
                host['require_kvm_access'](target,'untrusted phase',1001)
            system.lstat.assert_not_called()
            acl.assert_not_called()

    def test_kvm_failed_acl_or_device_drift_never_passes(self):
        target=host['pin']('test')
        denied=PermissionError(errno.EACCES,'synthetic credential should stay private')
        for change,count in (
            ({'opens':[denied], 'devices':[{}, {'st_ino':20}]},0),
            ({'opens':[denied], 'devices':[{}, {}, {'st_dev':43}]},1),
            ({'opens':[denied,denied]},1),
            ({'opens':[denied], 'acl_error':subprocess.TimeoutExpired('private command',10)},1),
            ({'opens':[91], 'open_device':{'st_ino':21}},0),
        ):
            with self.subTest(case=change), self.hosted_kvm(**change) as (system,acl,output):
                with self.assertRaises(ValueError) as failure:
                    host['require_kvm_access'](target,'replace',1001)
                self.assertNotIn('private',str(failure.exception))
                self.assertEqual(acl.call_count,count)
                self.assertEqual(output.getvalue(),'')
                if 'open_device' in change:
                    system.close.assert_called_once_with(91)

    def test_denied_kvm_prelaunch_starts_no_qemu(self):
        target=host['pin']('test')
        denied=mock.Mock(side_effect=ValueError('hosted KVM refusal'))
        with (
            tempfile.TemporaryDirectory() as name,
            mock.patch.dict(host['fixture'],{'qemu_args':lambda *_:['private-fixture']}),
            mock.patch.dict(host['boot'].__globals__,{'require_kvm_access':denied}),
            mock.patch('subprocess.Popen') as qemu,
        ):
            with self.assertRaisesRegex(ValueError,'hosted KVM refusal'):
                host['boot'](Path(name),nonce,target,'replace',runner_uid=1001)
        denied.assert_called_once_with(target,'replace',1001)
        qemu.assert_not_called()

    @staticmethod
    def replacement_receipt(**fields):
        row = dict(phase='REPLACEMENT_MIXED_FENCED', fixture_id=nonce,
                   manifest_sha256=candidate['manifest'], channel='test',
                   mixed_profile_overlay=True, inhibitor_retained=True)
        return (json.dumps({**row, **fields}, sort_keys=True)+'\n').encode()

    @contextlib.contextmanager
    def exit_observation(self, work, transitions, *, diagnostic=b''):
        events = work/'events'
        child = mock.Mock()
        prelaunch = mock.Mock()
        transitions = iter(transitions)
        status = None
        reader, writer = os.pipe()
        with os.fdopen(reader,'rb',buffering=0) as source, os.fdopen(writer,'wb',buffering=0) as sink:
            child.stderr = source
            def poll():
                nonlocal status
                transition = next(transitions, None)
                if transition is not None:
                    status, raw = transition
                    if raw is not None:
                        events.write_bytes(raw)
                    if status is not None:
                        sink.close()
                return status
            child.poll.side_effect = poll
            def start(_argv, *, stdin, stdout, stderr, **kwargs):
                prelaunch.assert_called_once_with(candidate,'replace',1001)
                self.assertEqual(stderr,subprocess.PIPE)
                self.assertTrue(kwargs.get('env',{}).get('LC_ALL') == 'C','QEMU diagnostics need a fixed locale')
                if diagnostic:
                    sink.write(diagnostic)
                return child
            with (
                mock.patch.dict(host['fixture'], {'qemu_args':lambda *_:['private-fixture']}),
                mock.patch('subprocess.Popen', side_effect=start) as started,
                mock.patch.dict(host['boot'].__globals__,{'require_kvm_access':prelaunch}),
                mock.patch('time.sleep'),
                contextlib.redirect_stdout(io.StringIO()) as output,
            ):
                yield output
            started.assert_called_once()
            self.assertTrue(source.closed)

    def test_final_receipt_written_with_clean_exit_is_not_lost(self):
        raw = self.replacement_receipt()
        with tempfile.TemporaryDirectory() as name:
            work = Path(name)
            with self.exit_observation(work, [(0,raw)]) as output:
                host['boot'](work,nonce,candidate,'replace',runner_uid=1001)
            self.assertEqual((work/'evidence-replace.json').read_bytes(),raw)
            self.assertEqual(output.getvalue(), 'HC_NATIVE_REPLACEMENT '+raw.decode())
            self.assertFalse((work/'events').exists())

    def test_final_exit_rechecks_receipt_even_if_a_valid_one_was_seen(self):
        raw = self.replacement_receipt()
        with tempfile.TemporaryDirectory() as name:
            work = Path(name)
            with self.exit_observation(work, [(None,raw),(0,raw+raw)]) as output:
                with self.assertRaisesRegex(ValueError,'duplicate disposable replacement receipt'):
                    host['boot'](work,nonce,candidate,'replace',runner_uid=1001)
            self.assertEqual(output.getvalue(),'')
            self.assertFalse((work/'evidence-replace.json').exists())

    def test_nonzero_and_clean_missing_receipt_are_distinct_closed_refusals(self):
        raw = self.replacement_receipt()
        for status, receipt, error in (
            (7,None,'replace: QEMU_NONZERO_EXIT 7 NO_STDERR$'),
            (7,raw,'replace: QEMU_NONZERO_EXIT 7 NO_STDERR$'),
            (-9,raw,'replace: QEMU_NONZERO_EXIT -9 NO_STDERR$'),
            (0,None,'replace: CLEAN_EXIT_NO_RECEIPT$'),
            (0,b'','replace: CLEAN_EXIT_NO_RECEIPT$'),
            (0,raw[:-1],'replace: CLEAN_EXIT_NO_RECEIPT$'),
        ):
            with self.subTest(status=status, receipt=receipt is not None), tempfile.TemporaryDirectory() as name:
                work = Path(name)
                with self.exit_observation(work, [(status,receipt)]) as output:
                    with self.assertRaisesRegex(ValueError,error):
                        host['boot'](work,nonce,candidate,'replace',runner_uid=1001)
                self.assertEqual(output.getvalue(),'')
                self.assertFalse((work/'evidence-replace.json').exists())

    def test_qemu_failure_shows_only_closed_category(self):
        prefix=b'qemu-system-x86_64: '
        private=b'/private/test-credential-marker'
        for line, reason in (
            (prefix+b'-drive file='+private+b': Failed to get "write" lock', 'LOCK'),
            (prefix+b'-drive file='+private+b': Failed to get shared "write" lock', 'LOCK'),
            (prefix+b'-drive: Could not open '+private+b': No such file or directory', 'FILE_MISSING'),
            (prefix+b'-drive: Could not open '+private+b': Permission denied', 'PERMISSION_DENIED'),
            (prefix+b'-drive file='+private+b': No space left on device', 'NO_SPACE'),
            (prefix+b'-device synthetic: Device or resource busy', 'RESOURCE_UNAVAILABLE'),
            (prefix+b'-device synthetic: Resource temporarily unavailable', 'RESOURCE_UNAVAILABLE'),
            (prefix+b"cannot set up guest memory 'pc.ram': Cannot allocate memory", 'MEMORY'),
            (prefix+b'failed to initialize kvm: No such file or directory', 'KVM_INIT_ENOENT'),
            (prefix+b'invalid accelerator kvm', 'KVM_ACCELERATOR_INVALID'),
            (prefix+b'-netdev user,id=out,restrict=bad: Invalid parameter', 'NETWORK_INIT'),
            (prefix+b'-drive file='+private+b': unrecognised disk failure', 'BLOCK_INIT'),
            (prefix+b'-device unknown: blocked', 'DEVICE_INIT'),
            (b'untrusted input '+private+b': Permission denied', 'UNKNOWN'),
            (prefix+b'unknown decision '+private, 'UNKNOWN'),
        ):
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as name:
                work = Path(name)
                with self.exit_observation(work, [(1,None)], diagnostic=line+b'\n') as output:
                    with self.assertRaises(ValueError) as failure:
                        host['boot'](work,nonce,candidate,'replace',runner_uid=1001)
                self.assertEqual(str(failure.exception),
                                 f'disposable guest exited at replace: QEMU_NONZERO_EXIT 1 {reason}')
                self.assertNotIn(private.decode(),str(failure.exception)+output.getvalue())
                self.assertEqual(output.getvalue(),'')
                self.assertEqual(set(work.iterdir()),set())

    def test_kvm_exact_init_step_and_errno_require_consistent_evidence(self):
        wrapper=b'qemu-system-x86_64: failed to initialize kvm: '
        for before, error, expected in (
            (b'', b'Device or resource busy', 'KVM_INIT_EBUSY'),
            (b'Could not access KVM kernel module: No such file or directory',
             b'No such file or directory', 'KVM_DEVICE_OPEN_ENOENT'),
            (b'Could not access KVM kernel module: Permission denied',
             b'Permission denied', 'KVM_DEVICE_OPEN_EACCES'),
            (b'Could not access KVM kernel module: Operation not permitted',
             b'Operation not permitted', 'KVM_DEVICE_OPEN_EPERM'),
            (b'ioctl(KVM_CREATE_VM) failed: 16 Device or resource busy',
             b'Device or resource busy', 'KVM_CREATE_VM_EBUSY'),
            (b'ioctl(KVM_CREATE_VM) failed: 12 Cannot allocate memory',
             b'Cannot allocate memory', 'KVM_CREATE_VM_ENOMEM'),
            (b'ioctl(KVM_CREATE_VM) failed: 11 Resource temporarily unavailable',
             b'Resource temporarily unavailable', 'KVM_CREATE_VM_EAGAIN'),
            (b'kvm version too old',
             b'Inappropriate ioctl for device', 'KVM_API_VERSION_ENOTTY'),
            (b'kvm version not supported', b'Invalid argument', 'KVM_API_VERSION_EINVAL'),
            (b'kvm version not supported', b'Device or resource busy', 'UNKNOWN'),
            (b'ioctl(KVM_CREATE_VM) failed: 13 Device or resource busy',
             b'Device or resource busy', 'UNKNOWN'),
            (b'ioctl(KVM_CREATE_VM) failed: 16 Permission denied',
             b'Device or resource busy', 'UNKNOWN'),
            (b'Could not access KVM kernel module: Permission denied',
             b'Operation not permitted', 'UNKNOWN'),
            (b'ioctl(KVM_CREATE_VM) failed: 16 Device or resource busy\nunrelated warning',
             b'Device or resource busy', 'KVM_INIT_EBUSY'),
            (b'', b'unclassified-test-secret', 'KVM_INIT_UNKNOWN'),
        ):
            with self.subTest(expected=expected):
                rows=(before+b'\n' if before else b'')+wrapper+error+b'\n'
                actual=host['qemu_exit_category'](rows)
                self.assertEqual(actual,expected)
                self.assertNotIn('unclassified-test-secret',actual)

    def test_qemu_classifier_ignores_partial_prefix_and_uses_closed_categories(self):
        lock=b'qemu-system-x86_64: -drive: Failed to get "write" lock\n'
        missing=b'qemu-system-x86_64: -drive: Could not open ignored: No such file or directory\n'
        classifier=host['qemu_exit_category']
        self.assertEqual(classifier(lock,truncated=False), 'LOCK')
        self.assertEqual(classifier(lock+b'unclassified\n',truncated=True), 'UNKNOWN')
        self.assertEqual(classifier(lock+missing,truncated=True), 'FILE_MISSING')
        self.assertEqual(classifier(b'',truncated=False), 'NO_STDERR')

    def test_real_child_flood_keeps_only_last_8_kib_and_never_leaks(self):
        code = (
            'import os,signal,sys\nsignal.alarm(5)\n'
            'os.write(2,b\'qemu-system-x86_64: -drive: Failed to get "write" lock\\n\')\n'
            'for _ in range(512): os.write(2,b"X"*8192)\n'
            'os.write(2,b"\\nqemu-system-x86_64: -drive: Could not open test-secret-marker: Permission denied\\n")\n'
            'sys.exit(1)\n'
        )
        observed = []
        classifier = host['qemu_exit_category']
        def classify(tail, *, truncated=False):
            self.assertIsInstance(tail,bytes)
            self.assertEqual(len(tail),8192)
            self.assertTrue(truncated)
            observed.append(len(tail))
            return classifier(tail,truncated=truncated)
        boot=host['boot']
        with tempfile.TemporaryDirectory() as name:
            work=Path(name)
            with (
                mock.patch.dict(host['fixture'],{'qemu_args':lambda *_:[sys.executable,'-IB','-c',code]}),
                mock.patch.dict(boot.__globals__,{'qemu_exit_category':classify,'require_kvm_access':mock.Mock()}),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
                contextlib.redirect_stderr(io.StringIO()) as stderr,
            ):
                with self.assertRaisesRegex(ValueError,'^disposable guest exited at replace: QEMU_NONZERO_EXIT 1 PERMISSION_DENIED$'):
                    boot(work,nonce,candidate,'replace',runner_uid=1001)
            self.assertEqual(observed,[8192])
            self.assertEqual(stdout.getvalue()+stderr.getvalue(),'')
            self.assertEqual(set(work.iterdir()),set())

    def test_closed_guest_stop_at_exit_keeps_its_stage(self):
        raw = b'{"phase":"STOP","stage":"INTERRUPT","worker_phase":"VERIFIED_BYTES"}\n'
        with tempfile.TemporaryDirectory() as name:
            work = Path(name)
            with self.exit_observation(work, [(1,raw)]) as output:
                with self.assertRaisesRegex(ValueError,'replace: INTERRUPT VERIFIED_BYTES$'):
                    host['boot'](work,nonce,candidate,'replace',runner_uid=1001)
            self.assertEqual(output.getvalue(),'')
            self.assertFalse((work/'evidence-replace.json').exists())

    def test_capture_admission_consumes_exact_stock_cli_receipt(self):
        import contextlib
        import io
        import json
        root=Path(__file__).resolve().parents[3]
        stock=runpy.run_path(str(root/'deploy/user/update-worker.py'))
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        receipt=dict(channel='test',manifest_sha256=candidate['manifest'],ssd_mode='on',
                     external_profile=False,deployment_commit=candidate['commit'],
                     installed_commit=candidate['commit'],project='fixture')
        output=io.StringIO()
        with contextlib.redirect_stdout(output), mock.patch.dict(
                stock['main'].__globals__,{'recovery_admission':lambda _:receipt}):
            stock['main'](['recovery-admission'],object())
        exact=output.getvalue().strip()
        self.assertEqual(exact.splitlines()[1], 'RECOVERY_IDENTITY_PREFLIGHT_PASS')
        p={'source':candidate['commit']}
        def parse(stdout):
            with mock.patch.dict(capture['admission'].__globals__,{'worker':lambda _:stdout}):
                return capture['admission'](p,'test',candidate['manifest'],False)
        self.assertEqual(parse(exact),receipt)
        row=exact.splitlines()[0]
        wrong_scope=json.dumps({**receipt,'external_profile':True},sort_keys=True)
        duplicate=row.replace('"channel": "test"', '"channel": "release", "channel": "test"',1)
        self.assertNotEqual(duplicate,row)
        for stdout in (row, row+'\nWRONG_MARKER', exact+'\nunexpected',
                       wrong_scope+'\nRECOVERY_IDENTITY_PREFLIGHT_PASS',
                       duplicate+'\nRECOVERY_IDENTITY_PREFLIGHT_PASS'):
            with self.subTest(case=stdout), self.assertRaises((ValueError,RuntimeError)):
                parse(stdout)

    def test_exact_cold_stop_details_are_closed_and_bound_to_resume(self):
        stop = {'phase':'STOP','stage':'COLD_GUARD'}
        detail = {'check':'COLD_BOOT_UNIT_STATE','reason':'COMMAND_SYSTEMCTL_ACTIVE','exit':3}
        row = {**stop,'resume_failure':detail}
        with self.assertRaisesRegex(ValueError,
                r'^disposable replacement stopped at resume: COLD_GUARD COLD_BOOT_UNIT_STATE COMMAND_SYSTEMCTL_ACTIVE 3$'):
            host['accept'](json.dumps(row),nonce,candidate,'resume')
        for bad in ({**detail,'check':'TEST_SECRET'}, {**detail,'reason':'TEST_SECRET'},
                    {**detail,'exit':True}, {**detail,'exit':0}, {**detail,'exit':999},
                    {**detail,'raw':'TEST_SECRET'}, {**detail,'check':'REPEAT_WORKER'},
                    {'check':'COLD_WRITER_FENCE','reason':'OS_EACCES','exit':13}):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError,'^invalid disposable resume refusal details$'):
                host['accept'](json.dumps({**stop,'resume_failure':bad}),nonce,candidate,'resume')
        with self.assertRaisesRegex(ValueError,'^invalid disposable resume refusal details$'):
            host['accept'](json.dumps(row),nonce,candidate,'replace')

    def test_resume_failure_never_exports_data_from_exception(self):
        diagnostic = host['fixture']['resume_failure']
        docker = ('/usr/bin/docker','--config','/etc/homecloud/docker','--host',
                  'unix:///var/run/docker.sock','container','inspect','synthetic-private')
        cases=(
            (ValueError('cold boot did not retain the actual mixed configuration'),
             {'check':'COLD_MIXED_PAIR','reason':'MIXED_PAIR_MISMATCH'}),
            (ValueError('synthetic-private'),{'check':'COLD_MIXED_PAIR','reason':'VALUE_ERROR'}),
            (subprocess.CalledProcessError(3,docker,output=b'synthetic-private',stderr=b'synthetic-private'),
             {'check':'COLD_MIXED_PAIR','reason':'COMMAND_DOCKER_INSPECT','exit':3}),
            (subprocess.CalledProcessError(999,docker,stderr=b'synthetic-private'),
             {'check':'COLD_MIXED_PAIR','reason':'COMMAND_EXIT_UNKNOWN'}),
            (subprocess.TimeoutExpired(docker,100,stderr=b'synthetic-private'),
             {'check':'COLD_MIXED_PAIR','reason':'TIMEOUT_DOCKER_INSPECT'}),
            (PermissionError(errno.EACCES,'synthetic-private','/private/fixture'),
             {'check':'COLD_MIXED_PAIR','reason':'OS_EACCES'}),
            (OSError(9876,'synthetic-private'),{'check':'COLD_MIXED_PAIR','reason':'OS_UNKNOWN'}),
        )
        for error, expected in cases:
            with self.subTest(expected=expected):
                self.assertEqual(diagnostic('COLD_MIXED_PAIR',error),expected)
                self.assertNotIn('synthetic-private',json.dumps(expected))

    def test_capture_stop_rejects_unregistered_stage_text(self):
        import json
        with self.assertRaisesRegex(ValueError,'capture: CAPTURE_BACKUP_APP$'):
            host['accept'](json.dumps({'phase':'STOP','stage':'CAPTURE_BACKUP_APP'}),nonce,candidate,'capture')
        with self.assertRaisesRegex(ValueError,'^invalid disposable capture refusal stage$'):
            host['accept'](json.dumps({'phase':'STOP','stage':'NOT_A_CAPTURE_CODE'}),nonce,candidate,'capture')

    def test_capture_admission_refusal_does_not_mount_any_disk(self):
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        stages=[]
        mount=mock.Mock()
        with mock.patch.dict(capture['prepare_first_boot'].__globals__,{
                'guard':lambda *args:{},
                'admission':mock.Mock(side_effect=RuntimeError('synthetic admission refusal')),
                'mount_fresh':mount}):
            with self.assertRaises(RuntimeError):
                capture['prepare_first_boot']({'source':candidate['commit']},
                    signed_channel='test',signed_manifest=candidate['manifest'],
                    admin_password='synthetic only',disk_uuids={},progress=stages.append)
        self.assertEqual(stages,['CAPTURE_GUARD','CAPTURE_INITIAL_ADMISSION'])
        mount.assert_not_called()

    def test_capture_gives_fresh_fixture_owner_quota_before_internal_upload(self):
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        plan={'id':nonce,'host':'hc-ui-update-'+nonce}
        email=plan['host']+'@example.test'
        owner=dict(id=7,email=email,role='ADMIN',isActive=True,capabilities={'manageUsers':True},
                   storageQuota='0',storageUsed='0')
        calls=[]; stages=[]
        def stock_api(method,path,body=None):
            calls.append((method,path))
            if (method,path)==('POST','/auth/login'):
                self.assertEqual(body,{'email':email,'password':'synthetic only'})
                return {'accessToken':'fixture'}
            if (method,path)==('GET','/users/me'):
                self.assertEqual(api.token,'fixture')
                return dict(owner)
            if (method,path)==('PATCH','/admin/users/7'):
                self.assertEqual(body,{'storageQuota':'65536'})
                self.assertEqual(owner['storageQuota'],'0')
                owner['storageQuota']='65536'
                return {**owner,'fileCount':0,'folderCount':0}
            raise AssertionError('unexpected fixture API call')
        api=mock.Mock()
        api.call.side_effect=stock_api
        class FirstUploadReached(Exception): pass
        def upload(bound_api,name,data):
            self.assertIs(bound_api,api)
            self.assertEqual(name,'internal-canary.txt')
            # Stock SSD admission uses committedBytes + requested <= quota.
            if len(data)>int(owner['storageQuota']):
                raise RuntimeError('Storage quota exceeded')
            raise FirstUploadReached()
        with mock.patch.dict(capture['seed_api'].__globals__,{'Api':lambda _:api,'upload_internal':upload}):
            with self.assertRaises(FirstUploadReached):
                capture['seed_api'](plan,'synthetic only',stages.append)
        self.assertEqual(calls,[('POST','/auth/login'),('GET','/users/me'),('PATCH','/admin/users/7')])
        self.assertEqual(stages,['CAPTURE_API_LOGIN','CAPTURE_API_QUOTA','CAPTURE_API_INTERNAL'])

    def test_quota_provisioning_refuses_another_or_used_owner_without_mutation(self):
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        plan={'id':nonce,'host':'hc-ui-update-'+nonce}
        fresh=dict(id=7,email=plan['host']+'@example.test',role='ADMIN',isActive=True,
                   capabilities={'manageUsers':True},storageQuota='0',storageUsed='0')
        for change in ({'email':'different@example.test'}, {'storageQuota':'2048'},
                       {'storageUsed':'8'}, {'storageUsed':False}, {'isActive':False},
                       {'role':'USER'}, {'capabilities':{'manageUsers':False}}, {'id':True}):
            with self.subTest(case=change):
                api=mock.Mock()
                api.call.return_value={**fresh,**change}
                with self.assertRaises(RuntimeError):
                    capture['provision_fresh_fixture_admin'](api,plan)
                api.call.assert_called_once_with('GET','/users/me')
        api=mock.Mock()
        api.call.side_effect=[fresh,{**fresh,'id':8,'storageQuota':'65536','fileCount':0,'folderCount':0}]
        with self.assertRaises(RuntimeError):
            capture['provision_fresh_fixture_admin'](api,plan)
        self.assertEqual(api.call.call_count,2)

    def test_offsite_fixture_provisions_fixed_private_parents_only(self):
        capture=runpy.run_path(str(Path(__file__).with_name('replacement-first-boot.py')))
        remote=Path('/synthetic/offsite/archives')
        create=mock.Mock()
        with mock.patch.dict(capture['prepare_source_archive_root'].__globals__,{'mkdir_private':create}):
            capture['prepare_source_archive_root'](remote,'archive')
            with self.assertRaises(RuntimeError):
                capture['prepare_source_archive_root'](remote,'another-source')
        self.assertEqual(create.call_args_list,[mock.call(remote),mock.call(remote/'external-v1'),
                                               mock.call(remote/'external-v1'/'archive')])

    def test_candidate_pin_absent_never_provisions(self):
        with (mock.patch('subprocess.Popen') as vm,
              mock.patch.dict(host['APPROVED'],{'test':None,'release':None})):
            with self.assertRaisesRegex(ValueError,'not pinned'):
                host['authorize'](env,'test')
            with self.assertRaisesRegex(ValueError,'not pinned'):
                with mock.patch.dict(os.environ,env,clear=True):
                    host['main']('test')
            vm.assert_not_called()
        for change in ({'GITHUB_TRIGGERING_ACTOR':'other'}, {'GITHUB_REF':'refs/heads/test'},
                       {'CI_RUNNER_KIND':'self-hosted'}, {'GITHUB_EVENT_NAME':'pull_request'}):
            with self.assertRaises(ValueError):
                host['authorize']({**env,**change},'test')
        self.assertEqual(host['pin']('test',approved={'test':candidate}),candidate)
        with self.assertRaises(ValueError):
            host['pin']('release',approved={'release':candidate})

    def test_proof_bound_both_boots_and_repeat(self):
        import json
        e={'phase':'CAPTURE_VERIFIED','fixture_id':nonce,'manifest_sha256':candidate['manifest'],'channel':'test'}
        captured={**e,'same_source_restore':True,'native_move_smoke':True}
        self.assertEqual(host['accept'](json.dumps(captured),nonce,candidate,'capture'),captured)
        for incomplete in (e, {**e,'same_source_restore':True},
                           {**captured,'native_move_smoke':False}, {**captured,'native_move_smoke':1}):
            with self.assertRaises(ValueError):
                host['accept'](json.dumps(incomplete),nonce,candidate,'capture')
        interrupted={**e,'phase':'REPLACEMENT_MIXED_FENCED','mixed_profile_overlay':True,'inhibitor_retained':True}
        self.assertEqual(host['accept'](json.dumps(interrupted),nonce,candidate,'replace'),interrupted)
        with self.assertRaises(ValueError):
            host['accept'](json.dumps({**interrupted,'mixed_profile_overlay':False}),nonce,candidate,'replace')
        b={**e,'phase':'REPLACEMENT_API_VERIFIED','files':2,'registry_markers':3,'repeat_terminal':True,
           'interrupted_roll_forward':True,'cold_boot_verified':True}
        self.assertEqual(host['accept'](json.dumps(b),nonce,candidate,'resume'),b)
        for change in ({'phase':'CAPTURE_VERIFIED'}, {'manifest_sha256':'5'*64}, {'repeat_terminal':False},
                       {'registry_markers':1}, {'password':'never permitted'}):
            with self.assertRaises(ValueError):
                host['accept'](json.dumps({**b,**change}),nonce,candidate,'resume')

    def test_all_changed_product_hashes_gate_native_run(self):
        required={'deploy/user/update-backup.py','deploy/user/update-db-checkpoint.py','scripts/restore.sh',
                  'scripts/restore_maintenance.py'}
        self.assertEqual(len(host['SIGNED_PRODUCT_FILES']),12)
        self.assertTrue(required.issubset(host['SIGNED_PRODUCT_FILES']))
        # Test only the CLI proof predicate; bootstrap signature checks remain
        # independently exercised by the stock signed bootstrap test suite.
        import json
        with mock.patch('subprocess.run') as child:
            host['verify_signed_candidate'](candidate)
        argv=child.call_args.args[0]
        self.assertEqual(len(argv),10)
        hashes=json.loads(argv[-1])
        self.assertEqual(set(hashes),set(host['SIGNED_PRODUCT_FILES']))
        proof={**candidate,'source_files':hashes,'manifest_sha256':candidate['manifest']}
        observed={'tag':candidate['tag'],'manifestSha256':candidate['manifest']}
        trusted={'trusted_test_public_key':lambda:b'synthetic only',
                 'catalogue_entry':lambda **_:observed,
                 'CATALOG_BASE':'fixture-only:', 'real_fetch':lambda _:b'local fixture',
                 'verify_test_lock':lambda *args:(proof,{})}
        import sys
        with mock.patch('runpy.run_path',return_value=trusted),mock.patch.object(sys,'argv',argv[3:]):
            exec(compile(argv[3],'signed-replacement-native-proof','exec'),{})
            for name in sorted(hashes):
                proof['source_files']={**hashes,name:'0'*64}
                with self.subTest(name=name), self.assertRaises(SystemExit):
                    exec(compile(argv[3],'signed-replacement-native-proof','exec'),{})

    def test_dedicated_install_mode_disallows_normal_source_selection(self):
        p={'id':nonce,'host':'hc-ui-update-'+nonce,'mode':guest['REPLACEMENT_MODE'],'ssd':True,
           'source':candidate['commit'],'target':candidate['commit'],'disks':{
             'db':'00000000-0000-4000-8000-000000000001','storage':'00000000-0000-4000-8000-000000000002',
             'upload':'00000000-0000-4000-8000-000000000003'}}
        guest['validate_plan'](p)
        with self.assertRaisesRegex(ValueError,'dedicated'):
            guest['install_source'](p,candidate['manifest'])
        with self.assertRaises(ValueError):
            guest['validate_plan']({**p,'target':'0'*40})


if __name__ == '__main__':
    unittest.main()
