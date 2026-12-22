#!/usr/bin/env python3
"""Offline signed-guest transport contracts: these tests never create application receipts or connect to a server."""
import importlib.util, json, os, subprocess, tempfile, unittest, uuid
from pathlib import Path
from shutil import copyfile
from unittest.mock import patch
ROOT=Path(__file__).resolve().parent
def mod(k,f):
    s=importlib.util.spec_from_file_location(k,ROOT/f);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);return m
o=mod("o","signed-guest-host.py");b=mod("b","managed-signed-job.py");g=mod("g","guest.py")
MODE="signed-A-to-B";SID="44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1";TID="2"*64
ENV={"GITHUB_ACTIONS":"true","CI_RUNNER_KIND":"github-hosted","RUNNER_OS":"Linux","RUNNER_ARCH":"X64","GITHUB_REPOSITORY":"sv3t0v1k/homecloud","GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_ACTOR":"sv3t0v1k","GITHUB_TRIGGERING_ACTOR":"sv3t0v1k","GITHUB_REF":"refs/heads/main","GITHUB_REF_PROTECTED":"true","HC_GUEST_INTENT":MODE}
A='f153b5680e8be2b7f2ac13a3df7ed41c16e21f48';B='b2'*20
PH=[{"phase":"HOST_READY"},{"phase":"A_READY","source":A,"sourceId":SID},
    {"phase":"B_MERGED","source":A,"sourceId":SID,"target":B,"tree":o.merge.B_TREE},
    {"phase":"UI_DONE","source":A,"sourceId":SID,"target":B,"targetId":TID,"submissions":1,"result":"INSTALLED_UI","files":"STOCK_FILE_CONTINUITY_VERIFIED"}]
class Contracts(unittest.TestCase):
 def test_preflight_subprocess_diagnostic_is_closed(self):
  import subprocess
  failure=subprocess.CalledProcessError(128,['private command'],output=b'private stdout',stderr=b'private stderr')
  def fail():raise failure
  self.assertEqual(o.host_stage('NEXT_TEST_GIT',lambda:'normal'),'normal')
  with self.assertRaisesRegex(ValueError,r'^HOST_PREFLIGHT NEXT_TEST_GIT EXIT 128$') as error:
   o.host_stage('NEXT_TEST_GIT',fail)
  self.assertTrue(error.exception.__suppress_context__)
  self.assertNotIn('private',str(error.exception))
  with self.assertRaisesRegex(ValueError,'^invalid closed supervisor stage$'):
   o.host_stage('unapproved',fail)

 def test_dispatch(self):o.guard(ENV,MODE)
 def test_manual_guard(self):
  for k,v in (("HC_GUEST_INTENT","guest-preflight"),("GITHUB_REF","refs/heads/test"),("GITHUB_ACTOR","observer"),("GITHUB_TRIGGERING_ACTOR","observer"),("GITHUB_REF_PROTECTED","false"),("GITHUB_EVENT_NAME","pull_request"),("CI_RUNNER_KIND","self-hosted")):
   with self.subTest(k=k),self.assertRaises(ValueError):o.guard(dict(ENV,**{k:v}),MODE)
 def test_plan_and_derived_os_identity_agree(self):
  p=o.plan("123456abcdef",MODE,A);g.assert_vm(p,"kvm",p["host"],"hc-"+p["id"]);self.assertTrue(p["ssd"])
  for mode,source in ((MODE,None),(MODE,o.merge.A_HEAD),("guest-preflight",A)):
   with self.assertRaises(ValueError):o.plan("123456abcdef",mode,source)
  self.assertIsNone(o.plan("123456abcdef","guest-preflight")["source"])
 def test_shell_guard(self):
  with patch.dict(os.environ,{},clear=True),self.assertRaises(ValueError):o.run(MODE)
 def test_same_vm_qemu(self):
  x=" ".join(o.command(Path("/tmp/fixture"),"123456abcdef"));self.assertIn("accel=kvm",x);self.assertIn("/tmp/fixture/tools.iso,readonly=on",x);self.assertNotIn("hostfwd",x);self.assertNotIn("virtfs",x)
 def test_exact_gate_order(self):
  seen=[];i=None
  for e in PH:
   i=o.accepted(e,MODE,seen,i);seen.append(e)
  self.assertEqual(i,SID)
 def test_no_partial_success(self):
  for wrong,seen,i in ((PH[1],[],None),(PH[3],PH[:2],SID),
                       ({"phase":"A_WINDOW","source":A},PH[:1],None),
                       (dict(PH[1],source=o.merge.A_HEAD),PH[:1],None),
                       (dict(PH[1],sourceId=TID),PH[:1],None),
                       (dict(PH[2],sourceId=TID),PH[:2],SID),(dict(PH[2],target=o.merge.B_HEAD),PH[:2],SID),
                       (dict(PH[2],tree=o.merge.A_TREE),PH[:2],SID),(dict(PH[2],target=A),PH[:2],SID),
                       (dict(PH[3],target='b3'*20),PH[:3],SID),(dict(PH[3],submissions=True),PH[:3],SID),
                       (dict(PH[3],targetId=SID),PH[:3],SID),(dict(PH[3],result="INSTALLED"),PH[:3],SID),
                       (dict(PH[0],pwd="fake"),[],None)):
   with self.subTest(wrong=wrong),self.assertRaises(ValueError):o.accepted(wrong,MODE,seen,i)
 def test_noninstall_mode_cannot_accept_update(self):
  o.accepted(PH[0],"guest-preflight",[],None)
  with self.assertRaises(ValueError):o.accepted(PH[1],"guest-preflight",["HOST_READY"],None)
 def test_reject_duplicate_keys(self):
  with self.assertRaises(ValueError):o.ev('{"phase":"HOST_READY","phase":"HOST_READY"}')
 def test_guest_error_fields(self):
  for stage in o.STOPS:
   with self.assertRaisesRegex(ValueError,"stopped at"):o.accepted({"phase":"STOP","stage":stage},MODE,[],None)
  with self.assertRaisesRegex(ValueError,"malformed refusal"):o.accepted({"phase":"STOP","stage":"password=123"},MODE,[],None)
 def test_runtime_directory_is_scoped_by_run_and_attempt(self):
  with tempfile.TemporaryDirectory() as t:
   e={"RUNNER_TEMP":t,"GITHUB_RUN_ID":"12","GITHUB_RUN_ATTEMPT":"3"};p=b.location(e);self.assertEqual(p.parent,Path(t));self.assertIn("12-3",p.name)
   for k in ("GITHUB_RUN_ID","GITHUB_RUN_ATTEMPT"):
    with self.assertRaises(ValueError):b.location(dict(e,**{k:"../../folder"}))
   p.mkdir(mode=0o700);b.trusted(p);p.chmod(0o755)
   with self.assertRaises(ValueError):b.trusted(p)
 def test_supervisor_own_proc(self):self.assertTrue(b.alive(os.getpid(),b.proc_start(os.getpid())));self.assertFalse(b.alive(os.getpid(),"0"))
 def test_multistep_rows(self):
  lines=["Checking isolated host"]+["HC_REHEARSAL "+json.dumps(x) for x in PH];self.assertEqual(b.parse("\n".join(lines),MODE),PH)
  with self.assertRaises(ValueError):b.parse("\n".join([lines[2],lines[1]]),MODE)
 def test_wait_does_not_accept_already_failed_job(self):
  with tempfile.TemporaryDirectory() as t:
   d=Path(t);(d/"out").write_text("HC_REHEARSAL "+json.dumps(PH[0])+"\nSTOP: guest stopped at INSTALL_A\n");(d/"exit").write_text("1")
   with self.assertRaisesRegex(ValueError,"INSTALL_A"):b.wait(d,MODE,"HOST_READY")
 def test_publish_gate_must_still_be_current(self):
  with tempfile.TemporaryDirectory() as t:
   d=Path(t);(d/"exit").write_text("0");(d/"out").write_text("".join("HC_REHEARSAL "+json.dumps(e)+"\n" for e in PH)+"SIGNED_TEST_UI_VERIFIED\n")
   for gate in ("A_READY","B_MERGED"):
    with self.assertRaisesRegex(ValueError,"no longer current"):b.wait(d,MODE,gate)
 def test_cleanup_never_signals_a_reused_numeric_pid(self):
  with tempfile.TemporaryDirectory() as t:
   d=Path(t);(d/"identity").write_text(json.dumps({"pid":123,"start":"1","token":"x"}))
   with patch.object(b.os,"pidfd_open",return_value=53),patch.object(b,"child_matches",return_value=False),patch.object(b.signal,"pidfd_send_signal") as send,patch.object(b.os,"close") as close:
    b.cleanup(d);send.assert_not_called();close.assert_called_once_with(53)
 def test_final_gate_requires_final_proof_and_clean_exit(self):
  with tempfile.TemporaryDirectory() as t:
   d=Path(t);(d/"exit").write_text("0");(d/"out").write_text("SIGNED_TEST_UI_VERIFIED\n")
   with self.assertRaises(ValueError):b.wait(d,MODE,"EXIT_OK")
   (d/"out").write_text("".join("HC_REHEARSAL "+json.dumps(e)+"\n" for e in PH)+"SIGNED_TEST_UI_VERIFIED\n")
   b.wait(d,MODE,"EXIT_OK")
 def test_cloud_guest_or_maintainer_cannot_select_new_authorities(self):
  p=o.plan("123456abcdef",MODE,A)
  self.assertEqual(set(p),{"id","host","mode","source","target","disks","ssd"})
  for s in ["publish","release.yml","permissions: write","pull_request_target","workflow_call:","secrets."]:
   self.assertNotIn(s,(ROOT.parents[2]/".github/workflows/test-signed-ui-disposable.yml").read_text())
 def test_assets_and_hashes_match_reviewer(self):
  o.private_regular(ROOT/"guest.py",128*1024,o.GUEST_PIN)
  o.private_regular(ROOT/"merge-evidence.py",64*1024,o.MERGE_PIN)
  for name,(relative,checksum) in o.TOOL_PINS.items():o.private_regular(ROOT.parents[2]/relative,4*1024**2,checksum)
 def test_copied_host_tools_also_pass_the_actual_guest_verifier(self):
  self.assertEqual(set(o.TOOL_PINS),set(g.PIN))
  with tempfile.TemporaryDirectory() as t:
   media=Path(t)
   for name,(relative,_) in o.TOOL_PINS.items():copyfile(ROOT.parents[2]/relative,media/name)
   with patch.object(g,"TOOL",media):g.verify_tools()
 def test_valid_ui_update_receipt_without_file_continuity_is_not_final_success(self):
  without_files={k:v for k,v in PH[3].items() if k!="files"}
  with self.assertRaisesRegex(ValueError,"positive UI proof missing"):
   o.accepted(without_files,MODE,PH[:3],SID)
  with self.assertRaisesRegex(ValueError,"positive UI proof missing"):
   o.accepted(dict(PH[3],files="UNVERIFIED"),MODE,PH[:3],SID)
 def test_only_real_stage_failures_can_name_the_safe_file_diagnostic(self):
  for kind,count in (("FILE_CANARY_SOURCE_FAILED",0),("FILE_CANARY_TARGET_FAILED",1)):
   row={"phase":"STOP","stage":"SIGNED_DISCOVERY_OR_UI","fileCheck":kind,"submissions":count}
   with self.assertRaisesRegex(ValueError,kind+"; update submissions "+str(count)):
    o.accepted(row,MODE,PH[:3],SID)
   for bogus in (dict(row,submissions=bool(count)),dict(row,fileCheck="raw error"),dict(row,submissions=1-count)):
    with self.assertRaisesRegex(ValueError,"malformed refusal"):
     o.accepted(bogus,MODE,PH[:3],SID)
   with self.assertRaisesRegex(ValueError,"malformed refusal"):
    o.accepted(row,MODE,PH[:2],SID)
 def test_guest_maps_closed_file_result_without_exposing_process_output(self):
  problem={"result":"FAILED","mode":"install","channel":"test","error":"FILE_CANARY_TARGET_FAILED","submissions":1}
  with tempfile.TemporaryDirectory() as t:
   for body,expected in ((problem,g.FileCheckFailure),(dict(problem,submissions=True),subprocess.CalledProcessError),
                         (dict(problem,error="unexpected error"),subprocess.CalledProcessError)):
    error=subprocess.CalledProcessError(1,["isolated runner"],output=json.dumps(body).encode(),stderr=b"not reported")
    with patch.object(g,"BASE",Path(t)),patch.object(g,"browser_cmd",side_effect=error),self.assertRaises(expected) as ctx:
     g.run_browser({},"browser.cjs","fixture-dummy-password",30)
    if expected is g.FileCheckFailure:
     self.assertEqual((ctx.exception.kind,ctx.exception.submissions),("FILE_CANARY_TARGET_FAILED",1))
 def test_host_independently_admits_current_b(self):
  repo=Path("/fixture")
  with patch.object(o.merge,"admit",return_value=B) as admitted:
   o.live_binding(repo,A,PH[2])
   admitted.assert_called_once_with(repo,"B",source=A,exact=B)
  with patch.object(o.merge,"admit") as admitted,self.assertRaises(ValueError):
   o.live_binding(repo,'a2'*20,PH[2])
  admitted.assert_not_called()
  with patch.object(o.merge,"test_tip",return_value=B),self.assertRaises(ValueError):
   o.live_binding(repo,A,PH[1])
 def test_pair_refuses_old_feed_wrong_manifest_moved_test_or_early_b(self):
  exact={"tag":"test-"+A,"manifestSha256":SID}
  for entry,tip,b in ((dict(exact,tag="test-"+o.merge.PRE_TEST),A,None),
                       (dict(exact,manifestSha256=TID),A,None),(exact,B,None),(exact,A,B)):
   with self.subTest(entry=entry,tip=tip,b=b),patch.object(g,"official_entry",return_value=entry),patch.object(g.MERGE,"test_tip",return_value=tip),patch.object(g.MERGE,"pull",return_value=b),self.assertRaises(ValueError):
    g.already_published_source({"mode":"signed-ui","source":A})
 def test_existing_authentic_a_is_accepted_for_same_guest_ui_continuation(self):
  source="f153b5680e8be2b7f2ac13a3df7ed41c16e21f48"
  manifest="44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1"
  entry={"tag":"test-"+source,"manifestSha256":manifest}
  with patch.object(g,"official_entry",return_value=entry),patch.object(g.MERGE,"test_tip",return_value=source),patch.object(g.MERGE,"pull",return_value=None),patch.object(g,"emit") as emit:
   self.assertEqual(g.already_published_source({"mode":"signed-ui","source":source}),manifest)
   emit.assert_not_called()
 def test_no_a_publication_window_exists_after_authentic_a_is_published(self):
  self.assertEqual(o.phases(MODE),["HOST_READY","A_READY","B_MERGED","UI_DONE"])
 def test_unassigned_integrated_b_refuses_before_workflow_or_pr_access(self):
  branch,head=o.merge.PULLS["B"][1:]
  with patch.dict(o.merge.PULLS,{"B":(None,branch,head)}):
   with patch.object(o.merge,"build_opener") as open_url:
    with self.assertRaisesRegex(ValueError,"integrated B.*not pinned"):
     o.merge.pull("B")
    open_url.assert_not_called()
   with patch.dict(os.environ,ENV,clear=True),patch.object(o.host,"image") as provision,self.assertRaisesRegex(ValueError,"integrated B.*not pinned"):
    o.run(MODE)
   provision.assert_not_called()
 def test_worker_still_requires_signed_test_lane_fresh_manifest_and_target(self):
  lock={"format":"homecloud-test-bundle-v1","repository":"sv3t0v1k/homecloud",
        "channel":"test","commit":A,"tag":"test-"+A,"manifest_sha256":SID}
  offer={"version":"test-"+B,"gitSha":B,"manifestSha256":TID}
  c={"format":"homecloud-release-candidate-v1","channel":"test","installedManifestSha256":SID,
     "expiresAt":1100,"status":"available","available":offer}
  proof={"installed":lock,"candidate":c,"receipt":None}
  self.assertEqual(g.read_offer(proof,SID,1000,A,B),TID)
  self.assertIsNone(g.read_offer(proof,SID,1100,A,B))
  for altered in (dict(c,channel="release"),dict(c,installedManifestSha256=TID),
                  dict(c,available=dict(offer,gitSha=o.merge.B_HEAD)),dict(c,available=dict(offer,manifestSha256=SID))):
   with self.assertRaises(ValueError):g.read_offer(dict(proof,candidate=altered),SID,1000,A,B)
  with self.assertRaises(ValueError):g.read_offer(dict(proof,installed=dict(lock,channel="release")),SID,1000,A,B)
 def test_early_b_publication_does_not_yield_b_merge_gate(self):
  with patch.object(g.MERGE,"new_repo"),patch.object(g.MERGE,"admit",return_value=B),patch.object(g,"fetch_reviewed_refs"),patch.object(g.MERGE,"fetch_tree"),patch.object(g.MERGE,"merge_parents"),patch.object(g.MERGE,"git"),patch.object(g,"freeze_reference"),patch.object(g,"official_entry",return_value={"tag":"test-"+B,"manifestSha256":TID}),self.assertRaisesRegex(ValueError,"published early"):
   g.prepare_target(A,SID,lambda:{})
if __name__=="__main__":unittest.main(verbosity=2)
