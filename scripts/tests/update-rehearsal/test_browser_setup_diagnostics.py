#!/usr/bin/env python3
"""Offline regressions for bounded browser failure evidence and owner-only preflight."""
import contextlib, importlib.util, io, json, subprocess, unittest
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parent
def mod(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
guest=mod("diagnostic_guest","guest.py")
outer=mod("diagnostic_outer","signed-guest-host.py")
env={"GITHUB_ACTIONS":"true","CI_RUNNER_KIND":"github-hosted","RUNNER_OS":"Linux","RUNNER_ARCH":"X64",
     "GITHUB_REPOSITORY":"sv3t0v1k/homecloud","GITHUB_EVENT_NAME":"pull_request",
     "GITHUB_ACTOR":"sv3t0v1k","GITHUB_TRIGGERING_ACTOR":"sv3t0v1k","GITHUB_REF":"refs/pull/181/merge",
     "GITHUB_BASE_REF":"main","GITHUB_HEAD_REF":"work/hc-ui-browser-preflight",
     "CI_HEAD_REPO":"sv3t0v1k/homecloud","CI_EVENT_ACTION":"labeled",
     "CI_EVENT_LABEL":"hc-run-browser-preflight","HC_GUEST_INTENT":"guest-preflight"}

class Diagnostic(unittest.TestCase):
    def detail(self,phase,error):
        with self.assertRaises(guest.BrowserFailure) as fail:
            with guest.browser_phase(phase):
                raise error
        out=guest.browser_event(fail.exception)
        return out
    def test_typed_missing_file_no_exception_text(self):
        x=self.detail("NODE_PROBE",FileNotFoundError("local sensitive path"))
        self.assertEqual(x,{"stage":"BROWSER_SETUP","browserPhase":"NODE_PROBE","kind":"MISSING_FILE"})
        self.assertNotIn("sensitive",json.dumps(x))
    def test_typed_process_timeout(self):
        x=self.detail("APPARMOR_LOAD",subprocess.TimeoutExpired("secret command",30,stderr=b"secret stderr"))
        self.assertEqual(x["kind"],"TIMEOUT")
        self.assertNotIn("secret",json.dumps(x))
    def test_node_exit_child_reason(self):
        for rc,phase,kind in ((31,"CHROMIUM_LAUNCH","COMMAND_FAILED"),(32,"CHROMIUM_LAUNCH","SANDBOX_REFUSED"),(33,"CHROMIUM_LAUNCH","MISSING_RUNTIME"),(35,"HTTPS_RELAY","TLS_REJECTED"),(37,"HTTPS_BODY","RESPONSE_MISMATCH"),(65,"CHROMIUM_PROBE","COMMAND_FAILED")):
            with self.subTest(rc=rc):
                x=self.detail("CHROMIUM_PROBE",subprocess.CalledProcessError(rc,["private command"],stderr=b"secret"))
                self.assertEqual(x,{"stage":"BROWSER_SETUP","browserPhase":phase,"kind":kind})
    def test_outer_accepts_only_known_failure_pair(self):
        x={"phase":"STOP","stage":"BROWSER_SETUP","browserPhase":"CHROMIUM_LAUNCH","kind":"SANDBOX_REFUSED"}
        for row in (x,dict(x,browserPhase="\\n::error::token"),dict(x,kind="raw stderr"),dict(x,stage="INSTALL_A"),dict(x,kind="TLS_REJECTED"),dict(x,path="/private")):
            with self.subTest(row=row),self.assertRaises(ValueError) as err:outer.accepted(row,"guest-preflight",[],None)
            if row is x:self.assertIn("CHROMIUM_LAUNCH: SANDBOX_REFUSED",str(err.exception))
            else:self.assertEqual(str(err.exception),"malformed refusal")
    def test_owner_labeled_same_repo_preflight(self):
        outer.guard(env,"guest-preflight")
        self.assertEqual(outer.plan("a"*12,"guest-preflight")["mode"],"host-only")
        with self.assertRaises(ValueError):outer.guard(dict(env,HC_GUEST_INTENT="signed-A-to-B"),"signed-A-to-B")
        for k,bad in (("CI_HEAD_REPO","fork/homecloud"),("CI_EVENT_LABEL","different"),("CI_EVENT_ACTION","synchronize"),
                      ("GITHUB_ACTOR","other"),("GITHUB_TRIGGERING_ACTOR","other"),("GITHUB_REF","refs/heads/main"),
                      ("GITHUB_HEAD_REF","test"),("GITHUB_BASE_REF","test"),("CI_RUNNER_KIND","self-hosted")):
            with self.subTest(k=k),self.assertRaises(ValueError):outer.guard(dict(env,**{k:bad}),"guest-preflight")
    def test_main_manual_contract_is_unchanged(self):
        for mode in ("guest-preflight","signed-A-to-B"):
            outer.guard(dict(env,GITHUB_EVENT_NAME="workflow_dispatch",GITHUB_REF="refs/heads/main",
                             GITHUB_REF_PROTECTED="true",HC_GUEST_INTENT=mode),mode)
if __name__=="__main__":unittest.main(verbosity=2)
