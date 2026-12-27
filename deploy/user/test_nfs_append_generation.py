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

class PrecaptureAbortTransitionTests(unittest.TestCase):
 def setUp(self):
  self.base={'format':'homecloud-nfs-append-precapture-abort-v1','candidate':'5'*64,'previous':'6'*64,'captureSha256':'7'*64,'intentSha256':'8'*64,'generation':RECEIPT}
  self.fresh={**RECEIPT,'generationId':'ae81c4a0-898f-481f-8b78-65a455db9b75','containerId':'4'*64,'cgroup':'/system.slice/docker-'+'4'*64+'.scope'}
  self.state={'marker':True,'active':None,'receipt':None,'archived':False,'starts':0,'clears':0}
 def drive(self, crash=None):
  def confirm():return self.state['marker'],self.state['active']
  def persist(value):
   self.state['receipt']=copy.deepcopy(value)
   if crash==value['phase']:raise RuntimeError('crash')
  def start():
   if self.state['active'] is None:
    self.state['active']=self.fresh;self.state['starts']+=1
   if crash=='writer-started':raise RuntimeError('crash')
   return self.state['active']
  def clear():
   self.state['marker']=False;self.state['clears']+=1
   if crash=='cleared':raise RuntimeError('crash')
  def archive():
   self.state['archived']=True
   if crash=='archived':raise RuntimeError('crash')
  return w.drive_nfs_append_precapture_abort(self.base,self.state['receipt'],confirm=confirm,persist=persist,start_writer=start,clear_marker=clear,archive=archive)
 def test_recovers_exact_old_writer_and_replays_each_durable_boundary(self):
  for crash in ('prepared','writer-started','writer-ready','cleared','archived'):
   with self.subTest(crash=crash):
    self.setUp()
    with self.assertRaises(RuntimeError):self.drive(crash)
    self.drive()
    self.assertEqual(self.state['starts'],1)
    self.assertEqual(self.state['clears'],1)
    self.assertTrue(self.state['archived'])
    self.assertEqual(self.state['receipt']['replacement'],self.fresh)
 def test_absence_or_unrelated_generation_never_admitted(self):
  for marker,active in ((False,None),(True,self.fresh),(True,RECEIPT)):
   with self.subTest(marker=marker,active=active):
    self.setUp();self.state.update(marker=marker,active=active)
    with self.assertRaises(w.Refusal):self.drive()
    self.assertEqual(self.state['starts'],0)
    self.assertEqual(self.state['clears'],0)
 def test_foreign_checkpoint_or_writer_ready_mismatch_refused(self):
  for change in ({'candidate':'9'*64},{'captureSha256':'9'*64},{'replacement':RECEIPT},{'phase':'unexpected'}):
   with self.subTest(change=change):
    self.setUp();self.state['receipt']={**self.base,'phase':'writer-ready','replacement':self.fresh,**change}
    self.state['active']=self.fresh
    with self.assertRaises(w.Refusal):self.drive()
    self.assertEqual(self.state['clears'],0)

class EmptyPrecaptureAbortTests(unittest.TestCase):
 def setUp(self):
  self.base={'format':'homecloud-nfs-append-empty-abort-v1','candidate':'5'*64,'previous':'6'*64,'intentSha256':'8'*64,'generation':RECEIPT}
  self.state={'active':RECEIPT,'receipt':None,'archived':False,'marker':False,'files':False}
 def drive(self,crash=None):
  def confirm():
   if self.state['marker'] or self.state['files']:raise w.Refusal('not empty')
   return self.state['active']
  def persist(value):
   self.state['receipt']=copy.deepcopy(value)
   if crash=='prepared':raise RuntimeError('crash')
  def archive():
   self.state['archived']=True
   if crash=='archived':raise RuntimeError('crash')
  return w.drive_nfs_append_empty_abort(self.base,self.state['receipt'],confirm=confirm,persist=persist,archive=archive)
 def test_preserves_active_writer_and_replays_prepared_intent(self):
  with self.assertRaises(RuntimeError):self.drive('prepared')
  self.drive()
  self.assertTrue(self.state['archived'])
  self.assertEqual(self.state['active'],RECEIPT)
 def test_foreign_writer_or_capture_marker_refused(self):
  for change in ({'active':None},{'active':{**RECEIPT,'containerId':'9'*64}},{'marker':True},{'files':True}):
   with self.subTest(change=change):
    self.setUp();self.state.update(change)
    with self.assertRaises(w.Refusal):self.drive()
    self.assertIsNone(self.state['receipt']);self.assertFalse(self.state['archived'])
 def test_changed_prepared_receipt_refused(self):
  self.state['receipt']={**self.base,'phase':'prepared','intentSha256':'9'*64}
  with self.assertRaises(w.Refusal):self.drive()
  self.assertFalse(self.state['archived'])

class EmptyPrecaptureAdmissionTests(unittest.TestCase):
 def test_refuses_nonempty_capture_or_foreign_stage_before_persist(self):
  for mismatch in ('capture','stage','journal','archived','marker'):
   with self.subTest(mismatch=mismatch), tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
    root=Path(td);base=root/'status-root';status=base/'status';status.mkdir(parents=True)
    identity='5'*64;directory=base/'checkpoints'/identity;directory.mkdir(parents=True)
    app=root/'app';app.mkdir();stage=root/'.homecloud-updater'/identity;stage.mkdir(parents=True)
    (stage/'repo').mkdir();(stage/'runtime.env').write_text('fixture')
    maintenance=root/'etc'/'maintenance';maintenance.mkdir(parents=True)
    if mismatch=='capture':(directory/'capture.json').write_text('{}')
    if mismatch=='stage':(stage/'previous').mkdir()
    if mismatch=='archived':(status/('nfs-append-empty-aborted-intent-'+identity+'.json')).write_text('{}')
    if mismatch=='marker':(maintenance/'maintenance.inhibit').write_text('')
    patches={'BASE_DIR':base,'CONFIG_PATH':maintenance.parent/'update-worker.json',
       'verify_ssd_rollback_locks':mock.Mock(),'verify_deployment_parents':mock.Mock(),
       'verify_deployment_directory':mock.Mock(),'assert_no_foreign_operation':mock.Mock(),
       'journal_exists':mock.Mock(return_value=mismatch=='journal'),
       'ssd_rollback_layout':mock.Mock(return_value=('PREVIOUS_ACTIVE',None,None))}
    for name,value in patches.items():stack.enter_context(mock.patch.object(w,name,value))
    publish=stack.enter_context(mock.patch.object(w,'write_private_file'))
    with self.assertRaises(w.Refusal):w.nfs_append_empty_precapture_abort({'compose_project_dir':str(app)},None,(),{'candidate':identity})
    publish.assert_not_called()
 def test_explicit_resume_dispatches_only_empty_checkpoint(self):
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   base=Path(td);identity='5'*64;entry={'candidate':identity,'previous':'6'*64,'upload_contract':{'mode':'on'}}
   status=base/'status';status.mkdir();(status/'checkpoint-intent.json').write_text('{}')
   (status/('nfs-append-checkpoint-'+identity+'.json')).write_text('{}')
   (base/'checkpoints'/identity).mkdir(parents=True)
   for name,value in [('BASE_DIR',base),('read_checkpoint_intent',mock.Mock(return_value=(entry,b'fixture'))),('verify_ssd_rollback_locks',mock.Mock()),('journal_exists',mock.Mock(return_value=False)),('verify_deployment_parents',mock.Mock()),('verify_deployment_directory',mock.Mock())]:
    stack.enter_context(mock.patch.object(w,name,value))
   empty=stack.enter_context(mock.patch.object(w,'nfs_append_empty_precapture_abort',return_value=True))
   full=stack.enter_context(mock.patch.object(w,'nfs_append_precapture_abort'))
   self.assertTrue(w.recover_checkpoint({},None,(),resume=True));empty.assert_called_once_with({},None,(),entry);full.assert_not_called()

class EmptyPrecaptureTerminalReplayTests(unittest.TestCase):
 def test_archived_prepared_receipt_republishes_lost_stop_only_after_proof(self):
  import json,hashlib
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   base=Path(td);identity='5'*64;previous='6'*64
   status=base/'status';status.mkdir();capture=base/'checkpoints'/identity;capture.mkdir(parents=True)
   upload={'mode':'on'};intent={'candidate':identity,'previous':previous,'upload_contract':upload}
   intent_raw=w.canonical(intent).encode()
   archived=status/('nfs-append-empty-aborted-intent-'+identity+'.json');archived.write_bytes(intent_raw)
   gen={'format':'homecloud-nfs-append-checkpoint-v1','candidate':identity,'generation':RECEIPT}
   (status/('nfs-append-checkpoint-'+identity+'.json')).write_text(w.canonical(gen)+'\n')
   receipt={'format':'homecloud-nfs-append-empty-abort-v1','candidate':identity,'previous':previous,
     'intentSha256':hashlib.sha256(intent_raw).hexdigest(),'generation':RECEIPT,'phase':'prepared'}
   (status/('nfs-append-empty-abort-'+identity+'.json')).write_text(w.canonical(receipt)+'\n')
   installed={'manifest_sha256':previous};payload=b'previous signed fixture'
   binding={'append_writer':{},'ssd':upload,'authority_sha256':AUTH}
   manual={'format':w.STATUS_FORMAT,'manifestSha256':identity,'status':'MANUAL_RECOVERY_REQUIRED','phase':'RECOVER','reasonCode':'RECOVERY_REQUIRED'}
   stubs={'BASE_DIR':base,'verify_ssd_rollback_locks':mock.Mock(),'assert_no_foreign_operation':mock.Mock(),
     'journal_exists':mock.Mock(return_value=False),'read_json_root':mock.Mock(return_value=manual),
     'read_upload_config_bytes':mock.Mock(side_effect=lambda path,*a,**kw:path.read_bytes()),
     'verify_deployment_parents':mock.Mock(),'verify_deployment_directory':mock.Mock(),'load_public_key':mock.Mock(),
     'verify_local_deployment':mock.Mock(return_value=(installed,payload)),
     'read_installed_lock':mock.Mock(return_value=(installed,payload)),
     'read_upload_lifecycle_contract':mock.Mock(return_value=upload),
     'verify_recovery_runtime':mock.Mock(return_value=('project','runtime')),
     'qualified_external_compose':mock.Mock(return_value=binding),
     'external_binding_has_append':mock.Mock(return_value=True),
     'external_authority_sha256':mock.Mock(return_value=AUTH),
     'append_ledger_directory':mock.Mock(return_value=status),
     'append_ledger_read':mock.Mock(side_effect=lambda p,n:RECEIPT if n=='active.json' else None),
     'inspect_qualified_append_writer':mock.Mock(return_value={'receipt':RECEIPT})}
   for name,value in stubs.items():stack.enter_context(mock.patch.object(w,name,value))
   publish=stack.enter_context(mock.patch.object(w,'publish_status'))
   self.assertTrue(w.replay_nfs_append_empty_terminal({},None,(),identity))
   publish.assert_called_once_with(identity,'STOP','ROLLBACK',None,'BACKUP_FAILED')
   publish.reset_mock()
   (capture/'unexpected').touch()
   with self.assertRaises(w.Refusal):w.replay_nfs_append_empty_terminal({},None,(),identity)
   publish.assert_not_called()
 def test_trailing_lost_reply_does_not_replace_proven_stop(self):
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   base=Path(td);identity='5'*64;entry={'candidate':identity,'previous':'6'*64,'upload_contract':{'mode':'on'}}
   status=base/'status';status.mkdir();intent=status/'checkpoint-intent.json';intent.write_text('{}')
   (status/('nfs-append-checkpoint-'+identity+'.json')).write_text('{}')
   (base/'checkpoints'/identity).mkdir(parents=True)
   for name,value in [('BASE_DIR',base),('read_checkpoint_intent',mock.Mock(return_value=(entry,b'fixture'))),('verify_ssd_rollback_locks',mock.Mock()),('journal_exists',mock.Mock(return_value=False)),('verify_deployment_parents',mock.Mock()),('verify_deployment_directory',mock.Mock())]:
    stack.enter_context(mock.patch.object(w,name,value))
   def crash(*args):
    intent.unlink()
    raise OSError('crash after archive')
   stack.enter_context(mock.patch.object(w,'nfs_append_empty_precapture_abort',side_effect=crash))
   replay=stack.enter_context(mock.patch.object(w,'replay_nfs_append_empty_terminal',return_value=True,create=True))
   old=stack.enter_context(mock.patch.object(w,'replay_nfs_append_precapture_terminal',return_value=False))
   publish=stack.enter_context(mock.patch.object(w,'publish_status'))
   self.assertTrue(w.recover_checkpoint({},None,(),resume=True));replay.assert_called_once_with({},None,(),identity);old.assert_not_called();publish.assert_not_called()

class PrecaptureAbortAdmissionTests(unittest.TestCase):
 def test_partial_capture_or_swapped_deployment_refuses_before_mutation(self):
  for mismatch in ('partial-capture','swapped-deployment','foreign-archive'):
   with self.subTest(mismatch=mismatch), tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
    root=Path(td);base=root/'status-root';status=base/'status';status.mkdir(parents=True)
    identity='5'*64;directory=base/'checkpoints'/identity;directory.mkdir(parents=True)
    (directory/'capture.json').write_text('{}')
    app=root/'app';app.mkdir();stage=root/'.homecloud-updater'/identity;stage.mkdir(parents=True)
    (stage/'repo').mkdir();(stage/'runtime.env').write_text('fixture')
    if mismatch=='partial-capture':(directory/'ssd-checkpoint.intent.json').write_text('{}')
    if mismatch=='swapped-deployment':(stage/'previous').mkdir()
    if mismatch=='foreign-archive':(status/('nfs-append-aborted-intent-'+identity+'.json')).write_text('{}')
    for name,value in [('BASE_DIR',base),('verify_ssd_rollback_locks',mock.Mock()),('verify_deployment_parents',mock.Mock()),('verify_deployment_directory',mock.Mock()),('journal_exists',mock.Mock(return_value=False))]:
     stack.enter_context(mock.patch.object(w,name,value))
    start=stack.enter_context(mock.patch.object(w,'start_registered_append_writer'))
    publish=stack.enter_context(mock.patch.object(w,'write_private_file'))
    with self.assertRaises(w.Refusal):w.nfs_append_precapture_abort({'compose_project_dir':str(app)},None,(),{'candidate':identity})
    start.assert_not_called();publish.assert_not_called()
    self.assertTrue((directory/'capture.json').exists())
class PrecaptureTerminalReplayTests(unittest.TestCase):
 def test_recover_wrapper_does_not_overwrite_archived_terminal_after_edge_failure(self):
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   base=Path(td);identity='5'*64;entry={'candidate':identity,'previous':'6'*64,'upload_contract':{'mode':'on'}}
   status=base/'status';status.mkdir();intent=status/'checkpoint-intent.json';intent.write_text('{}')
   (status/('nfs-append-checkpoint-'+identity+'.json')).write_text('{}')
   capture=base/'checkpoints'/identity;capture.mkdir(parents=True);(capture/'capture.json').write_text('{}')
   for name,value in [('BASE_DIR',base),('read_checkpoint_intent',mock.Mock(return_value=(entry,b'fixture'))),('verify_ssd_rollback_locks',mock.Mock()),('journal_exists',mock.Mock(return_value=False)),('verify_deployment_parents',mock.Mock()),('verify_deployment_directory',mock.Mock())]:
    stack.enter_context(mock.patch.object(w,name,value))
   def crash(*args):
    intent.unlink()
    raise OSError('crash after archive, before edge')
   stack.enter_context(mock.patch.object(w,'nfs_append_precapture_abort',side_effect=crash))
   replay=stack.enter_context(mock.patch.object(w,'replay_nfs_append_precapture_terminal',return_value=True))
   publish=stack.enter_context(mock.patch.object(w,'publish_status'))
   self.assertTrue(w.recover_checkpoint({},None,(),resume=True))
   replay.assert_called_once_with({},None,(),identity)
   publish.assert_not_called()
 def test_archived_terminal_gate_failure_preserves_stop_and_exact_replay(self):
  import json,hashlib
  with tempfile.TemporaryDirectory() as td, contextlib.ExitStack() as stack:
   base=Path(td);identity='5'*64;previous='6'*64
   status=base/'status';status.mkdir();capture=base/'checkpoints'/identity;capture.mkdir(parents=True)
   fresh={**RECEIPT,'generationId':'ae81c4a0-898f-481f-8b78-65a455db9b75','containerId':'4'*64,'cgroup':'/system.slice/docker-'+'4'*64+'.scope'}
   upload={'mode':'on'};intent={'candidate':identity,'previous':previous,'upload_contract':upload}
   intent_raw=w.canonical(intent).encode();cap=b'fixture capture'
   archived=status/('nfs-append-aborted-intent-'+identity+'.json');archived.write_bytes(intent_raw)
   (capture/'capture.json').write_bytes(cap)
   gen={'format':'homecloud-nfs-append-checkpoint-v1','candidate':identity,'generation':RECEIPT}
   (status/('nfs-append-checkpoint-'+identity+'.json')).write_text(w.canonical(gen)+'\n')
   receipt={'format':'homecloud-nfs-append-precapture-abort-v1','candidate':identity,'previous':previous,
     'captureSha256':hashlib.sha256(cap).hexdigest(),'intentSha256':hashlib.sha256(intent_raw).hexdigest(),
     'generation':RECEIPT,'phase':'writer-ready','replacement':fresh}
   (status/('nfs-append-precapture-abort-'+identity+'.json')).write_text(w.canonical(receipt)+'\n')
   installed={'manifest_sha256':previous};payload=b'previous signed fixture'
   services={'db':['1'*64,'sha256:'+'1'*64]}
   binding={'append_writer':{},'ssd':upload,'authority_sha256':AUTH}
   terminal={'format':w.STATUS_FORMAT,'manifestSha256':identity,'status':'STOP','phase':'ROLLBACK','reasonCode':'BACKUP_FAILED'}
   stubs={'BASE_DIR':base,'verify_ssd_rollback_locks':mock.Mock(),'assert_no_foreign_operation':mock.Mock(),
    'journal_exists':mock.Mock(return_value=False),'read_json_root':mock.Mock(return_value=terminal),
    'read_upload_config_bytes':mock.Mock(side_effect=lambda path,*a,**kw:path.read_bytes()),
    'verify_deployment_parents':mock.Mock(),'verify_deployment_directory':mock.Mock(),
    'load_public_key':mock.Mock(return_value=b'fixture'),'verify_local_deployment':mock.Mock(return_value=(installed,payload)),
    'read_installed_lock':mock.Mock(return_value=(installed,payload)),'read_upload_lifecycle_contract':mock.Mock(return_value=upload),
    'verify_recovery_runtime':mock.Mock(return_value=('project','8'*64)),
    'qualified_external_compose':mock.Mock(return_value=binding),
    'load_signed_module':mock.Mock(return_value={'parse_capture':lambda *a:{'service_identities':services}}),
    'append_ledger_directory':mock.Mock(return_value=status),
    'append_ledger_read':mock.Mock(side_effect=lambda d,name:fresh if name=='active.json' else dict(RECEIPT,phase='retired')),
    'inspect_qualified_append_writer':mock.Mock(return_value={'receipt':fresh}),
    'qualify_upload_runtime':mock.Mock(return_value={'containers':{'db':{'container_id':services['db'][0],'image_id':services['db'][1]}}}),
    'fsync_dir':mock.Mock(),'qualified_active_site_edge':mock.Mock(return_value={'edge':True})}
   for name,value in stubs.items():stack.enter_context(mock.patch.object(w,name,value))
   edge=stack.enter_context(mock.patch.object(w,'open_active_site_edge',side_effect=[w.Refusal('edge not ready'),True]))
   publish=stack.enter_context(mock.patch.object(w,'publish_status'))
   self.assertTrue(w.replay_nfs_append_precapture_terminal({},None,(),identity))
   self.assertTrue(w.replay_nfs_append_precapture_terminal({},None,(),identity))
   self.assertEqual(edge.call_count,2);publish.assert_not_called()
   archived.write_bytes(b'{}')
   with self.assertRaises(w.Refusal):w.replay_nfs_append_precapture_terminal({},None,(),identity)
   self.assertEqual(edge.call_count,2);publish.assert_not_called()

 def test_resume_missing_intent_requires_absent_path_and_no_bundle_before_archived_replay(self):
  identity='5'*64
  for present,journal in ((False,False),(True,False),(False,True)):
   with self.subTest(present=present,journal=journal),contextlib.ExitStack() as stack:
    for name,value in [('load_config',mock.Mock(return_value={})),('check_ssd_setup',mock.Mock()),('acquire_operation_locks',mock.Mock(return_value=(3,4))),('release_operation_locks',mock.Mock()),('verify_ssd_rollback_locks',mock.Mock()),('read_checkpoint_intent',mock.Mock(side_effect=FileNotFoundError())),('_nfs_profile_present',mock.Mock(return_value=present)),('journal_exists',mock.Mock(return_value=journal)),('read_json_root',mock.Mock(return_value={'manifestSha256':identity})),('replay_nfs_append_precapture_terminal',mock.Mock(return_value=True))]:
     stack.enter_context(mock.patch.object(w,name,value))
    stack.enter_context(mock.patch.object(w.os,'geteuid',return_value=0))
    stack.enter_context(mock.patch.object(w.sys,'platform','linux'))
    stack.enter_context(mock.patch.object(w,'__homecloud_ssd_launcher_protocol__',w.SSD_LAUNCHER_PROTOCOL,create=True))
    if present or journal:
     with self.assertRaises(w.Refusal):w.resume_ssd(None,channel='test')
     w.read_json_root.assert_not_called();w.replay_nfs_append_precapture_terminal.assert_not_called()
    else:
     self.assertTrue(w.resume_ssd(None,channel='test'))
     w.replay_nfs_append_precapture_terminal.assert_called_once_with({},None,(3,4),identity)
    w.release_operation_locks.assert_called_once_with((3,4))
if __name__=='__main__':unittest.main()
