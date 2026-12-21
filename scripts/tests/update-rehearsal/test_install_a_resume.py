#!/usr/bin/env python3
"""Offline checks for qualified guest resources and already-signed A. Never touches a live VM."""
import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parent
def mod(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
guest=mod("install_a_guest","guest.py")
outer=mod("install_a_outer","signed-guest-host.py")
A="f153b5680e8be2b7f2ac13a3df7ed41c16e21f48"
DIGEST="44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1"
MODE="guest-install-a";GIB=1024**3

class Resources(unittest.TestCase):
    def test_exact_guest_qemu_memory(self):
        for mode,expected in (("guest-preflight","5120"),(MODE,"8192"),("signed-A-to-B","8192")):
            with self.subTest(mode=mode):
                args=outer.command(Path("/tmp/fixture"),"012345abcdef",mode)
                self.assertEqual(args[args.index("-m")+1],expected)
                self.assertEqual(args[args.index("-smp")+1],"2")
                self.assertIn("q35,accel=kvm",args)
    def test_guest_minima_match_signed_source(self):
        for total,avail in ((5*GIB,3*GIB),(8*GIB,GIB)):
            with self.subTest(total=total,avail=avail),self.assertRaises(guest.INSTALL.InstallFailure) as fail:
                guest.checked_guest_memory(f"MemTotal: {total//1024} kB\nMemAvailable: {avail//1024} kB\n")
            self.assertEqual(guest.INSTALL.event(fail.exception),
                             {"stage":"INSTALL_A","installPhase":"GUEST_MEMORY","kind":"MEMORY_INSUFFICIENT"})
        guest.checked_guest_memory(f"MemTotal: {7*GIB//1024} kB\nMemAvailable: {2*GIB//1024} kB\n")
        with self.assertRaises(ValueError):guest.checked_guest_memory("MemTotal: 7 ** GiB\n")
    def test_finite_cgroup_caps_real_host_available(self):
        with tempfile.TemporaryDirectory(prefix="hc-synthetic-cgroup-") as t:
            p=Path(t);leaf=p/"runner/job";leaf.mkdir(parents=True)
            mem=f"MemAvailable: {15*GIB//1024} kB\n"
            (p/"memory.max").write_text("max")
            (p/"runner/memory.max").write_text(str(9*GIB))
            (p/"runner/memory.current").write_text(str(GIB))
            (leaf/"memory.max").write_text(str(14*GIB))
            (leaf/"memory.current").write_text(str(GIB))
            self.assertEqual(outer.host_available_memory(mem,"0::/runner/job\n",p),8*GIB)
            self.assertEqual(outer.host_available_memory(mem,"0::/\n",p),15*GIB)
            with self.assertRaises(ValueError):outer.host_available_memory(mem,"0::/../foreign\n",p)
    def test_diagnostics_code_is_pinned_before_cloud_init(self):
        outer.private_regular(ROOT/"install-a-diagnostics.py",64*1024,outer.DIAGNOSTICS_PIN)
        outer.private_regular(ROOT/"guest.py",128*1024,outer.GUEST_PIN)

class AAlreadySigned(unittest.TestCase):
    def test_exact_existing_a_only(self):
        p={"mode":"install-a-only","source":A}
        e={"tag":"test-"+A,"manifestSha256":DIGEST}
        with patch.object(guest,"official_entry",return_value=e),patch.object(guest.MERGE,"test_tip",return_value=A),patch.object(guest.MERGE,"pull",return_value=None):
            self.assertEqual(guest.already_published_source(p),DIGEST)
            with self.assertRaises(ValueError):guest.already_published_source(dict(p,mode="signed-ui"))
        with patch.object(guest,"official_entry",return_value=e),patch.object(guest.MERGE,"test_tip",return_value=A),patch.object(guest.MERGE,"pull",return_value="d"*40),self.assertRaises(ValueError):
            guest.already_published_source(p)
        with patch.object(guest,"official_entry",return_value=dict(e,tag="test-"+guest.MERGE.PRE_TEST)),self.assertRaises(ValueError):
            guest.already_published_source(p)
    def test_no_fake_publication_window_or_b_in_diagnostic_mode(self):
        self.assertEqual(outer.phases(MODE),["HOST_READY","A_INSTALL_VERIFIED"])
        self.assertEqual(outer.ok_marker(MODE),"SIGNED_TEST_A_INSTALLED_NOT_AN_UPDATE")
        host={"phase":"HOST_READY"}
        result={"phase":"A_INSTALL_VERIFIED","source":A,"sourceId":DIGEST}
        self.assertEqual(outer.accepted(result,MODE,[host],None),DIGEST)
        for event in (dict(result,phase="A_WINDOW"),dict(result,phase="B_MERGED"),
                      dict(result,phase="UI_DONE"),dict(result,target="f"*40)):
            with self.subTest(event=event),self.assertRaises(ValueError):
                outer.accepted(event,MODE,[host],None)
        with patch.object(outer.merge,"test_tip",return_value=A):
            outer.live_binding(Path("/fixture"),A,result)
            with self.assertRaises(ValueError):outer.live_binding(Path("/fixture"),"e"*40,result)
    def test_fixed_typed_private_refusals(self):
        event={"phase":"STOP","stage":"INSTALL_A","installPhase":"GUEST_MEMORY","kind":"MEMORY_INSUFFICIENT"}
        with self.assertRaisesRegex(ValueError,"GUEST_MEMORY: MEMORY_INSUFFICIENT"):
            outer.accepted(event,MODE,[],None)
        for mode,row in ((MODE,dict(event,installPhase="TYPED_PASSWORD_EXAMPLE")), (MODE,dict(event,kind="raw line\\n")),
                         (MODE,dict(event,password="example")),(MODE,dict(event,installPhase="FETCH")),
                         ("guest-preflight",event)):
            with self.subTest(mode=mode,row=row),self.assertRaisesRegex(ValueError,"malformed refusal"):
                outer.accepted(row,mode,[],None)

if __name__=="__main__":unittest.main(verbosity=2)
