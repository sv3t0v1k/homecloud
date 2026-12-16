#!/usr/bin/env python3
"""Test the enrollment parser; no writes to real mountpoints."""
import json
import runpy
import unittest
from unittest.mock import patch
from pathlib import Path

planner = runpy.run_path(str(Path(__file__).with_name("external-libraries-plan.py")))

class ExternalLibraryPlan(unittest.TestCase):
    def test_exact_mount_and_writability(self):
        path = Path("/mnt/homecloud-external/archive")
        info = "21 2 8:16 / /mnt/homecloud-external/archive rw,nosuid - ext4 /dev/sdb rw\n"
        self.assertEqual(planner["approved_mount"](path, info), ("/", "/dev/sdb", "ext4", False))
        self.assertEqual(planner["approved_mount"](path, info.replace("rw,nosuid", "ro,nosuid")), ("/", "/dev/sdb", "ext4", True))
        with self.assertRaises(ValueError):
            planner["approved_mount"](path, info + "22 21 8:32 / /mnt/homecloud-external/archive/child rw - ext4 /dev/sdc rw\n")
        with self.assertRaises(ValueError):
            planner["approved_mount"](path, info.replace("ext4", "nfs"))
        self.assertEqual(planner["approved_mount"](path, info.replace("ext4", "xfs")), ("/", "/dev/sdb", "xfs", False))

    def test_preserves_full_timestamp(self):
        self.assertEqual(planner["birthday_ns"]("1970-01-01 10:00:01.123456789 +1000"), 1123456789)
        with self.assertRaises(ValueError):
            planner["birthday_ns"]("-")

    def test_guest_registry_is_opt_in_and_bound_to_a_different_volume(self):
        make_plan = planner["plan"]
        mounts = (
            "21 2 8:16 / /mnt/homecloud-external/archive rw - ext4 /dev/sdb rw\n"
            "22 2 8:32 / /mnt/homecloud-guest-registry rw - xfs /dev/sdc rw\n"
        )
        archive = "00000000-0000-0000-0000-000000000001"
        registry = "00000000-0000-0000-0000-000000000002"
        from types import SimpleNamespace
        def stat_path(path):
            is_registry = str(path).endswith("guest-registry")
            return SimpleNamespace(st_mode=0o40700, st_uid=1001,
                                   st_dev=32 if is_registry else 16, st_ino=5)
        def command(args):
            if args[0] == "stat":
                return "2026-01-01 10:00:01.123456789 +1000"
            return registry if args[-1].endswith("guest-registry") else archive
        with patch.object(Path, "lstat", stat_path), patch.object(Path, "stat", stat_path), \
                patch.object(Path, "resolve", lambda path, **_: path), \
                patch.dict(make_plan.__globals__, {"cli_text": command}):
            disabled = make_plan(["archive=" + archive], [], mounts)["services"]["backend"]
            self.assertNotIn("HOMECLOUD_EXTERNAL_LINK_REGISTRY", disabled["environment"])
            sources = json.loads(disabled["environment"]["HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"])
            self.assertEqual(sources[0]["filesystemUuid"], archive)
            enabled = make_plan(["archive=" + archive], [], mounts, registry)["services"]["backend"]
            self.assertIn("HOMECLOUD_EXTERNAL_LINK_REGISTRY", enabled["environment"])
            self.assertEqual(enabled["volumes"][-1]["target"], "/external-link-registry")
            self.assertFalse(enabled["volumes"][-1]["bind"]["create_host_path"])
            with self.assertRaises(ValueError):
                make_plan(["archive=" + archive], [], mounts, archive)


if __name__ == "__main__":
    unittest.main()
