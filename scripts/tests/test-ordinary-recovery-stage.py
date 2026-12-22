#!/usr/bin/env python3
"""Actual Linux sealed stage handoff; no Docker, disks, or SQL."""
import fcntl
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_config as config
import recovery_storage as storage
import restore_storage as restore


@unittest.skipUnless(sys.platform == 'linux' and hasattr(os,'memfd_create')
                     and hasattr(fcntl,'F_ADD_SEALS'),'requires Linux system Python sealing support')
class OrdinaryValidationStage(unittest.TestCase):
    def setUp(self):
        temporary=tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root=Path(temporary.name).resolve()
        self.private=self.root/'.ordinary-validate-12345678'
        self.private.mkdir(mode=0o700)
        self.stage=self.private/'plain'
        self.stage.mkdir(mode=0o700)
        self.generation='hc_20261222T123456Z_'+'a'*16
        self.environment={'fixture':'root worker contract',
                          config.MANUAL_SSD_INTENT:'fixture-intent-legacy-must-refuse'}
        root_fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        self.addCleanup(os.close,root_fd)
        info=os.fstat(root_fd)
        self.approved={'intent':{'action':'validate','generation':self.generation,'project':'hc-ordinary'},
                       'plan':{'authority':'fixture'},
                       'offsite':{'local_identity':[info.st_dev,info.st_ino,restore.external_mount_id(root_fd)]},
                       'policy_sha256':'5'*64,
                       'configuration':{'BACKUP_PRODUCTION_DIR':str(self.root)}}
        for owner,name,options in (
            (config,'load_ordinary_ssd_recovery_config',{'return_value':self.approved}),
            (storage,'qualified_state_path',{}),
            (storage,'verify_user_recovery_locks',{'return_value':(49,50)}),
        ):
            guard=patch.object(owner,name,**options)
            setattr(self,name,guard.start())
            self.addCleanup(guard.stop)

    def sealed(self, stage=None):
        return config.seal_ordinary_validation_stage(self.environment,self.approved,stage or self.stage,
                                                      generation=self.generation)

    def read(self, env, generation=None):
        return config.read_ordinary_validation_stage(env,generation=generation or self.generation)

    def test_restore_bound_stage_is_explicit_read_only_and_cannot_rebind(self):
        self.approved['intent']['action']='restore'
        digest='c'*64
        directory_fd=os.open(self.stage,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        self.addCleanup(os.close,directory_fd)
        with config.seal_ordinary_validation_stage(
                self.environment,self.approved,self.stage,generation=self.generation,
                action='restore',receipt_sha256=digest,stage_directory_fd=directory_fd) as (env,fd):
            self.assertEqual(env[config.MANUAL_SSD_INTENT],self.environment[config.MANUAL_SSD_INTENT])
            staged=config.read_ordinary_validation_stage(env,generation=self.generation,
                                                          action='restore',receipt_sha256=digest,stage_directory_fd=directory_fd)
            self.assertEqual(staged['intent']['action'],'restore')
            self.assertEqual(staged['configuration']['BACKUP_DIR'],str(self.stage))
            with self.assertRaises(PermissionError): os.pwrite(fd,b'change',0)
            for args in ({}, {'action':'restore'}, {'action':'restore','receipt_sha256':'d'*64,'stage_directory_fd':directory_fd},
                         {'action':'restore','receipt_sha256':digest,'stage_directory_fd':49},
                         {'action':'backup','receipt_sha256':digest}):
                with self.subTest(args=args), self.assertRaises(config.ConfigError):
                    config.read_ordinary_validation_stage(env,generation=self.generation,**args)
            with patch.dict(os.environ,env,clear=True):
                with self.assertRaises(config.ConfigError): config.load_config()
            self.approved['intent']['action']='validate'
            with self.assertRaises(config.ConfigError):
                config.read_ordinary_validation_stage(env,generation=self.generation,
                                                        action='restore',receipt_sha256=digest,stage_directory_fd=directory_fd)

    def test_exact_immutable_kernel_lease_blocks_writes_and_wrong_generation(self):
        with self.sealed() as (env,fd):
            self.assertGreaterEqual(fd,10)
            lease=self.read(env)
            self.assertEqual(lease['configuration']['BACKUP_DIR'],str(self.stage))
            with self.assertRaises(PermissionError): os.pwrite(fd,b'change',0)
            with self.assertRaises(config.ConfigError): self.read(env,'hc_20261222T123456Z_'+'b'*16)
        with self.assertRaises(OSError): os.fstat(fd)
        with self.assertRaises(config.ConfigError): self.read(env)

    def test_direct_legacy_mode_cannot_open_this_stage(self):
        with self.sealed() as (env,fd),patch.dict(os.environ,env,clear=True):
            with self.assertRaises(config.ConfigError): config.load_config()
            with patch.dict(os.environ,{config.ORDINARY_VALIDATION_STAGE_FD:str(fd)},clear=True):
                with self.assertRaisesRegex(config.ConfigError,'ordinary coordinator'): config.load_config()
            with self.assertRaises(config.ConfigError): config.load_user_update_checkpoint_config(env)

    def test_unsealed_alias_and_changed_approval_or_stage_refused(self):
        with self.sealed() as (env,fd):
            key=config.ORDINARY_VALIDATION_STAGE_FD
            self.assertIn(key,env)
            with self.assertRaises(config.ConfigError): self.read(dict(env,**{key:'49'}))
            unsealed=os.memfd_create('homecloud-ordinary-application-stage',os.MFD_ALLOW_SEALING)
            dirty=fcntl.fcntl(unsealed,fcntl.F_DUPFD_CLOEXEC,10)
            os.close(unsealed)
            os.fchmod(dirty,0o400)
            try:
                os.write(dirty,os.pread(fd,65536,0))
                with self.assertRaises(config.ConfigError): self.read(dict(env,**{key:str(dirty)}))
            finally:
                os.close(dirty)
            valid=self.approved
            self.load_ordinary_ssd_recovery_config.return_value={**valid,'policy_sha256':'1'*64}
            with self.assertRaises(config.ConfigError): self.read(env)
            self.load_ordinary_ssd_recovery_config.return_value=valid
            self.stage.rename(self.private/'original')
            self.stage.mkdir(mode=0o700)
            with self.assertRaises(config.ConfigError): self.read(env)

    def test_stages_outside_policy_or_with_wrong_action_cannot_be_sealed(self):
        alias=self.private/'alias'
        alias.symlink_to(self.stage,target_is_directory=True)
        for stage in (self.root,self.private,alias):
            with self.subTest(stage=stage.name),self.assertRaises(config.ConfigError),self.sealed(stage):
                self.fail('accepted invalid stage')
        self.approved['intent']['action']='restore'
        with self.assertRaises(config.ConfigError),self.sealed():
            self.fail('accepted non-validation action')


if __name__=='__main__': unittest.main()
