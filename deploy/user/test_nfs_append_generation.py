#!/usr/bin/env python3
"""Pure root retirement/receipt state tests. No Docker writes, no host files."""
import importlib.util, unittest, copy, tempfile, contextlib
from unittest import mock
from pathlib import Path
s=importlib.util.spec_from_file_location('worker',Path(__file__).with_name('update-worker.py'));w=importlib.util.module_from_spec(s);s.loader.exec_module(w)
GEN='ae81c4a0-898f-481f-8b78-65a455db9b74';BOOT='3346f9af-03b3-4f6b-bbb6-219ecbdf331c';CID='2'*64;SOURCE='nfs-append-v1:'+'1'*64;AUTH='3'*64
RECEIPT={'format':'homecloud-nfs-append-generation-v1','generationId':GEN,'sourceIdentity':SOURCE,'containerId':CID,'bootId':BOOT,'authoritySha256':AUTH,'phase':'active','startedAt':'2026-12-24T23:19:00.123456789Z','cgroup':'/system.slice/docker-'+CID+'.scope'}

class GenerationTests(unittest.TestCase):
 def test_valid_exact_old_runtime_and_new_boot_retirement(self):
  self.assertEqual(w.validate_append_generation_receipt(RECEIPT), RECEIPT)
  self.assertEqual(w.append_retirement_decision(RECEIPT,boot='20b14a75-2899-4ad5-980e-cfd42d756b18',removed=False,cgroup_absent=False),{**RECEIPT,'phase':'retired'})
  self.assertEqual(w.append_retirement_decision(RECEIPT,boot=BOOT,removed=True,cgroup_absent=True),{**RECEIPT,'phase':'retired'})
 def test_same_boot_missing_pid_or_elapsed_time_is_not_retirement(self):
  for removed,absent in ((False,False),(False,True),(True,False)):
   with self.assertRaises(w.Refusal):w.append_retirement_decision(RECEIPT,boot=BOOT,removed=removed,cgroup_absent=absent)
 def test_bad_receipts_refused(self):
  for changed in ({'generationId':'../other'},{'sourceIdentity':'not-nfs'},{'containerId':'x'},{'phase':'pending'},{'cgroup':'/system.slice'},{'extra':True},{'startedAt':'never'},{'bootId':'wrong'}):
   with self.subTest(changed=changed),self.assertRaises(w.Refusal):w.validate_append_generation_receipt({**RECEIPT,**changed})

class RegisterTests(unittest.TestCase):
 def test_no_same_boot_rebind_even_if_new_ready_socket(self):
  fresh={**RECEIPT,'generationId':'ae81c4a0-898f-481f-8b78-65a455db9b75'}
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   root=Path(td);stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=root));stack.enter_context(mock.patch.object(w,'inspect_qualified_append_writer',return_value={'receipt':fresh}));stack.enter_context(mock.patch.object(w,'append_ledger_read',return_value=RECEIPT));write=stack.enter_context(mock.patch.object(w,'write_private_file'))
   with self.assertRaises(w.Refusal):w.register_qualified_append_generation({},None,{},'fixture',{})
   write.assert_not_called()
 def test_previous_boot_can_retire_but_unknown_current_registration_not_reused(self):
  fresh={**RECEIPT,'generationId':'ae81c4a0-898f-481f-8b78-65a455db9b75','bootId':'20b14a75-2899-4ad5-980e-cfd42d756b18'}
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   root=Path(td);register={"active.json":RECEIPT};stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=root));stack.enter_context(mock.patch.object(w,'inspect_qualified_append_writer',return_value={'receipt':fresh}));stack.enter_context(mock.patch.object(w,'append_ledger_read',side_effect=lambda d,name:register.get(name)))
   def retire(d,active,**kwargs):
    r=w.append_retirement_decision(active,**kwargs);register.pop('active.json');register['retired-'+active['generationId']+'.json']=r;return r
   stack.enter_context(mock.patch.object(w,'append_ledger_publish_retired',side_effect=retire))
   import json
   stack.enter_context(mock.patch.object(w,'write_private_file',side_effect=lambda path,raw,**_:register.update({path.name:json.loads(raw)})))
   self.assertEqual(w.register_qualified_append_generation({},None,{},'fixture',{}),fresh)
   self.assertEqual(register['retired-'+GEN+'.json']['phase'],'retired')

class RetireRestartedTests(unittest.TestCase):
 def exercise(self, *, explicit=False, wrong_ipc=False, wrong_id=False):
  import json
  events=[];binding={'append_writer':{},'ssd':{'mode':'on'},'authority_sha256':AUTH}
  stopped={'containerId':('7'*64 if wrong_id else CID),'startedAt':'2026-12-24T23:20:00.123456789Z','stopped':True}
  ipc={'generation':{'generationId':('ae81c4a0-898f-481f-8b78-65a455db9b75' if wrong_ipc else GEN),'sourceIdentity':SOURCE,'containerHostname':CID[:12]},'directory':[1,1],'file':[1,2],'socket':[1,3]}
  state={'active':RECEIPT,'container':CID,'retired':None}
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   root=Path(td);journal=root/'retirement.pending.json'
   stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=root))
   stack.enter_context(mock.patch.object(w,'qualified_compose_command',return_value=['docker','compose']))
   stack.enter_context(mock.patch.object(w,'docker_prefix',return_value=['docker']))
   stack.enter_context(mock.patch.object(w,'append_boot_id',return_value=BOOT))
   stack.enter_context(mock.patch.object(w,'inspect_qualified_append_writer',return_value=stopped))
   stack.enter_context(mock.patch.object(w,'append_ipc_snapshot',return_value=ipc))
   stack.enter_context(mock.patch.object(w,'_nfs_profile_present',side_effect=lambda p:p==journal and journal.exists()))
   stack.enter_context(mock.patch.object(w,'append_ledger_read',side_effect=lambda _,name:state['active'] if name=='active.json' else state['retired']))
   stack.enter_context(mock.patch.object(w,'write_private_file',side_effect=lambda path,raw,**_:path.write_bytes(raw)))
   stack.enter_context(mock.patch.object(w,'read_upload_config_bytes',side_effect=lambda path,*_:path.read_bytes()))
   stack.enter_context(mock.patch.object(w,'fsync_dir'))
   def run(c,d,command,**kw):
    if 'rm' in command:events.append('rm');state['container']='';return CID
    if 'stop' in command:events.append('stop');return CID
    return state['container']
   stack.enter_context(mock.patch.object(w,'check_output',side_effect=run))
   def retire(d,old,**kw):
    self.assertFalse(state['container']);self.assertTrue(kw['cgroup_absent']);events.append('retired');state['active']=None;state['retired']={**old,'phase':'retired'};return state['retired']
   stack.enter_context(mock.patch.object(w,'append_ledger_publish_retired',side_effect=retire))
   stack.enter_context(mock.patch.object(w,'append_cleanup_retired_ipc',side_effect=lambda actual:(events.append('cleanup'),self.assertEqual(actual,ipc))))
   try:w.retire_qualified_append_generation({},None,{},'fixture',binding,lambda:None,**({'explicit_stopped_restart':True} if explicit else {}))
   except w.Refusal:return events,False
   self.assertFalse(journal.exists());return events,True
 def test_normal_drain_refuses_restarted_stopped_container(self):
  events,ok=self.exercise();self.assertFalse(ok);self.assertEqual(events,[])
 def test_explicit_recovery_exact_old_ipc_and_stopped_same_id_after_restart(self):
  events,ok=self.exercise(explicit=True);self.assertTrue(ok);self.assertEqual(events,['rm','retired','cleanup'])
 def test_explicit_recovery_foreign_ipc_or_container_never_mutates(self):
  for args in ({'wrong_ipc':True},{'wrong_id':True}):
   events,ok=self.exercise(explicit=True,**args);self.assertFalse(ok);self.assertEqual(events,[])

class StartTests(unittest.TestCase):
 def exercise(self, *, pending=False, active=None, boot=BOOT):
  events=[];binding={'append_writer':{},'ssd':{'mode':'on'},'authority_sha256':AUTH};root=Path('/synthetic-ledger')
  with contextlib.ExitStack() as stack:
   stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=root))
   stack.enter_context(mock.patch.object(w,'qualified_compose_command',return_value=['docker','compose']))
   stack.enter_context(mock.patch.object(w,'append_boot_id',return_value=boot))
   stack.enter_context(mock.patch.object(w,'_nfs_profile_present',side_effect=lambda p:pending and p==root/'retirement.pending.json'))
   state={'active':active}
   stack.enter_context(mock.patch.object(w,'append_ledger_read',side_effect=lambda *_:state['active']))
   def run(c,d,command,**kw):
    if 'up' in command:events.append('up')
    else:events.append('observe')
    return ''
   stack.enter_context(mock.patch.object(w,'check_output',side_effect=run))
   def retire(d,old,**kw):
    events.append('retired');state['active']=None;return {**old,'phase':'retired'}
   stack.enter_context(mock.patch.object(w,'append_ledger_publish_retired',side_effect=retire))
   stack.enter_context(mock.patch.object(w,'register_qualified_append_generation',side_effect=lambda *_:events.append('register')))
   try:w.start_registered_append_writer({},None,{},'fixture',binding)
   except w.Refusal:return events,False
   return events,True
 def test_retired_ipc_cleanup_before_journal_unlink_never_launches(self):
  events,ok=self.exercise(pending=True)
  self.assertFalse(ok);self.assertNotIn('up',events);self.assertNotIn('register',events)
 def test_unexplained_same_boot_active_never_launches(self):
  events,ok=self.exercise(active=RECEIPT)
  self.assertFalse(ok);self.assertNotIn('up',events);self.assertNotIn('retired',events)
 def test_proved_previous_boot_retirement_precedes_launch(self):
  events,ok=self.exercise(active=RECEIPT,boot='20b14a75-2899-4ad5-980e-cfd42d756b18')
  self.assertTrue(ok);self.assertLess(events.index('retired'),events.index('up'));self.assertEqual(events[-1],'register')

class ArchiveRegistrationTests(unittest.TestCase):
 def test_archive_cannot_recreate_explicit_retired_writer(self):
  class StopAtLegacyArchive(Exception):pass
  binding={'append_writer':{},'ssd':{'mode':'on'},'authority_sha256':AUTH};installed={'manifest_sha256':'5'*64};payload=b'fixture'
  with contextlib.ExitStack() as stack:
   for name,value in [('NFS_APPEND_RUNTIME_ENABLED',True),('acquire_operation_locks',mock.Mock(return_value=())),('release_operation_locks',mock.Mock()),('journal_exists',mock.Mock(return_value=False)),('_nfs_profile_present',mock.Mock(return_value=True)),('load_config',mock.Mock(return_value={})),('load_public_key',mock.Mock(return_value=b'fixture')),('read_installed_lock',mock.Mock(return_value=(installed,payload))),('verify_ssd_rollback_locks',mock.Mock()),('assert_no_foreign_operation',mock.Mock()),('verify_local_deployment',mock.Mock(return_value=(installed,payload))),('verify_recovery_runtime',mock.Mock(return_value=('fixture','6'*64))),('qualified_external_compose',mock.Mock(return_value=binding)),('assert_upload_lifecycle_off',mock.Mock(side_effect=StopAtLegacyArchive))]:
    stack.enter_context(mock.patch.object(w,name,value))
   stack.enter_context(mock.patch.object(w.os,'geteuid',return_value=0))
   stack.enter_context(mock.patch.object(w.os.path,'lexists',return_value=False))
   reg=stack.enter_context(mock.patch.object(w,'register_qualified_append_generation',side_effect=w.Refusal('no selected writer')))
   start=stack.enter_context(mock.patch.object(w,'start_registered_append_writer'))
   with self.assertRaises(StopAtLegacyArchive):w.archive(None)
   reg.assert_called_once();start.assert_not_called()

 def test_enrollment_rejects_modified_boot_ipc_recipe(self):
  with mock.patch.object(w,'verify_deployment_parents'),mock.patch.object(w,'read_upload_config_bytes',return_value=b'foreign'):
   with self.assertRaises(w.Refusal):w.require_append_tmpfiles()
  with mock.patch.object(w,'verify_deployment_parents'),mock.patch.object(w,'read_upload_config_bytes',return_value=w._APPEND_TMPFILES_BODY) as read:
   w.require_append_tmpfiles();read.assert_called_once_with(w._APPEND_TMPFILES,0o644,4096)

class ActivationTests(unittest.TestCase):
 def test_partial_profile_and_overlay_publication_replays_exactly(self):
  old=b'legacy overlay';new=b'new overlay';h=w._nfs_sha
  binding={'append_writer':{},'ssd':{'mode':'on'},'sha256':h(new),'payload':new,'authority_sha256':AUTH}
  snapshot={'local':b'local','nfs':b'ro','active':None,'pending':b'append','overlay':old}
  receipt,state=w.append_activation_state(snapshot,binding,'f'*64,b'inventory',old_overlay=h(old));self.assertEqual(state,'before')
  partial={**snapshot,'active':b'append'};self.assertEqual(w.append_activation_state(partial,binding,'f'*64,b'inventory',prior=receipt),(receipt,'profile'))
  done={**partial,'overlay':new};self.assertEqual(w.append_activation_state(done,binding,'f'*64,b'inventory',prior=receipt),(receipt,'complete'))
  for x in ({**partial,'active':b'wrong'},{**partial,'nfs':b'wrong'},{**partial,'overlay':b'wrong'},{**partial,'pending':b'changed'}):
   with self.assertRaises(w.Refusal):w.append_activation_state(x,binding,'f'*64,b'inventory',prior=receipt)
  with self.assertRaises(w.Refusal):w.append_activation_state(partial,binding,'f'*64,b'changed',prior=receipt)

if __name__=='__main__':unittest.main()
