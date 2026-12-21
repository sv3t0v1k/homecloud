#!/usr/bin/env python3
"""Offline authorization, device-identity and evidence regressions. Never opens Docker/KVM/network."""
import importlib.util, json, os, unittest, uuid
from pathlib import Path
from unittest.mock import patch
ROOT=Path(__file__).resolve().parent
def mod(k,f):
    spec=importlib.util.spec_from_file_location(k,ROOT/f)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
h=mod("host","host-only.py");g=mod("guest","host-only-guest.py")
BASE={"GITHUB_ACTIONS":"true","CI_RUNNER_KIND":"github-hosted","RUNNER_OS":"Linux","RUNNER_ARCH":"X64","GITHUB_REPOSITORY":"sv3t0v1k/homecloud"}
PR=dict(BASE,GITHUB_EVENT_NAME="pull_request",GITHUB_ACTOR="sv3t0v1k",GITHUB_BASE_REF="main",GITHUB_HEAD_REF="test/hc-ui-rehearsal-host",CI_HEAD_REPO="sv3t0v1k/homecloud",CI_EVENT_ACTION="labeled",CI_EVENT_LABEL="hc-run-host-fixture",GITHUB_REF="refs/pull/177/merge")
READY={"phase":"KVM_HOST_ONLY_READY","tcp":"GHCR_HTTPS","disks":3,"testCommit":"b"*40,"docker":"29.1.1","compose":"2.36.1"}
class Host(unittest.TestCase):
    def test_owner_opt_in(self):
        h.guard(PR)
    def test_guards(self):
        for k,bad in {"GITHUB_REPOSITORY":"fork","CI_RUNNER_KIND":"self-hosted","RUNNER_ARCH":"ARM64","GITHUB_EVENT_NAME":"pull_request_target","GITHUB_REF":"refs/heads/main","CI_EVENT_ACTION":"opened","CI_EVENT_LABEL":"other","GITHUB_HEAD_REF":"test","GITHUB_BASE_REF":"release","CI_HEAD_REPO":"attacker/fork","GITHUB_ACTOR":"reader"}.items():
            with self.subTest(k=k),self.assertRaises(ValueError):h.guard(dict(PR,**{k:bad}))
    def test_dispatch_requires_protected_main(self):
        d=dict(BASE,GITHUB_EVENT_NAME="workflow_dispatch",GITHUB_REF="refs/heads/main",GITHUB_REF_PROTECTED="true");h.guard(d)
        for k in ("GITHUB_REF","GITHUB_REF_PROTECTED"):
            with self.subTest(k=k),self.assertRaises(ValueError):h.guard(dict(d,**{k:"false"}))
    def test_only_own_files_and_unforwarded_kvm(self):
        a=h.qemu(Path("/tmp/onefixture"),"012345abcdef");x=" ".join(a)
        for pat in ("q35,accel=kvm","user,id=out,ipv6=off","virtserialport","hc.status","/tmp/onefixture/os.qcow2","OVMF_CODE_4M.fd"):self.assertIn(pat,x)
        for pat in ("hostfwd","ssh","virtfs","vhost-user","virgl","/dev/sd","tcg"):self.assertNotIn(pat,x)
        for r,s in h.ROLES.items():
            self.assertIn(f"format=raw,file=/tmp/onefixture/{r}.raw",x)
            self.assertIn(f"rotation_rate={7200 if r=='storage' else 1},serial=HC012345abcdef{s}",x)
    def test_no_qemu_option_injection(self):
        with self.assertRaises(ValueError):h.qemu(Path("/tmp/test,extra=on"),"012345abcdef")
        with self.assertRaises(ValueError):h.qemu(Path("/tmp/test"),"?")
    def test_public_evidence(self):
        self.assertEqual(h.safe_event(json.dumps(READY)),READY)
    def test_reject_nonproof(self):
        for record in (dict(READY,tcp="network?"),dict(READY,log="unknown"),dict(READY,disks=4),dict(READY,testCommit=None),dict(READY,compose="1.0\n::warning"),{},[],{"phase":"UI_DONE"},{"phase":"STOP","stage":"DOCKER"},{"phase":"STOP","stage":"other"}):
            with self.subTest(record=record),self.assertRaises(ValueError):h.safe_event(json.dumps(record))
class Guest(unittest.TestCase):
    def setUp(self):
        self.n="012345abcdef";self.d={r:str(uuid.uuid4()) for r in g.ROLES};self.s={"id":self.n,"disks":self.d}
        self.h="hc-ui-update-"+self.n;self.serial="hc-"+self.n
    def test_identity(self):g.valid(self.s,self.h,self.serial,"kvm")
    def test_reject_outer(self):
        for args in ((self.s,self.h,self.serial,"docker"),(self.s,"prod",self.serial,"kvm"),(self.s,self.h,"wrong","kvm"),({"id":self.n,"disks":dict.fromkeys(self.d,self.d["db"])},self.h,self.serial,"kvm")):
            with self.assertRaises(ValueError):g.valid(*args)
    def test_disk_checks(self):
        for r in self.d:
            row={"type":"disk","fstype":"ext4","uuid":self.d[r],"serial":"HC"+self.n+g.ROLES[r],"rota":r=="storage","mountpoints":[None]}
            g.disk_check(self.s,r,row)
            for k,v in (("uuid",str(uuid.uuid4())),("type","part"),("serial","host"),("fstype","swap"),("mountpoints",["/"]),("rota",not row["rota"])):
                with self.subTest(role=r,k=k),self.assertRaises(ValueError):g.disk_check(self.s,r,dict(row,**{k:v}))
    def test_guest_no_update(self):
        body=(ROOT/"host-only-guest.py").read_text()
        for forbidden in ("install.sh","--latest-test","setupAccount","/api/v1/admin","RUNNER_TOKEN","http://"):self.assertNotIn(forbidden,body)
    def test_host_fail_closed_here(self):
        with patch.dict(os.environ,{},clear=True),self.assertRaises(ValueError):h.execute()
if __name__=="__main__":unittest.main(verbosity=2)
