#!/usr/bin/env python3
"""Independent external age envelope; synthetic stage only."""
from contextlib import contextmanager
import hashlib
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
spec=importlib.util.spec_from_file_location('external_age',SCRIPTS/'backup-production.py')
payload=importlib.util.module_from_spec(spec)
spec.loader.exec_module(payload)
LIMITS={'max_entries': 8, 'max_bytes': 3*1024*1024}
SOURCE='archive'
AUTHORITY='a'*64
GENERATION='hc_20261222T123456Z_1234567890abcdef'
DATA=b'synthetic external bytes\n'*50000

@contextmanager
def pinned(path, directory):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|(os.O_DIRECTORY if directory else 0))
    def check(current):
        a,b=os.fstat(current),path.stat(follow_symlinks=False)
        if current != fd or (a.st_dev,a.st_ino)!=(b.st_dev,b.st_ino):
            raise ValueError('fixture root identity changed')
    try:
        yield fd,check
    finally:
        os.close(fd)

class ExternalAge(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.source,self.output,self.target,self.bin = [self.root/name for name in ('source','output','target','bin')]
        for p in (self.source,self.output,self.target,self.bin):
            p.mkdir(mode=0o700)
        (self.source/'blob-00000001').write_bytes(DATA)
        (self.source/'blob-00000001').chmod(0o600)
        self.manifest={'version':1,'entries':[{'path':['Пример'],'kind':'file',
             'blob':'blob-00000001','size':len(DATA),'sha256':hashlib.sha256(DATA).hexdigest()}]}
        self.recipients=self.root/'recipients'
        self.recipients.write_text('fixture only')
        self.identity=self.root/'identity'
        self.identity.write_text('fixture only')
        self.cipher=self.output/'generation.age'

    def fake_age(self):
        fake=self.bin/'age'
        fake.write_text('#!'+sys.executable+'\n'+'''import os,sys,shutil
if sys.argv[1:3]==['-d','-i']:
    if sys.stdin.buffer.read(4)!=b'FAKE':sys.exit(1)
elif sys.argv[1]=='-R':
    sys.stdout.buffer.write(b'FAKE')
else:sys.exit(2)
shutil.copyfileobj(sys.stdin.buffer,sys.stdout.buffer)
sys.stdout.buffer.flush()
if os.environ.get('FIXTURE_AGE_FAIL')==sys.argv[1]:
    print('PRIVATE CHILD ERROR',file=sys.stderr)
    sys.exit(7)
''')
        fake.chmod(0o700)
        return patch.dict(os.environ,{'PATH':str(self.bin)+os.pathsep+os.environ.get('PATH','')})

    def encrypt(self):
        with pinned(self.source,True) as (source,source_check),pinned(self.output,True) as (output,output_check):
            return payload.encrypt_external_generation(source,output,self.cipher.name,source_key=SOURCE,
                  source_authority=AUTHORITY,generation=GENERATION,manifest=self.manifest,
                  recipients=self.recipients,revalidate_source=source_check,revalidate_output=output_check,
                  limits=LIMITS)
    def decrypt(self, ref):
        with pinned(self.cipher,False) as (cipher,cipher_check),pinned(self.target,True) as (target,target_check):
            return payload.decrypt_external_generation(cipher,target,expected_ref=ref,
                    identity_file=self.identity,revalidate_cipher=cipher_check,revalidate_stage=target_check,
                    limits=LIMITS)

    def test_roundtrip_ref_and_existing_output(self):
        with self.fake_age():
            ref=self.encrypt()
            self.assertEqual(ref,{'source_key':SOURCE,'source_authority':AUTHORITY,'generation':GENERATION,
                'index_sha256':hashlib.sha256(payload.external_payload_index(SOURCE,AUTHORITY,self.manifest,limits=LIMITS)[0]).hexdigest(),
                'size':self.cipher.stat().st_size,'sha256':hashlib.sha256(self.cipher.read_bytes()).hexdigest()})
            before=self.cipher.read_bytes()
            with self.assertRaises((ValueError,OSError)):self.encrypt()
            self.assertEqual(self.cipher.read_bytes(),before)
            self.assertEqual(self.decrypt(ref),self.manifest)
            self.assertEqual((self.target/'blob-00000001').read_bytes(),DATA)
    def test_failed_age_encrypt_removes_only_created_cipher(self):
        keep=self.output/'keep';keep.write_bytes(b'leave')
        with self.fake_age(),patch.dict(os.environ,{'FIXTURE_AGE_FAIL':'-R'}):
            with self.assertRaises((RuntimeError,ValueError,OSError)):self.encrypt()
        self.assertEqual(list(self.output.iterdir()),[keep])
        self.assertEqual(keep.read_bytes(),b'leave')
    def test_failed_age_decrypt_after_valid_plaintext_removes_blobs(self):
        with self.fake_age():
            ref=self.encrypt()
            with patch.dict(os.environ,{'FIXTURE_AGE_FAIL':'-d'}):
                with self.assertRaises((RuntimeError,ValueError,OSError)):self.decrypt(ref)
        self.assertEqual(list(self.target.iterdir()),[])
    def test_tamper_and_wrong_expected_source_refuse(self):
        with self.fake_age():
            ref=self.encrypt()
            for bad in (dict(ref,source_key='different'),dict(ref,source_authority='b'*64),
                        dict(ref,index_sha256='b'*64),dict(ref,size=ref['size']+1),
                        dict(ref,generation='../wrong'),dict(ref,extra='x')):
                with self.subTest(bad=bad),self.assertRaises((ValueError,OSError,RuntimeError)):
                    self.decrypt(bad)
                self.assertEqual(list(self.target.iterdir()),[])
            original=self.cipher.read_bytes()
            self.cipher.write_bytes(original[:-1]+bytes([original[-1]^1]))
            with self.assertRaises((ValueError,OSError,RuntimeError)):self.decrypt(ref)
            self.assertEqual(list(self.target.iterdir()),[])
    def test_source_authority_loss_does_not_prevent_owned_cipher_cleanup(self):
        with self.fake_age(),pinned(self.source,True) as (source,source_check),pinned(self.output,True) as (output,output_check):
            def lost(fd):
                source_check(fd)
                if self.cipher.exists():
                    raise ValueError('fixture authority lost after exclusive create')
            with self.assertRaises(ValueError):
                payload.encrypt_external_generation(source,output,self.cipher.name,source_key=SOURCE,
                    source_authority=AUTHORITY,generation=GENERATION,manifest=self.manifest,
                    recipients=self.recipients,revalidate_source=lost,revalidate_output=output_check,
                    limits=LIMITS)
        self.assertEqual(list(self.output.iterdir()),[])

    def test_cipher_authority_loss_after_age_exit_removes_private_blobs(self):
        with self.fake_age():
            ref=self.encrypt()
            with pinned(self.cipher,False) as (cipher,cipher_check),pinned(self.target,True) as (target,target_check):
                completed=False
                finish=payload._external_age_finish
                def after(process):
                    nonlocal completed
                    finish(process)
                    completed=True
                def lost(fd):
                    cipher_check(fd)
                    if completed:
                        raise ValueError('fixture cipher authority lost at completion')
                with patch.object(payload,'_external_age_finish',side_effect=after),self.assertRaises(ValueError):
                    payload.decrypt_external_generation(cipher,target,expected_ref=ref,
                        identity_file=self.identity,revalidate_cipher=lost,revalidate_stage=target_check,
                        limits=LIMITS)
            self.assertEqual(list(self.target.iterdir()),[])

    def verify_only(self,ref):
        with pinned(self.cipher,False) as (cipher,cipher_check):
            os.lseek(cipher,3,os.SEEK_SET)
            try:
                return payload.verify_external_generation_bytes(cipher,expected_ref=ref,
                    identity_file=self.identity,revalidate_cipher=cipher_check,limits=LIMITS)
            finally:
                self.assertEqual(os.lseek(cipher,0,os.SEEK_CUR),3)

    def test_verify_only_no_stage_and_no_plaintext_writes(self):
        (self.target/'keep').write_bytes(b'untouched')
        with self.fake_age():
            ref=self.encrypt()
            with patch.object(payload,'external_payload_stage_guard',side_effect=AssertionError('no stage')), \
                 patch.object(payload,'external_payload_write',side_effect=AssertionError('no output')):
                self.assertEqual(self.verify_only(ref),self.manifest)
        self.assertEqual(list(self.target.iterdir()),[self.target/'keep'])
        self.assertEqual((self.target/'keep').read_bytes(),b'untouched')

    def test_verify_only_fails_closed_after_valid_stdout_nonzero_age(self):
        with self.fake_age():
            ref=self.encrypt()
            with patch.dict(os.environ,{'FIXTURE_AGE_FAIL':'-d'}):
                with self.assertRaises((RuntimeError,ValueError,OSError)):self.verify_only(ref)
        self.assertEqual(list(self.target.iterdir()),[])

    def test_verify_only_ref_and_authority_are_mandatory(self):
        with self.fake_age():
            ref=self.encrypt()
            for bad in (dict(ref,source_key='wrong'),dict(ref,source_authority='b'*64),
                        dict(ref,index_sha256='b'*64),dict(ref,sha256='b'*64),
                        dict(ref,size=ref['size']+1)):
                with self.assertRaises((ValueError,OSError,RuntimeError)):self.verify_only(bad)
            with pinned(self.cipher,False) as (cipher,_):
                with self.assertRaises(ValueError):
                    payload.verify_external_generation_bytes(cipher,expected_ref=ref,
                        identity_file=self.identity,revalidate_cipher=None,limits=LIMITS)
        self.assertEqual(list(self.target.iterdir()),[])

    def test_verify_only_cipher_authority_loss_at_completion(self):
        with self.fake_age():
            ref=self.encrypt()
            with pinned(self.cipher,False) as (cipher,cipher_check):
                completed=False
                finish=payload._external_age_finish
                def after(process):
                    nonlocal completed
                    finish(process)
                    completed=True
                def lost(fd):
                    cipher_check(fd)
                    if completed:
                        raise ValueError('fixture authority lost after age success')
                with patch.object(payload,'_external_age_finish',side_effect=after),self.assertRaises(ValueError):
                    payload.verify_external_generation_bytes(cipher,expected_ref=ref,
                        identity_file=self.identity,revalidate_cipher=lost,limits=LIMITS)
        self.assertEqual(list(self.target.iterdir()),[])

    @unittest.skipUnless(shutil.which('age') and shutil.which('age-keygen'),'real age unavailable')
    def test_real_age_verify_only_rejects_validly_encrypted_bad_frame(self):
        subprocess.run(['age-keygen','-o',str(self.identity)+'-verify'],check=True,
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        self.identity=Path(str(self.identity)+'-verify')
        self.recipients.write_bytes(subprocess.check_output(['age-keygen','-y',str(self.identity)]))
        ref=self.encrypt()
        self.assertEqual(self.verify_only(ref),self.manifest)
        with pinned(self.cipher,False) as (cipher,cipher_check):
            key=os.open(self.identity,os.O_RDONLY|os.O_NOFOLLOW)
            try:
                self.assertEqual(payload.verify_external_generation_bytes(cipher,expected_ref=ref,
                    identity_file=key,revalidate_cipher=cipher_check,limits=LIMITS),self.manifest)
            finally:
                os.close(key)
        framed=subprocess.check_output(['age','-d','-i',str(self.identity),str(self.cipher)],
                                       stderr=subprocess.DEVNULL)
        # Re-encrypt malformed synthetic plaintext, independently bind the
        # new ciphertext digest/size, keep the original expected index. The
        # inner frame and each individual exact blob digest must still fail.
        for malformed in (framed[:-1]+bytes([framed[-1]^1]),framed+b'x',framed[:-1]):
            with self.cipher.open('wb') as out:
                subprocess.run(['age','-R',str(self.recipients)],input=malformed,
                               stdout=out,stderr=subprocess.DEVNULL,check=True)
            false_ref=dict(ref,sha256=hashlib.sha256(self.cipher.read_bytes()).hexdigest(),
                           size=self.cipher.stat().st_size)
            with self.assertRaises((ValueError,OSError,RuntimeError)):self.verify_only(false_ref)
        self.assertEqual(list(self.target.iterdir()),[])

    @unittest.skipUnless(shutil.which('age') and shutil.which('age-keygen'),'real age unavailable')
    def test_real_age_roundtrip_and_authenticated_tamper(self):
        subprocess.run(['age-keygen','-o',str(self.identity)+'-real'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        self.identity=Path(str(self.identity)+'-real')
        public=subprocess.check_output(['age-keygen','-y',str(self.identity)])
        self.recipients.write_bytes(public)
        ref=self.encrypt()
        self.assertNotIn(DATA[:128],self.cipher.read_bytes())
        self.assertEqual(self.decrypt(ref),self.manifest)
        (self.target/'blob-00000001').unlink()
        raw=self.cipher.read_bytes()
        self.cipher.write_bytes(raw[:-1]+bytes([raw[-1]^1]))
        false_ref=dict(ref,sha256=hashlib.sha256(self.cipher.read_bytes()).hexdigest())
        with self.assertRaises((ValueError,OSError,RuntimeError)):self.decrypt(false_ref)
        self.assertEqual(list(self.target.iterdir()),[])

if __name__=='__main__':unittest.main()
