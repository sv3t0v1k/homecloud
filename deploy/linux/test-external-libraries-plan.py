#!/usr/bin/env python3
"""Test the enrollment parser; no writes to real mountpoints."""
import json
import os
import runpy
import unittest
from unittest.mock import patch
from pathlib import Path
from contextlib import contextmanager
from types import SimpleNamespace

planner = runpy.run_path(str(Path(__file__).with_name("preflight.py")))

class ExternalLibraryPlan(unittest.TestCase):
    def test_exact_mount_and_writability(self):
        path = Path("/mnt/homecloud-external/archive")
        info = "21 2 8:16 / /mnt/homecloud-external/archive rw,nosuid - ext4 /dev/sdb rw\n"
        self.assertEqual(planner["_ext_legacy_mount"](path, info), ("/", "/dev/sdb", "ext4", False))
        self.assertEqual(planner["_ext_legacy_mount"](path, info.replace("rw,nosuid", "ro,nosuid")), ("/", "/dev/sdb", "ext4", True))
        with self.assertRaises(ValueError):
            planner["_ext_legacy_mount"](path, info + "22 21 8:32 / /mnt/homecloud-external/archive/child rw - ext4 /dev/sdc rw\n")
        with self.assertRaises(ValueError):
            planner["_ext_legacy_mount"](path, info.replace("ext4", "nfs"))
        self.assertEqual(planner["_ext_legacy_mount"](path, info.replace("ext4", "xfs")), ("/", "/dev/sdb", "xfs", False))

    def test_preserves_full_timestamp(self):
        self.assertEqual(planner["_ext_birthday_ns"]("1970-01-01 10:00:01.123456789 +1000"), 1123456789)
        with self.assertRaises(ValueError):
            planner["_ext_birthday_ns"]("-")

    def test_guest_registry_is_opt_in_and_bound_to_a_different_volume(self):
        make_plan = planner["plan_external_libraries"]
        mounts = (
            "21 2 8:16 / /mnt/homecloud-external/archive rw - ext4 /dev/sdb rw\n"
            "22 2 8:32 / /mnt/homecloud-guest-registry rw - xfs /dev/sdc rw\n"
        )
        archive = "00000000-0000-0000-0000-000000000001"
        registry = "00000000-0000-0000-0000-000000000002"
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
                patch.dict(make_plan.__globals__, {"_ext_legacy_command": command}):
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


class ExternalLibrarySignedProfile(unittest.TestCase):
    profile = Path("/etc/homecloud/maintenance/external-libraries.json")
    archive = "00000000-0000-0000-0000-000000000001"
    registry = "00000000-0000-0000-0000-000000000002"
    stamp = "1767225601123456789"
    mountinfo = (
        "21 2 8:16 / /mnt/homecloud-external/archive rw - ext4 /dev/sdb rw\n"
        "22 2 8:32 / /mnt/homecloud-guest-registry rw - xfs /dev/sdc rw\n"
    )

    def identity(self, uuid, kind="ext4"):
        return dict(filesystemUuid=uuid, inode="2", birthtimeNs=self.stamp,
                    filesystemRoot="/", filesystemType=kind)

    def valid(self):
        return dict(version=1, sources=[dict(key="archive", **self.identity(self.archive))],
                    writers=["archive"], guestRegistry=self.identity(self.registry, "xfs"))

    def test_absence_keeps_stock_mode(self):
        qualify = planner["qualify_external_profile"]
        with patch.dict(qualify.__globals__, {"_ext_read_profile": lambda path: None}):
            self.assertIsNone(qualify(self.profile))

    @contextmanager
    def fixture(self, *, payload=None, mounts=None, uuids=None, devices=None, observe=None):
        qualify = planner["qualify_external_profile"]
        def default_observe(path, mount, *, registry=False):
            return mount[1], 2, int(self.stamp)
        with patch.dict(qualify.__globals__, {
                "_ext_read_profile": lambda path: json.dumps(self.valid() if payload is None else payload).encode(),
                "_ext_mountinfo": lambda: self.mountinfo if mounts is None else mounts,
                "_ext_uuid_devices": lambda: ({
                    self.archive: {os.makedev(8, 16)}, self.registry: {os.makedev(8, 32)}
                } if uuids is None else uuids),
                "_ext_observe": default_observe if observe is None else observe,
                "_ext_protected_devices": lambda paths: {os.makedev(8, 1)} if devices is None else devices.copy(),
        }):
            yield qualify

    def test_profile_only_derives_known_backend_bindings(self):
        with self.fixture() as qualify:
            backend = qualify(self.profile)["services"]["backend"]
            self.assertEqual(list(backend), ["environment", "volumes"])
            self.assertEqual(
                [(b["source"], b["target"], b["read_only"]) for b in backend["volumes"]],
                [("/mnt/homecloud-external/archive", "/external-libraries/archive", True),
                 ("/mnt/homecloud-external/archive", "/external-deposits/archive", False),
                 ("/mnt/homecloud-guest-registry", "/external-link-registry", False)],
            )
            self.assertTrue(all(b["bind"] == {"create_host_path": False} for b in backend["volumes"]))
            self.assertEqual(backend["environment"]["HOMECLOUD_EXTERNAL_LIBRARY_WRITERS"], "archive")
            source, = json.loads(backend["environment"]["HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"])
            self.assertEqual(source["filesystemUuid"], self.archive)
            self.assertEqual(source["inode"], "2")
            self.assertEqual(source["source"], "/dev/sdb")


    def test_stable_approval_accepts_renumbering_without_changing_persistent_fields(self):
        with self.fixture() as qualify:
            first = qualify(self.profile)["services"]["backend"]
        current_mounts = self.mountinfo.replace("8:16", "8:48").replace("/dev/sdb", "/dev/sdd")
        current_uuids = {self.archive: {os.makedev(8, 48)}, self.registry: {os.makedev(8, 32)}}
        with self.fixture(mounts=current_mounts, uuids=current_uuids) as qualify:
            second = qualify(self.profile)["services"]["backend"]
        self.assertEqual(first["volumes"], second["volumes"])
        env = "HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"
        first, = json.loads(first["environment"][env])
        second, = json.loads(second["environment"][env])
        self.assertEqual(first.pop("source"), "/dev/sdb")
        self.assertEqual(second.pop("source"), "/dev/sdd")
        self.assertNotEqual(first.pop("device"), second.pop("device"))
        self.assertEqual(first, second)

    def test_read_only_library_explicitly_without_writer_or_registry(self):
        payload = self.valid()
        payload.update(writers=[], guestRegistry=None)
        with self.fixture(payload=payload, mounts=self.mountinfo.replace("rw", "ro")) as qualify:
            backend = qualify(self.profile)["services"]["backend"]
            self.assertEqual(len(backend["volumes"]), 1)
            self.assertTrue(backend["volumes"][0]["read_only"])
            self.assertEqual(backend["environment"]["HOMECLOUD_EXTERNAL_LIBRARY_WRITERS"], "")
            self.assertNotIn("HOMECLOUD_EXTERNAL_LINK_REGISTRY", backend["environment"])

    def test_declines_unavailable_or_nonmatching_hardware(self):
        cases = [
            {"mounts": self.mountinfo.splitlines()[1]},
            {"mounts": self.mountinfo.replace("rw", "ro")},
            {"uuids": {self.archive: {os.makedev(8, 16), os.makedev(8, 48)}}},
            {"devices": {os.makedev(8, 32)}},
            {"observe": lambda path, mount, **_: (mount[1], 3, int(self.stamp))},
        ]
        for options in cases:
            with self.subTest(options=options), self.fixture(**options) as qualify:
                with self.assertRaises(ValueError):
                    qualify(self.profile)

    def test_requires_trusted_profile_metadata_and_strict_schema(self):
        qualify = planner["qualify_external_profile"]
        check = qualify.__globals__["_ext_profile_stat"]
        valid = dict(st_uid=0, st_gid=0, st_mode=0o100640, st_nlink=1, st_size=500,
                     st_dev=1, st_ino=2, st_mtime_ns=3, st_ctime_ns=4)
        self.assertEqual(check(SimpleNamespace(**valid)), (1, 2, 500, 3, 4))
        for override in (dict(st_uid=1001), dict(st_mode=0o100664), dict(st_nlink=2), dict(st_size=20000)):
            with self.subTest(override=override), self.assertRaises(ValueError):
                check(SimpleNamespace(**(valid | override)))
        for raw in (
                b'{"version":1,"version":1}',
                json.dumps(self.valid() | {"unexpected": True}).encode(),
                json.dumps(self.valid() | {"writers": ["other"]}).encode()):
            with self.subTest(raw=raw), patch.dict(qualify.__globals__, {
                    "_ext_read_profile": lambda path: raw,
            }), self.assertRaises(ValueError):
                qualify(self.profile)


if __name__ == "__main__":
    unittest.main()
