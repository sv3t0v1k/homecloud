#!/usr/bin/env python3
"""Offline lifecycle tests; no daemon, real plugin install, VM, or publish."""
import contextlib
import hashlib
import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT=Path(__file__).resolve().parent
def mod(name,file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file)
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
guest=mod("qualified_compose_guest","guest.py")
outer=mod("qualified_compose_outer","signed-guest-host.py")
SAMPLE=b"synthetic test binary, not a command"
SHA=hashlib.sha256(SAMPLE).hexdigest()


class CompilePin(unittest.TestCase):
    def test_exact_project_lock(self):
        lock=json.loads((ROOT.parents[2]/"scripts/ci/compose/source.lock.json").read_text())
        self.assertEqual((guest.COMPOSE_VERSION,guest.COMPOSE_SHA256,outer.COMPOSE_SHA256),
                         (lock["version"],lock["binary_sha256"],lock["binary_sha256"]))
        self.assertEqual(str(guest.COMPOSE_PLUGIN),"/usr/local/lib/docker/cli-plugins/docker-compose")

    def test_host_only_does_not_read_or_select_an_install_plugin(self):
        with patch.object(outer,"private_regular") as pin:
            outer.stage_install_compose({"mode":"host-only"},Path("/must-not-exist/browser.tar.gz"),Path("/must-not-exist"))
        pin.assert_not_called()
        with patch.object(guest,"has_exact_compose") as pin,patch.object(guest,"cmd") as run:
            guest.select_install_compose({"mode":"host-only"})
        pin.assert_not_called();run.assert_not_called()

    def test_host_only_and_signed_iso_material_separate(self):
        with tempfile.TemporaryDirectory(prefix="hc-no-isos-") as tmp:
            d=Path(tmp);media=d/"media";media.mkdir()
            browser=d/"browser.tar.gz"
            artifact=d/"hc-ui-qualified-compose"
            with patch.object(outer,"COMPOSE_SHA256",SHA):
                for mode in ("install-a-only","signed-ui"):
                    with self.assertRaises(FileNotFoundError):outer.stage_install_compose({"mode":mode},browser,media)
                artifact.write_bytes(SAMPLE)
                outer.stage_install_compose({"mode":"install-a-only"},browser,media)
                self.assertEqual((media/"docker-compose.bin").read_bytes(),SAMPLE)
                artifact.write_bytes(SAMPLE+b"modified")
                with self.assertRaises(ValueError):outer.stage_install_compose({"mode":"signed-ui"},browser,media)


class GuestPin(unittest.TestCase):
    def setup(self,path=None,version=None):
        d=Path(self.tmp.name);tool=d/"tool";tool.mkdir()
        (tool/"docker-compose.bin").write_bytes(SAMPLE)
        plugin=d/"cli-plugins/docker-compose";temporary=d/"docker-config"
        def install(c,*args):
            self.assertEqual((c,*args[:3]),("install","-D","-m","0755"))
            self.assertEqual(Path(args[-2]),tool/"docker-compose.bin")
            self.assertEqual(Path(args[-1]),plugin)
            plugin.parent.mkdir()
            shutil.copyfile(args[-2],args[-1])
        def docker(*a,env):
            self.assertEqual(a[:5],("docker","--config",str(temporary),"--host","unix:///var/run/docker.sock"))
            self.assertEqual(env["HOME"],"/root")
            if a[5]=="info":
                return json.dumps([{"Name":"compose","Path":str(path or plugin)}])
            self.assertEqual(a[5:],("compose","version","--short"))
            return version or "v"+guest.COMPOSE_VERSION
        with contextlib.ExitStack() as stack:
            for k,v in (("TOOL",tool),("COMPOSE_PLUGIN",plugin),("COMPOSE_SHA256",SHA),
                        ("cmd",install),("txt",docker)):
                stack.enter_context(patch.object(guest,k,v))
            stack.enter_context(patch.object(guest.tempfile,"TemporaryDirectory",
                                             return_value=contextlib.nullcontext(str(temporary))))
            guest.select_install_compose({"mode":"install-a-only"})
        return plugin

    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix="hc-no-docker-");self.addCleanup(self.tmp.cleanup)

    def test_stock_docker_cli_must_see_exact_installed_path_and_version(self):
        self.assertEqual(self.setup().read_bytes(),SAMPLE)

    def test_wrong_system_plugin_path_is_refused(self):
        with self.assertRaisesRegex(ValueError,"Docker did not select"):
            self.setup(path="/mock/distro/compose")

    def test_wrong_invoked_plugin_version_is_refused(self):
        with self.assertRaisesRegex(ValueError,"Docker did not select"):
            self.setup(version="2.40.3")

    def test_guest_tamper_no_install_is_attempted(self):
        d=Path(self.tmp.name);(d/"docker-compose.bin").write_bytes(b"bad")
        with patch.object(guest,"TOOL",d),patch.object(guest,"cmd") as run,self.assertRaises(ValueError):
            guest.select_install_compose({"mode":"signed-ui"})
        run.assert_not_called()


if __name__=="__main__":unittest.main(verbosity=2)
