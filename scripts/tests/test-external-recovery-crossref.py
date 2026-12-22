#!/usr/bin/env python3
"""Real-age, same-host synthetic app/sidecar cross-reference integration fixture.

Explicit limits: no PostgreSQL, actual block device, physical remount,
independent physical offsite, stock writer/worker, or operator automation.
Only private temporary fixture roots and real signed-package age are used.
"""
from contextlib import contextmanager, ExitStack
from copy import deepcopy
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
spec=importlib.util.spec_from_file_location('external_crossref',SCRIPTS/'backup-production.py')
backup=importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
import recovery_storage
import restore_storage as storage

SOURCE_KEY='archive'
SOURCE_AUTHORITY=hashlib.sha256(b'synthetic independently selected physical source authority').hexdigest()
APP_GENERATION='hc_20261222T123456Z_1234567890abcdef'
EXTERNAL_GENERATION='hc_20261222T123457Z_1234567890abcdef'
PROJECT='homecloud-fixture'
LIMITS={'max_entries': 16, 'max_bytes': 3*1024*1024}
FAILURES=(OSError,ValueError,RuntimeError,recovery_storage.StorageError)
EXTERNAL_FILES={'Проекты/пример.txt': b'external fixture content\n'*50000,
                'Проекты/empty': b'', 'root.bin': bytes(range(256))*4}
EXTERNAL_DIRS={'Проекты','empty-directory'}


def private_dir(parent,name):
    path=parent/name
    path.mkdir(mode=0o700)
    return path


@contextmanager
def pinned(path,directory):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|(os.O_DIRECTORY if directory else 0))
    before=os.fstat(fd)
    initial_mount=storage.external_mount_id(fd)
    def revalidate(current):
        visible=path.stat(follow_symlinks=False)
        now=os.fstat(current)
        if current!=fd or (before.st_dev,before.st_ino,before.st_mode)!=(now.st_dev,now.st_ino,now.st_mode) \
                or (before.st_dev,before.st_ino,before.st_mode)!=(visible.st_dev,visible.st_ino,visible.st_mode) \
                or storage.external_mount_id(current)!=initial_mount:
            raise recovery_storage.StorageError('fixture independent identity changed')
    try:
        revalidate(fd)
        yield fd,revalidate
    finally:
        os.close(fd)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def age(*args):
    subprocess.run(['age',*(os.fspath(a) for a in args)],check=True,
                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)


@unittest.skipUnless(shutil.which('age') and shutil.which('age-keygen') and
                     Path('/proc/self/fdinfo').is_dir(),
                     'requires real age, age-keygen and Linux mount identity')
class EncryptedCrossReference(unittest.TestCase):
    def setUp(self):
        temporary=tempfile.TemporaryDirectory(prefix='hc-cross-reference-fixture-')
        self.addCleanup(temporary.cleanup)
        self.root=Path(temporary.name)
        self.keys=private_dir(self.root,'keys')
        self.identity=self.keys/'identity'
        self.recipients=self.keys/'recipients'
        subprocess.run(['age-keygen','-o',str(self.identity)],check=True,
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        self.recipients.write_bytes(subprocess.check_output(['age-keygen','-y',str(self.identity)]))
        self.recipients.chmod(0o600)
        self.original=private_dir(self.root,'original')
        self.local=private_dir(self.root,'local-encrypted')
        self.plain=private_dir(self.root,'capture-stage')
        self.offsite=private_dir(self.root,'same-host-offsite-fixture')
        self.recovery=private_dir(self.root,'fresh-recovery')
        self.replacement=private_dir(self.root,'replacement')
        source=private_dir(self.original,'external')
        for d in EXTERNAL_DIRS:
            (source/d).mkdir(mode=0o700)
        for name,value in EXTERNAL_FILES.items():
            (source/name).write_bytes(value)
        stage=private_dir(self.plain,'external')
        with pinned(source,True) as (source_fd,source_pin),pinned(stage,True) as (stage_fd,stage_pin):
            manifest=storage.capture_external_bytes(source_fd,stage_fd,
                    revalidate_source=source_pin,revalidate_stage=stage_pin,limits=LIMITS)
        self.expected_manifest=deepcopy(manifest)
        with pinned(stage,True) as (stage_fd,stage_pin),pinned(self.local,True) as (out_fd,out_pin):
            ref=backup.encrypt_external_generation(stage_fd,out_fd,'sidecar.age',
                    source_key=SOURCE_KEY,source_authority=SOURCE_AUTHORITY,generation=EXTERNAL_GENERATION,
                    manifest=manifest,recipients=self.recipients,revalidate_source=stage_pin,
                    revalidate_output=out_pin,limits=LIMITS)
        self.sidecar=self.offsite/'sidecar.age'
        shutil.copy2(self.local/'sidecar.age',self.sidecar)
        self.assertEqual((sha(self.sidecar),self.sidecar.stat().st_size),(ref['sha256'],ref['size']))

        # This retained independent receipt models the operator's prior
        # selection, not authority inferred from a restored archive.
        self.expected_reference={'format':backup.APP_EXTERNAL_REFERENCE_FORMAT,
                        'generation':APP_GENERATION,'project':PROJECT,'sources':[deepcopy(ref)]}
        internal=private_dir(self.original,'application')
        timestamp='20261222_123456_1234abcd'
        db=internal/f'homecloud_db_{timestamp}.sql.gz'
        db.write_bytes(gzip.compress(b'-- synthetic app fixture only; no PostgreSQL execution\n',mtime=0))
        filetar=internal/f'homecloud_storage_{timestamp}.tar.gz'
        with tarfile.open(filetar,'w:gz') as archive:
            member=tarfile.TarInfo('ordinary-fixture-file')
            content=b'ordinary app data, distinct from external files'
            member.size=len(content)
            archive.addfile(member,io.BytesIO(content))
        meta=internal/f'homecloud_{timestamp}.meta'
        meta.write_bytes(b'synthetic metadata fixture')
        metasha=internal/f'homecloud_{timestamp}.meta.sha256'
        metasha.write_text(sha(meta)+'  '+meta.name+'\n')
        members=[db,filetar,meta,metasha]
        self.expected_application_bytes={p.name:p.read_bytes() for p in members}
        self.assertEqual(len(set(self.expected_application_bytes.values())),4)
        bundle=self.plain/'application.tar'
        with tarfile.open(bundle,'w') as archive:
            backup.write_application_members(archive,members,reference=self.expected_reference)
        generation=private_dir(self.local,APP_GENERATION)
        age('-R',self.recipients,'-o',generation/'backup.age',bundle)
        (generation/'backup.age').chmod(0o600)
        self.app_receipt={'format':1,'generation':APP_GENERATION,'created_at':'2026-12-22T12:34:56Z',
                          'sha256':sha(generation/'backup.age'),'size':(generation/'backup.age').stat().st_size}
        (generation/'manifest.json').write_text(json.dumps(self.app_receipt,sort_keys=True))
        backup.publish(generation,self.offsite,APP_GENERATION)
        (self.offsite/APP_GENERATION).chmod(0o700)
        self.assertEqual(backup.verify(self.offsite/APP_GENERATION),self.app_receipt)

        # Only ciphertext, independent receipt/keys, and empty fresh roots
        # survive. Do not recover from the local capture/plain archive.
        shutil.rmtree(self.original)
        shutil.rmtree(self.plain)
        shutil.rmtree(self.local)
        self.assertEqual(sorted(p.name for p in self.offsite.iterdir()),[APP_GENERATION,'sidecar.age'])
        self.assertFalse(any(p.exists() for p in (self.original,self.plain,self.local)))


    def test_signed_style_library_generation_checks_app_then_approved_sidecar(self):
        external_root=private_dir(self.offsite,'external-v1')
        source_root=private_dir(external_root,SOURCE_KEY)
        approved=private_dir(source_root,EXTERNAL_GENERATION)
        shutil.copy2(self.sidecar,approved/'source.age')
        stage=private_dir(self.recovery,'pinned-artifact-stage')
        record=self.approved_record()
        def verify():
            with pinned(self.offsite,True) as (offsite_fd,offsite_pin), \
                 pinned(stage,True) as (stage_fd,stage_pin),pinned(self.identity,False) as (key_fd,key_pin):
                def checked_offsite(fd):
                    offsite_pin(fd)
                    key_pin(key_fd)
                return backup.inspect_ordinary_ciphertexts(
                    offsite_fd,stage_fd, approved_receipt=record,identity_file=key_fd,
                    revalidate_offsite=checked_offsite,revalidate_stage=stage_pin,limits=LIMITS)
        actual=verify()
        self.assertEqual(actual,{'application_members':4,'verified_sources':1})
        self.assertEqual(list(stage.iterdir()),[])
        aliased=source_root/'unexpected'
        approved.rename(aliased)
        approved.symlink_to(aliased,target_is_directory=True)
        with self.assertRaises(FAILURES): verify()
        self.assertEqual(list(stage.iterdir()),[])
        self.assertEqual(list(self.replacement.iterdir()),[])


    def test_validation_callback_only_sees_ephemeral_app_stage_after_all_sidecars(self):
        external_root=private_dir(self.offsite,'external-v1')
        source_root=private_dir(external_root,SOURCE_KEY)
        approved=private_dir(source_root,EXTERNAL_GENERATION)
        shutil.copy2(self.sidecar,approved/'source.age')
        stage=private_dir(self.recovery,'validation-workspace')
        calls=[]
        def consume(path):
            self.assertEqual(path.parent.parent,stage)
            self.assertTrue(path.parent.name.startswith('.ordinary-validate-'))
            self.assertEqual(path.name,'plain')
            self.assertEqual({p.name:p.read_bytes() for p in path.iterdir()},self.expected_application_bytes)
            calls.append(path)
        def verify():
            with pinned(self.offsite,True) as (offsite_fd,offsite_pin),pinned(stage,True) as (stage_fd,stage_pin):
                return backup.inspect_ordinary_ciphertexts(
                    offsite_fd,stage_fd,approved_receipt=self.approved_record(),identity_file=self.identity,
                    revalidate_offsite=offsite_pin,revalidate_stage=stage_pin,limits=LIMITS,validated_stage=consume,
                )
        self.assertEqual(verify(),{'application_members':4,'verified_sources':1})
        self.assertEqual(len(calls),1)
        self.assertFalse(calls[0].exists())
        (approved/'source.age').unlink()
        with self.assertRaises(FAILURES): verify()
        self.assertEqual(len(calls),1)
        self.assertEqual(list(self.replacement.iterdir()),[])



    def selected_source_artifact(self):
        external_root=private_dir(self.offsite,'external-v1')
        source_root=private_dir(external_root,SOURCE_KEY)
        approved=private_dir(source_root,EXTERNAL_GENERATION)
        artifact=approved/'source.age'
        shutil.copy2(self.sidecar,artifact)
        return artifact

    def test_selected_source_lease_detects_delete_replace_and_same_size_change(self):
        artifact=self.selected_source_artifact()
        original=artifact.read_bytes()
        for change in ('delete','replace','same-size'):
            with self.subTest(change=change):
                with pinned(self.offsite,True) as (offsite_fd,offsite_pin),ExitStack() as lease:
                    manifests,check=backup.lease_selected_ordinary_source_artifacts(
                        lease,offsite_fd,self.expected_reference['sources'],identity=self.identity,
                        revalidate_offsite=offsite_pin,limits=LIMITS,
                    )
                    self.assertEqual(manifests,{SOURCE_KEY:self.expected_manifest})
                    with patch.object(backup,'verify_external_generation_bytes',side_effect=AssertionError('no repeat age')), \
                         patch.object(backup,'_external_age_file_hash',side_effect=AssertionError('no repeat hash')):
                        check()
                    if change=='delete':
                        artifact.unlink()
                    elif change=='replace':
                        artifact.rename(artifact.parent/'retained')
                        artifact.write_bytes(original)
                        artifact.chmod(0o600)
                    else:
                        before=artifact.stat()
                        artifact.write_bytes(original[:-1]+bytes([original[-1]^1]))
                        os.utime(artifact,ns=(before.st_atime_ns,before.st_mtime_ns))
                        self.assertEqual(artifact.stat().st_size,before.st_size)
                    with self.assertRaises(FAILURES):check()
                if change=='replace':
                    self.assertEqual((artifact.parent/'retained').read_bytes(),original)
                artifact.write_bytes(original)
                artifact.chmod(0o600)

    def test_receipt_commit_guard_refuses_late_change_and_cleans_only_pending_record(self):
        artifact=self.selected_source_artifact()
        receipts=private_dir(self.recovery,'receipt-fixture')
        preserve=receipts/'existing'
        preserve.write_bytes(b'owner receipt unaffected')
        with pinned(self.offsite,True) as (offsite_fd,offsite_pin),ExitStack() as lease:
            _,check=backup.lease_selected_ordinary_source_artifacts(
                lease,offsite_fd,self.expected_reference['sources'],identity=self.identity,
                revalidate_offsite=offsite_pin,limits=LIMITS,
            )
            def late():
                self.assertEqual(len(list(receipts.glob('.pending-*'))),1)
                artifact.unlink()
                check()
            with patch.object(recovery_storage,'qualified_state_path',return_value=None),self.assertRaises(FAILURES):
                backup.store_ordinary_record(receipts,APP_GENERATION,b'fixture receipt',
                                             verify_before_commit=late)
        self.assertEqual(list(receipts.iterdir()),[preserve])
        self.assertEqual(preserve.read_bytes(),b'owner receipt unaffected')

    def test_inspection_refuses_success_when_validated_stage_consumer_loses_source(self):
        artifact=self.selected_source_artifact()
        stage=private_dir(self.recovery,'late-consumer-workspace')
        called=[]
        def consume(path):
            called.append(path)
            artifact.unlink()
        with pinned(self.offsite,True) as (offsite_fd,offsite_pin),pinned(stage,True) as (stage_fd,stage_pin):
            with self.assertRaises(FAILURES):
                backup.inspect_ordinary_ciphertexts(
                    offsite_fd,stage_fd,approved_receipt=self.approved_record(),identity_file=self.identity,
                    revalidate_offsite=offsite_pin,revalidate_stage=stage_pin,limits=LIMITS,validated_stage=consume,
                )
        self.assertEqual(len(called),1)
        self.assertEqual(list(stage.iterdir()),[])

    def test_app_backup_refuses_receipt_when_publish_loses_source_and_retains_output(self):
        # Actual age source verification; other app/native operations are
        # synthesized so this detects the coordinator boundary without a DB.
        import recovery_config as config
        from contextlib import nullcontext
        artifact=self.selected_source_artifact()
        app_output=self.offsite/'unapproved-app-output'
        stage=private_dir(self.recovery,'app-capture-workspace')
        paths={'BACKUP_OFFSITE_DIR':str(self.offsite),'BACKUP_PRODUCTION_DIR':str(stage),
               'BACKUP_AGE_RECIPIENTS_FILE':str(self.recipients),'BACKUP_AGE_IDENTITY_FILE':str(self.identity)}
        approved={'configuration':paths,'offsite':{'offsite_identity':None,'local_identity':None},
                  'plan':{'manual_external_entries':[],'manual_live_sources':{}}}
        runtime={'UPDATE_CHANNEL':'test','COMPOSE_PROJECT_NAME':PROJECT}
        manifest={'manifest_sha256':'5'*64}
        def open_root(stack,path,identity):
            return stack.enter_context(pinned(Path(path),True))
        def open_key(stack,path):
            fd,check=stack.enter_context(pinned(Path(path),False))
            return fd,lambda:check(fd)
        def publish(*args,**kwargs):
            app_output.write_bytes(b'preserve unapproved output')
            artifact.unlink()
            return self.approved_record(),lambda:None
        transport=b'from contextlib import nullcontext\ndef receive_ssd_drain_channel(*args,**kwargs): return nullcontext({})\n'
        with ExitStack() as mocks:
            for module,name,options in (
                (config,'load_ordinary_ssd_recovery_config',{'return_value':approved}),
                (config,'signed_recovery_source',{'return_value':transport}),
                (recovery_storage,'verify_user_recovery_identity',{'return_value':(runtime,manifest)}),
                (recovery_storage,'user_recovery_runtime_root',{'return_value':self.root}),
                (recovery_storage,'qualified_state_path',{'return_value':None}),
                (recovery_storage,'verify_user_recovery_locks',{'return_value':()}),
                (recovery_storage,'ordinary_backup_window',{'return_value':nullcontext({})}),
                (backup,'load_ordinary_capture_references',{'return_value':self.expected_reference['sources']}),
                (backup,'open_ordinary_inspection_root',{'side_effect':open_root}),
                (backup,'open_ordinary_inspection_key',{'side_effect':open_key}),
                (backup,'capture_ordinary_application_products',{'return_value':None}),
                (backup,'lease_ordinary_application_generation',{'side_effect':publish}),
            ):
                mocks.enter_context(patch.object(module,name,**options))
            receipt=mocks.enter_context(patch.object(backup,'store_ordinary_record'))
            mocks.enter_context(patch.dict(os.environ,{},clear=False))
            with self.assertRaises(FAILURES):
                backup.run_ordinary_application_backup({'HOMECLOUD_ORDINARY_DRAIN_FD':'fixture'})
            receipt.assert_not_called()
        self.assertEqual(app_output.read_bytes(),b'preserve unapproved output')

    def test_operator_source_backup_publishes_only_verified_new_separate_generation(self):
        src=private_dir(self.recovery,'approved-snapshot-fixture')
        (src/'selected.txt').write_bytes(b'independent source bytes')
        outgoing=private_dir(self.recovery,'source-archive-workspace')
        scope=private_dir(self.offsite,'external-v1')
        scope=private_dir(scope,SOURCE_KEY)
        def publish():
            with pinned(src,True) as (source,source_check),pinned(self.offsite,True) as (remote,remote_check), \
                 pinned(outgoing,True) as (stage,stage_check):
                return backup.publish_ordinary_external_generation(
                    source,remote,stage,source_key=SOURCE_KEY,source_authority=SOURCE_AUTHORITY,
                    generation=EXTERNAL_GENERATION,recipients=self.recipients,identity_file=self.identity,
                    revalidate_source=source_check,revalidate_offsite=remote_check,
                    revalidate_stage=stage_check,limits=LIMITS,
                )
        reference=publish()
        artifact=scope/EXTERNAL_GENERATION/'source.age'
        self.assertEqual((reference['sha256'],reference['size']),(sha(artifact),artifact.stat().st_size))
        self.assertEqual(reference['source_authority'],SOURCE_AUTHORITY)
        approved=private_dir(self.recovery,'verified-published-source')
        with pinned(artifact,False) as (cipher,cipher_pin),pinned(approved,True) as (flat,flat_pin):
            manifest=backup.decrypt_external_generation(cipher,flat,expected_ref=reference,
                identity_file=self.identity,revalidate_cipher=cipher_pin,revalidate_stage=flat_pin,limits=LIMITS)
        self.assertEqual(len(manifest['entries']),1)
        self.assertEqual(manifest['entries'][0]['path'],['selected.txt'])
        with self.assertRaises(FileExistsError): publish()
        self.assertEqual(sha(artifact),reference['sha256'])
        self.assertEqual(list(outgoing.iterdir()),[])



    def test_operator_prepares_exact_new_target_without_export_or_any_enrollment(self):
        external_root=private_dir(self.offsite,'external-v1')
        source_root=private_dir(external_root,SOURCE_KEY)
        approved=private_dir(source_root,EXTERNAL_GENERATION)
        shutil.copy2(self.sidecar,approved/'source.age')
        stage=private_dir(self.recovery,'replacement-workspace')
        approved_ref={'format':'homecloud-ordinary-source-verification-v1',
                      'channel':'test','project':PROJECT,'capture_manifest_sha256':'5'*64,
                      'ref':self.expected_reference['sources'][0]}
        def restore_selected(target_path):
            with pinned(self.offsite,True) as (offsite_fd,offsite_pin),pinned(stage,True) as (ws,workspace_pin), \
                 pinned(target_path,True) as (sink,sink_pin):
                return backup.prepare_ordinary_replacement_bytes(offsite_fd,ws,sink,
                    approved_source_receipt=approved_ref,identity_file=self.identity,
                    revalidate_offsite=offsite_pin,revalidate_stage=workspace_pin,
                    revalidate_target=sink_pin,limits=LIMITS,
                )
        occupied=private_dir(self.recovery,'already-has-data')
        sentinel=occupied/'preserve'
        sentinel.write_bytes(b'owner file unaffected')
        with patch.object(backup.subprocess,'Popen',side_effect=AssertionError('unexpected age for occupied target')):
            with self.assertRaises(FAILURES): restore_selected(occupied)
        self.assertEqual(sentinel.read_bytes(),b'owner file unaffected')
        result=restore_selected(self.replacement)
        self.assertEqual(result['restored_file_count'],len(EXTERNAL_FILES))
        self.assertEqual(result['source_generation'],EXTERNAL_GENERATION)
        self.assertIs(result['enrolled'],False)
        for name,value in EXTERNAL_FILES.items():
            self.assertEqual((self.replacement/name).read_bytes(),value)
        self.assertEqual(list(stage.iterdir()),[])



    def capture_fixture_application(self,app_fd,stage_pin):
        sql=io.BytesIO(gzip.compress(b'CREATE TABLE fixture (id int);'))
        filetar=io.BytesIO()
        with tarfile.open(fileobj=filetar,mode='w:gz') as archive:
            inner=tarfile.TarInfo('verified-file')
            inner.size=3
            archive.addfile(inner,io.BytesIO(b'abc'))
        filetar.seek(0)
        return backup.capture_ordinary_application_stage(
            app_fd,capture_manifest_sha256='5'*64,share_policy={'version':1,'configuration':{}},
            postgres_version='16.11',migration_count=4,pg_dump_source=sql,storage_tar_source=filetar,
            confirm_fence=lambda:None,revalidate_stage=stage_pin,
        )

    def test_application_cipher_lease_preserves_verified_fd_and_rejects_late_changes(self):
        app=private_dir(self.recovery,'app-lease-capture')
        workspace=private_dir(self.recovery,'app-lease-workspace')
        with pinned(app,True) as (app_fd,app_pin):
            self.capture_fixture_application(app_fd,app_pin)
        for index,change in enumerate(('delete','replace','same-size'),1):
            generation='hc_20261222T123456Z_'+f'{index:016x}'
            reference={**self.expected_reference,'generation':generation}
            artifact=self.offsite/generation/'backup.age'
            with self.subTest(change=change),ExitStack() as lease, \
                 pinned(app,True) as (app_fd,app_pin),pinned(self.offsite,True) as (remote,remote_pin), \
                 pinned(workspace,True) as (ws,ws_pin):
                observed=[]
                actual_readback=backup.decrypt_ordinary_application_archive
                def remember(fd,*args,**kwargs):
                    observed.append(fd)
                    return actual_readback(fd,*args,**kwargs)
                with patch.object(backup,'decrypt_ordinary_application_archive',side_effect=remember):
                    record,check=backup.lease_ordinary_application_generation(
                        lease,app_fd,remote,ws,reference=reference,channel='test',
                        capture_manifest_sha256='5'*64,recipients=self.recipients,identity_file=self.identity,
                        revalidate_application=app_pin,revalidate_offsite=remote_pin,
                        revalidate_stage=ws_pin,limits=LIMITS,
                    )
                self.assertEqual(len(observed),1)
                import fcntl
                descriptor=observed[0]
                self.assertEqual(fcntl.fcntl(descriptor,fcntl.F_GETFL)&os.O_ACCMODE,os.O_RDONLY)
                self.assertEqual(os.fstat(descriptor).st_ino,artifact.stat().st_ino)
                original=artifact.read_bytes()
                self.assertEqual(record['application_cipher']['sha256'],hashlib.sha256(original).hexdigest())
                with patch.object(backup,'_external_age_file_hash',side_effect=AssertionError('no repeat hash')), \
                     patch.object(backup,'decrypt_ordinary_application_archive',side_effect=AssertionError('no repeat age')):
                    check()
                if change=='delete':
                    artifact.unlink()
                elif change=='replace':
                    artifact.rename(artifact.parent/'retained')
                    artifact.write_bytes(original)
                    artifact.chmod(0o600)
                else:
                    before=artifact.stat()
                    artifact.write_bytes(original[:-1]+bytes([original[-1]^1]))
                    os.utime(artifact,ns=(before.st_atime_ns,before.st_mtime_ns))
                    self.assertEqual(artifact.stat().st_size,before.st_size)
                with self.assertRaises(FAILURES):check()
            with self.assertRaises(OSError):
                os.fstat(descriptor)
            self.assertTrue(artifact.parent.is_dir())
            if change=='replace':
                self.assertEqual((artifact.parent/'retained').read_bytes(),original)

    def test_actual_app_readback_lease_refuses_receipt_when_app_changes_at_commit(self):
        # Actual source and app age verification; only native DB capture and
        # root authority setup are synthesized. A late same-size change leaves
        # the unapproved generation for operator review, never a receipt.
        import recovery_config as config
        from contextlib import nullcontext
        source=self.selected_source_artifact()
        stage=private_dir(self.recovery,'app-lease-coordinator-workspace')
        receipt_directory=private_dir(self.root,'recovery-verified')
        retained=receipt_directory/'preserve'
        retained.write_bytes(b'owner receipt unaffected')
        paths={'BACKUP_OFFSITE_DIR':str(self.offsite),'BACKUP_PRODUCTION_DIR':str(stage),
               'BACKUP_AGE_RECIPIENTS_FILE':str(self.recipients),'BACKUP_AGE_IDENTITY_FILE':str(self.identity)}
        approved={'configuration':paths,'offsite':{'offsite_identity':None,'local_identity':None},
                  'plan':{'manual_external_entries':[],'manual_live_sources':{}}}
        runtime={'UPDATE_CHANNEL':'test','COMPOSE_PROJECT_NAME':PROJECT}
        manifest={'manifest_sha256':'5'*64}
        def open_root(stack,path,identity):
            return stack.enter_context(pinned(Path(path),True))
        def open_key(stack,path):
            fd,check=stack.enter_context(pinned(Path(path),False))
            return fd,lambda:check(fd)
        def capture(app_fd,scope,**kwargs):
            return self.capture_fixture_application(app_fd,kwargs['revalidate_stage'])
        committed=[]
        real_store=backup.store_ordinary_record
        def store(directory,generation,data,*,verify_before_commit=None):
            def late():
                artifact=self.offsite/generation/'backup.age'
                raw=artifact.read_bytes()
                before=artifact.stat()
                changed=raw[:-1]+bytes([raw[-1]^1])
                artifact.write_bytes(changed)
                os.utime(artifact,ns=(before.st_atime_ns,before.st_mtime_ns))
                self.assertEqual(artifact.stat().st_size,before.st_size)
                committed.append((artifact,changed))
                verify_before_commit()
            return real_store(directory,generation,data,verify_before_commit=late)
        transport=b'from contextlib import nullcontext\ndef receive_ssd_drain_channel(*args,**kwargs): return nullcontext({})\n'
        with ExitStack() as mocks:
            for module,name,options in (
                (config,'load_ordinary_ssd_recovery_config',{'return_value':approved}),
                (config,'signed_recovery_source',{'return_value':transport}),
                (recovery_storage,'verify_user_recovery_identity',{'return_value':(runtime,manifest)}),
                (recovery_storage,'user_recovery_runtime_root',{'return_value':self.root}),
                (recovery_storage,'qualified_state_path',{'return_value':None}),
                (recovery_storage,'verify_user_recovery_locks',{'return_value':()}),
                (recovery_storage,'ordinary_backup_window',{'return_value':nullcontext({})}),
                (backup,'load_ordinary_capture_references',{'return_value':self.expected_reference['sources']}),
                (backup,'open_ordinary_inspection_root',{'side_effect':open_root}),
                (backup,'open_ordinary_inspection_key',{'side_effect':open_key}),
                (backup,'capture_ordinary_application_products',{'side_effect':capture}),
                (backup,'store_ordinary_record',{'side_effect':store}),
            ):
                mocks.enter_context(patch.object(module,name,**options))
            mocks.enter_context(patch.object(recovery_storage,'RELEASE_MAINTENANCE_ROOT',self.root/'maintenance'))
            mocks.enter_context(patch.dict(os.environ,{},clear=False))
            with self.assertRaises(FAILURES):
                backup.run_ordinary_application_backup({'HOMECLOUD_ORDINARY_DRAIN_FD':'fixture'})
        self.assertEqual(len(committed),1)
        artifact,changed=committed[0]
        self.assertEqual(artifact.read_bytes(),changed)
        self.assertEqual(sha(source),self.expected_reference['sources'][0]['sha256'])
        self.assertEqual(list(receipt_directory.iterdir()),[retained])
        self.assertEqual(retained.read_bytes(),b'owner receipt unaffected')

    @contextmanager
    def restore_preparation_fixture(self,*,sql_effect=None,wrong_profile=False):
        # Actual source and app ciphertext/metadata, synthetic signed policy
        # and isolated SQL launcher. No actual PostgreSQL or live restore.
        import recovery_config as config
        source=self.selected_source_artifact()
        app=private_dir(self.recovery,'restore-prep-application')
        workspace=private_dir(self.recovery,'restore-prep-workspace')
        generation='hc_20261222T123456Z_'+'9'*16
        reference={**self.expected_reference,'generation':generation}
        with pinned(app,True) as (app_fd,app_pin),pinned(self.offsite,True) as (remote,remote_pin), \
             pinned(workspace,True) as (ws,ws_pin):
            metadata=self.capture_fixture_application(app_fd,app_pin)
            receipt=backup.publish_ordinary_application_generation(
                app_fd,remote,ws,reference=reference,channel='test',capture_manifest_sha256='5'*64,
                recipients=self.recipients,identity_file=self.identity,revalidate_application=app_pin,
                revalidate_offsite=remote_pin,revalidate_stage=ws_pin,limits=LIMITS,
            )
        shutil.rmtree(app)
        raw=json.dumps(receipt,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n'
        paths={'BACKUP_OFFSITE_DIR':str(self.offsite),'BACKUP_PRODUCTION_DIR':str(workspace),
               'BACKUP_AGE_IDENTITY_FILE':str(self.identity)}
        intent={'action':'restore','generation':generation,'channel':'test','project':PROJECT,
                'manifest_sha256':'5'*64,'external':{'authority_sha256':'a'*64}}
        approved={'configuration':paths,'offsite':{'offsite_identity':None,'local_identity':None},
                  'plan':{},'intent':intent}
        runtime={'UPDATE_CHANNEL':'test','COMPOSE_PROJECT_NAME':PROJECT}
        manifest={'manifest_sha256':'5'*64}
        authorities={SOURCE_KEY:('c'*64 if wrong_profile else SOURCE_AUTHORITY)}
        calls=[]
        def open_root(stack,path,identity):
            return stack.enter_context(pinned(Path(path),True))
        def open_key(stack,path):
            fd,check=stack.enter_context(pinned(Path(path),False))
            return fd,lambda:check(fd)
        def sql(environment,actual,plain,generation_arg,root,manifest_sha256,**kwargs):
            self.assertEqual(actual,approved)
            self.assertEqual(generation_arg,generation)
            self.assertEqual(manifest_sha256,'5'*64)
            self.assertEqual(kwargs['action'],'restore')
            self.assertEqual(kwargs['receipt_sha256'],hashlib.sha256(raw).hexdigest())
            fd=kwargs['stage_directory_fd']
            self.assertEqual(os.fstat(fd).st_ino,Path(plain).stat().st_ino)
            self.assertEqual(Path(plain).name,'plain')
            self.assertTrue(Path(plain).parent.name.startswith('.ordinary-validate-'))
            self.assertEqual(len(os.listdir(fd)),4)
            calls.append((Path(plain),fd))
            if sql_effect:
                sql_effect(Path(plain),source,self.offsite/generation/'backup.age')
        with ExitStack() as mocks:
            for module,name,options in (
                (config,'load_ordinary_ssd_recovery_config',{'return_value':approved}),
                (config,'read_manual_ssd_recovery_intent',{'return_value':intent}),
                (recovery_storage,'verify_user_recovery_identity',{'return_value':(runtime,manifest)}),
                (recovery_storage,'user_recovery_runtime_root',{'return_value':self.root}),
                (recovery_storage,'qualified_state_path',{'return_value':None}),
                (recovery_storage,'read_user_recovery_file',{'return_value':raw}),
                (recovery_storage,'verify_user_recovery_locks',{'return_value':()}),
                (backup,'ordinary_inspection_authorities',{'return_value':authorities}),
                (backup,'open_ordinary_inspection_root',{'side_effect':open_root}),
                (backup,'open_ordinary_inspection_key',{'side_effect':open_key}),
                (backup,'run_native_ordinary_sql_stage',{'side_effect':sql}),
            ):
                mocks.enter_context(patch.object(module,name,**options))
            yield generation,workspace,metadata,receipt,calls

    def test_restore_preparation_yields_exact_verified_readonly_stage_after_sql(self):
        with self.restore_preparation_fixture() as (generation,workspace,metadata,receipt,calls):
            with backup.prepare_ordinary_application_restore({},generation) as prepared:
                self.assertEqual(len(calls),1)
                self.assertEqual(prepared['metadata'],metadata)
                self.assertEqual(prepared['receipt'],receipt)
                self.assertEqual((prepared['plain'],prepared['stage_directory_fd']),calls[0])
                import fcntl
                for role,key in (('db_dump','dump_fd'),('storage_archive','archive_fd')):
                    fd=prepared[key]
                    self.assertEqual(fcntl.fcntl(fd,fcntl.F_GETFL)&os.O_ACCMODE,os.O_RDONLY)
                    self.assertEqual(os.fstat(fd).st_ino,(prepared['plain']/metadata[role]).stat().st_ino)
                    self.assertEqual(hashlib.sha256(os.pread(fd,metadata[role+'_size'],0)).hexdigest(),
                                     metadata[role+'_sha256'])
                    self.assertEqual(os.lseek(fd,0,os.SEEK_CUR),0)
                prepared['check_dump'](prepared['dump_fd'])
                prepared['check_archive'](prepared['archive_fd'])
                with self.assertRaises(FAILURES):
                    prepared['check_dump'](prepared['archive_fd'])
                with self.assertRaises(FAILURES):
                    prepared['check_archive'](prepared['dump_fd'])
                with patch.object(backup,'_external_age_file_hash',side_effect=AssertionError('no repeat hash')), \
                     patch.object(backup,'verify_external_generation_bytes',side_effect=AssertionError('no repeat age')):
                    prepared['check_artifacts']()
                    prepared['confirm']()
            self.assertFalse(calls[0][0].exists())
            self.assertEqual(list(workspace.iterdir()),[])

    def test_restore_preparation_wrong_source_profile_refuses_before_sql(self):
        with self.restore_preparation_fixture(wrong_profile=True) as (generation,workspace,_,_,calls):
            with self.assertRaises(FAILURES),backup.prepare_ordinary_application_restore({},generation):
                self.fail('unexpected prepared restore')
            self.assertEqual(calls,[])
            self.assertEqual(list(workspace.iterdir()),[])

    def test_restore_preparation_isolated_sql_failure_never_yields(self):
        def fail(*args):
            raise ValueError('synthetic isolated SQL preflight failure')
        with self.restore_preparation_fixture(sql_effect=fail) as (generation,workspace,_,_,calls):
            with self.assertRaises(FAILURES),backup.prepare_ordinary_application_restore({},generation):
                self.fail('unexpected prepared restore')
            self.assertEqual(len(calls),1)
            self.assertEqual(list(workspace.iterdir()),[])

    def test_restore_preparation_late_app_loss_never_yields(self):
        def lose(plain,source,application):
            application.unlink()
        with self.restore_preparation_fixture(sql_effect=lose) as (generation,workspace,_,_,calls):
            with self.assertRaises(FAILURES),backup.prepare_ordinary_application_restore({},generation):
                self.fail('unexpected prepared restore')
            self.assertEqual(len(calls),1)
            self.assertEqual(list(workspace.iterdir()),[])

    def test_restore_preparation_late_artifact_change_refuses_and_retains_stage(self):
        changed=[]
        def alter(plain,source,application):
            dump=next(plain.glob('*.sql.gz'))
            before=dump.stat()
            raw=dump.read_bytes()
            value=raw[:-1]+bytes([raw[-1]^1])
            dump.write_bytes(value)
            os.utime(dump,ns=(before.st_atime_ns,before.st_mtime_ns))
            changed.append((dump,value))
        with self.restore_preparation_fixture(sql_effect=alter) as (generation,workspace,_,_,calls):
            with self.assertRaises(FAILURES),backup.prepare_ordinary_application_restore({},generation):
                self.fail('unexpected prepared restore')
            self.assertEqual(len(calls),1)
            self.assertEqual(changed[0][0].read_bytes(),changed[0][1])

    def test_restore_preparation_confirm_rejects_source_loss_after_yield(self):
        with self.restore_preparation_fixture() as (generation,workspace,_,_,calls):
            with backup.prepare_ordinary_application_restore({},generation) as prepared:
                self.assertEqual(len(calls),1)
                source=self.offsite/'external-v1'/SOURCE_KEY/EXTERNAL_GENERATION/'source.age'
                source.unlink()
                with self.assertRaises(FAILURES):
                    prepared['confirm']()
            self.assertEqual(list(workspace.iterdir()),[])

    def test_restore_preparation_late_plain_swap_refuses_and_preserves_replacement(self):
        replaced=[]
        def swap(plain,source,application):
            plain.rename(plain.parent/'original')
            plain.mkdir(mode=0o700)
            sentinel=plain/'preserve'
            sentinel.write_bytes(b'unknown owner data')
            replaced.append(sentinel)
        with self.restore_preparation_fixture(sql_effect=swap) as (generation,workspace,_,_,calls):
            with self.assertRaises(FAILURES),backup.prepare_ordinary_application_restore({},generation):
                self.fail('unexpected prepared restore')
            self.assertEqual(len(calls),1)
            self.assertEqual(replaced[0].read_bytes(),b'unknown owner data')

    def test_application_capture_publishes_streamed_encrypted_app_without_overwrite(self):
        app=private_dir(self.recovery,'captured-app')
        scratch=private_dir(self.recovery,'capture-readback')
        selected='hc_20261222T123456Z_'+'9'*16
        reference={**self.expected_reference,'generation':selected}
        sql=io.BytesIO(gzip.compress(b'CREATE TABLE fixture (id int);'))
        filetar=io.BytesIO()
        with tarfile.open(fileobj=filetar,mode='w:gz') as archive:
            inner=tarfile.TarInfo('verified-file')
            inner.size=3
            archive.addfile(inner,io.BytesIO(b'abc'))
        filetar.seek(0)
        with pinned(app,True) as (app_fd,app_check):
            backup.capture_ordinary_application_stage(
                app_fd,capture_manifest_sha256='5'*64,share_policy={'version':1,'configuration':{}},
                postgres_version='16.11',migration_count=4,pg_dump_source=sql,storage_tar_source=filetar,
                confirm_fence=lambda:None,revalidate_stage=app_check,
            )

        def publish():
            with pinned(app,True) as (application,app_check),pinned(self.offsite,True) as (offsite,offsite_check), \
                 pinned(scratch,True) as (workspace,ws_check):
                return backup.publish_ordinary_application_generation(
                    application,offsite,workspace,reference=reference,channel='test',capture_manifest_sha256='5'*64,
                    recipients=self.recipients,identity_file=self.identity,revalidate_application=app_check,
                    revalidate_offsite=offsite_check,revalidate_stage=ws_check,limits=LIMITS,
                )
        result=publish()
        path=self.offsite/selected/'backup.age'
        self.assertEqual(result['reference'],reference)
        self.assertEqual(result['application_cipher'],{'sha256':sha(path),'size':path.stat().st_size})
        self.assertFalse(any(scratch.iterdir()))
        with self.assertRaises(FileExistsError): publish()
        self.assertEqual(sha(path),result['application_cipher']['sha256'])


    def approved_record(self,expected=None):
        expected=self.expected_reference if expected is None else expected
        receipt_data={'format':backup.ORDINARY_VERIFICATION_FORMAT,'channel':'test',
                      'capture_manifest_sha256':'5'*64,
                      'application_cipher':{key:self.app_receipt[key] for key in ('sha256','size')},
                      'reference':expected}
        return backup.parse_ordinary_verification_receipt(
            json.dumps(receipt_data,sort_keys=True,separators=(',',':')).encode()+b'\n',
            channel='test',project=PROJECT,generation=APP_GENERATION,
            expected_source_authorities={SOURCE_KEY:SOURCE_AUTHORITY})

    def recover(self,reference=None,*,target_override=None):
        expected=self.expected_reference if reference is None else reference
        with tempfile.TemporaryDirectory(prefix='validate-',dir=self.recovery) as tmp:
            workspace=Path(tmp)
            stage=private_dir(workspace,'flat')
            application=private_dir(workspace,'application')
            # The root-held receipt and cipher FD must agree before the
            # application verifier runs, independent of offsite manifest.json.
            receipt=self.approved_record(expected)
            with pinned(self.offsite/APP_GENERATION/'backup.age',False) as (app_fd,app_pin), \
                 pinned(application,True) as (app_stage_fd,app_stage_pin):
                self.assertEqual(backup.decrypt_ordinary_application_archive(app_fd,app_stage_fd,
                    approved_receipt=receipt,identity_file=self.identity,
                    revalidate_cipher=app_pin,revalidate_stage=app_stage_pin),len(self.expected_application_bytes))
            self.assertEqual({p.name:p.read_bytes() for p in application.iterdir()},
                             self.expected_application_bytes)
            self.assertEqual(len(expected['sources']),1)
            with pinned(self.sidecar,False) as (sidecar_fd,sidecar_pin),pinned(stage,True) as (stage_fd,stage_pin):
                manifest=backup.decrypt_external_generation(sidecar_fd,stage_fd,
                    expected_ref=expected['sources'][0],identity_file=self.identity,
                    revalidate_cipher=sidecar_pin,revalidate_stage=stage_pin,limits=LIMITS)
                self.assertEqual(manifest,self.expected_manifest)
                storage.validate_external_bytes(stage_fd,manifest,revalidate_stage=stage_pin,limits=LIMITS)
                with ExitStack() as stack:
                    target_fd,target_pin=target_override if target_override is not None else stack.enter_context(pinned(self.replacement,True))
                    storage.restore_external_bytes(stage_fd,target_fd,manifest,
                        revalidate_stage=stage_pin,revalidate_target=target_pin,limits=LIMITS)

    def test_offsite_only_five_members_and_exact_external_replacement_bytes(self):
        self.recover()
        self.assertEqual({str(p.relative_to(self.replacement)) for p in self.replacement.rglob('*') if p.is_dir()},EXTERNAL_DIRS)
        files={str(p.relative_to(self.replacement)):p for p in self.replacement.rglob('*') if p.is_file()}
        self.assertEqual(set(files),set(EXTERNAL_FILES))
        for name,path in files.items():
            self.assertEqual(sha(path),hashlib.sha256(EXTERNAL_FILES[name]).hexdigest())
            self.assertEqual(stat.S_IMODE(path.stat().st_mode),0o600)
        self.assertFalse(self.original.exists())

    def test_matching_untrusted_manifest_does_not_authorize_replaced_application_cipher(self):
        cipher=self.offsite/APP_GENERATION/'backup.age'
        body=bytearray(cipher.read_bytes())
        body[-11]^=1
        cipher.write_bytes(body)
        untrusted={**self.app_receipt,'sha256':sha(cipher)}
        (cipher.parent/'manifest.json').write_text(json.dumps(untrusted))
        self.assertEqual(backup.verify(cipher.parent),untrusted)
        with patch.object(backup.subprocess,'Popen',side_effect=AssertionError('unexpected age')):
            with self.assertRaises(FAILURES): self.recover()
        self.assertEqual(list(self.replacement.iterdir()),[])

    def test_wrong_or_missing_app_reference_never_reaches_replacement(self):
        wrong=deepcopy(self.expected_reference)
        wrong['sources'][0]['index_sha256']='b'*64
        missing=deepcopy(self.expected_reference)
        missing['sources']=[]
        for expected in (wrong,missing):
            with self.subTest(reference=expected),self.assertRaises(FAILURES):
                self.recover(expected)
            self.assertEqual(list(self.replacement.iterdir()),[])

    def test_validly_encrypted_legacy_app_missing_required_fifth_member(self):
        # This is a new synthetic, validly encrypted application fixture,
        # not ciphertext modification or a mismatched app receipt. Even
        # correct ordinary members cannot substitute for the required ref.
        with tempfile.TemporaryDirectory(prefix='legacy-fixture-',dir=self.recovery) as tmp:
            workspace=Path(tmp)
            files=private_dir(workspace,'files')
            members=[]
            for name,data in self.expected_application_bytes.items():
                member=files/name
                member.write_bytes(data)
                members.append(member)
            bundle=workspace/'legacy.tar'
            with tarfile.open(bundle,'w') as archive:
                backup.write_application_members(archive,members,reference=None)
            encrypted=workspace/'legacy.age'
            age('-R',self.recipients,'-o',encrypted,bundle)
            destination=self.offsite/APP_GENERATION/'backup.age'
            encrypted.replace(destination)
            self.app_receipt.update(sha256=sha(destination),size=destination.stat().st_size)
            (destination.parent/'manifest.json').write_text(json.dumps(self.app_receipt,sort_keys=True))
        self.assertEqual(backup.verify(self.offsite/APP_GENERATION),self.app_receipt)
        with self.assertRaises(ValueError):
            self.recover()
        self.assertEqual(list(self.replacement.iterdir()),[])

    def test_missing_sidecar_refuses_before_replacement(self):
        self.sidecar.unlink()
        with self.assertRaises(FileNotFoundError):
            self.recover()
        self.assertEqual(list(self.replacement.iterdir()),[])

    def test_changed_sidecar_ciphertext_refuses_before_replacement(self):
        raw=self.sidecar.read_bytes()
        self.sidecar.write_bytes(raw[:-1]+bytes([raw[-1]^1]))
        with self.assertRaises(FAILURES):
            self.recover()
        self.assertEqual(list(self.replacement.iterdir()),[])

    def test_actual_inode_swap_refuses_before_replacement(self):
        old=self.root/'old-target'
        with pinned(self.replacement,True) as authority:
            self.replacement.rename(old)
            self.replacement.mkdir(mode=0o700)
            with self.assertRaises(recovery_storage.StorageError):
                self.recover(target_override=authority)
        self.assertEqual(list(old.iterdir()),[])
        self.assertEqual(list(self.replacement.iterdir()),[])

    def test_simulated_mount_id_change_refuses_before_replacement(self):
        # No CAP_SYS_ADMIN/real remount claim: inject the changed mount ID at
        # the pinned target only, keeping real Linux IDs for all other FDs.
        with pinned(self.replacement,True) as authority:
            target_fd,_=authority
            actual=storage.external_mount_id
            with patch.object(storage,'external_mount_id',side_effect=lambda fd:actual(fd)+(1 if fd==target_fd else 0)):
                with self.assertRaises(recovery_storage.StorageError):
                    self.recover(target_override=authority)
        self.assertEqual(list(self.replacement.iterdir()),[])


if __name__=='__main__': unittest.main()
