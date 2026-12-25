"""Contract tests for the NAS enrollment request and operator-owned allowlist."""
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

P = runpy.run_path(str(Path(__file__).with_name("preflight.py")))
POLICY = {"version": 1, "allowedServers": ["192.168.20.25", "10.77.0.1"]}
ID = "9ced6fe1-852e-4e51-95a0-db4a87c9b337"
HASH = "a" * 64


def raw(value):
    return json.dumps(value, ensure_ascii=False).encode("utf-8")


def probe(**changes):
    value = {
        "format": "homecloud-nas-enrollment-v1",
        "action": "probe",
        "requestId": ID,
        "mode": "read-only",
        "sourceKey": "nas-lab",
        "server": "192.168.20.25",
        "exportPath": "/exports/media",
        "markerSha256": HASH,
    }
    value.update(changes)
    return value


class EnrollmentContractTests(unittest.TestCase):
    def setUp(self):
        self.assertIn("parse_nas_enrollment_request", P, "NAS enrollment parser is not implemented")
        self.parse = P["parse_nas_enrollment_request"]
        self.policy = P["parse_nas_enrollment_policy"]
        self.qualify = P["authorize_nas_enrollment_probe"]

    def test_exact_read_only_probe_and_approved_server(self):
        request = self.parse(raw(probe()))
        self.assertEqual(request, probe())
        self.assertEqual(self.policy(raw(POLICY)), frozenset(POLICY["allowedServers"]))
        self.assertEqual(self.qualify(request, self.policy(raw(POLICY))), request)

    def test_unapproved_or_nonprivate_endpoints_are_refused(self):
        for server in ("192.168.20.26", "8.8.8.8", "127.0.0.1",
                       "169.254.169.254", "100.64.0.1", "localhost",
                       "192.168.020.25", "192.168.20.25:2049", "::1"):
            with self.subTest(server=server), self.assertRaises(ValueError):
                self.qualify(self.parse(raw(probe(server=server))), self.policy(raw(POLICY)))

    def test_validation_refuses_unsafe_or_ambiguous_request(self):
        for changes in ({"exportPath": "/a/../b"}, {"exportPath": "/x//y"},
                        {"exportPath": "relative"}, {"exportPath": "/x\ny"},
                        {"exportPath": "/x;mount"}, {"exportPath": "/x y"},
                        {"sourceKey": "../nas"}, {"sourceKey": "-bad"},
                        {"markerSha256": "0"*64}, {"markerSha256": "A"*64},
                        {"mode": "rw"}, {"rootPath": "/etc"}, {"mountOptions": "rw"},
                        {"requestId": ID.upper()}, {"requestId": "x"},
                        {"requestId": "00000000-0000-0000-0000-000000000000"},
                        {"uploadDirectory": "extra"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.parse(raw(probe(**changes)))
        duplicate = raw(probe()).replace(b'"action": "probe"', b'"action":"cancel","action":"probe"')
        with self.assertRaises(ValueError):
            self.parse(duplicate)
        with self.assertRaises(ValueError):
            self.parse(b" " * 8193)

    def test_append_probe_requires_independent_attestations_and_one_folder(self):
        good = probe(mode="append-only", uploadDirectory="Входящие",
                     serverDurability="operator-confirmed-sync",
                     exportIsolation="operator-confirmed-no-alias")
        self.assertEqual(self.parse(raw(good)), good)
        for changes in ({"uploadDirectory": "a/b"},
                        {"uploadDirectory": ".."}, {"uploadDirectory": ".homecloud-nfs-staging"},
                        {"serverDurability": True}, {"serverDurability": "unknown"},
                        {"exportIsolation": "unknown"}, {"exportIsolation": False}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.parse(raw({**good, **changes}))
        for key in ("uploadDirectory", "serverDurability", "exportIsolation"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.parse(raw({k: v for k, v in good.items() if k != key}))

    def test_activate_and_cancel_reference_only_exact_receipt(self):
        for action in ("activate", "cancel"):
            value = {"format": "homecloud-nas-enrollment-v1", "action": action,
                     "requestId": ID, "receiptSha256": HASH}
            self.assertEqual(self.parse(raw(value)), value)
            for extra in ({"server": "192.168.20.25"}, {"exportPath": "/"},
                          {"receiptSha256": "0"*64}, {"receiptSha256": "x"}):
                with self.subTest(action=action, extra=extra), self.assertRaises(ValueError):
                    self.parse(raw({**value, **extra}))

    def test_operator_policy_is_exact_and_fail_closed(self):
        for value in ({"version": True, "allowedServers": ["192.168.20.25"]},
                      {"version": 1, "allowedServers": []},
                      {"version": 1, "allowedServers": ["10.77.0.1", "10.77.0.1"]},
                      {"version": 1, "allowedServers": ["8.8.8.8"]},
                      {"version": 1, "allowedServers": ["192.168.20.0/24"]},
                      {"version": 1, "allowedServers": ["192.168.20.25"], "allowAll": True}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.policy(raw(value))


class EnrollmentProfileTests(unittest.TestCase):
    def setUp(self):
        self.assertIn("nas_enrollment_profile", P)
        self.plan = P["nas_enrollment_profile"]
        self.mounts = P["nas_enrollment_mount_plan"]

    def existing_ro(self):
        return {"version": 2, "kind": "nfs4-readonly", "key": "older",
                "server": "192.168.20.25", "exportPath": "/exports/archive",
                "filesystemRoot": "/", "minor": 2, "security": "sys",
                "rootHandleSha256": "b"*64, "markerSha256": "c"*64}

    def append(self):
        return probe(mode="append-only", uploadDirectory="Входящие",
                     serverDurability="operator-confirmed-sync",
                     exportIsolation="operator-confirmed-no-alias")

    def test_empty_mount_precheck_never_touches_network_underlay(self):
        root = "19 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n"
        P["nas_enrollment_empty_mounts"](probe(), root)
        P["nas_enrollment_empty_mounts"](self.append(), root)
        for path in ("/mnt/homecloud-external", "/mnt/homecloud-external/nas-lab/export"):
            with self.assertRaises(ValueError):
                P["nas_enrollment_empty_mounts"](probe(), root + f"42 19 0:54 / {path} ro - nfs4 192.168.20.25:/exports/media ro\n")

    def test_observed_mount_root_is_taken_from_exact_kernel_mount(self):
        root = "19 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n"
        where = "/mnt/homecloud-external/nas-lab/export"
        mount = (f"42 19 0:54 /volume/media {where} ro,nosuid,nodev,noexec - nfs4 "
                 "192.168.20.25:/exports/media ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=192.168.20.25\n")
        result = P["nas_enrollment_mount_identity"](probe(), root + mount)
        self.assertEqual(result, ("/volume/media", [{"mountId":"42","devMajor":"0","devMinor":"54"}]))
        for invalid in (root, root+mount+mount.replace("42 19", "43 19"),
                        root+mount.replace("ro,nosuid", "rw,nosuid"),
                        root+mount.replace("192.168.20.25:/exports/media", "192.168.20.25:/exports/other"),
                        root+mount.replace("/volume/media", "/volume/../media")):
            with self.assertRaises(ValueError):
                P["nas_enrollment_mount_identity"](probe(), invalid)

    def test_observation_reuses_bounded_marker_probe_and_refuses_remount(self):
        root = "19 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n"
        where = "/mnt/homecloud-external/nas-lab/export"
        mount = (f"42 19 0:54 /volume/media {where} ro,nosuid,nodev,noexec - nfs4 "
                 "192.168.20.25:/exports/media ro,vers=4.2,hard,proto=tcp,sec=sys,lookupcache=none,addr=192.168.20.25\n")
        observe = P["observe_nas_enrollment"]
        with patch.object(P["os"], "geteuid", return_value=0), patch.object(P["platform"], "system", return_value="Linux"):
            with patch.dict(observe.__globals__, {"_ext_mountinfo": lambda: root+mount}):
                with patch.dict(observe.__globals__, {"_ext_nfs_probe": lambda wrapper, source, lock, **options: "f"*64}):
                    profile, mounts = observe(probe(), local_raw=None, nfs_raw=None, append_raw=None)
                    self.assertEqual(P["_ext_parse_nfs_profile"](profile)["nas-lab"]["rootHandleSha256"], "f"*64)
                    self.assertEqual(mounts[0]["mountId"], "42")
            table = iter([root+mount, root+mount.replace("42 19", "43 19")])
            with patch.dict(observe.__globals__, {"_ext_mountinfo": lambda: next(table),
                            "_ext_nfs_probe": lambda wrapper, source, lock, **options: "f"*64}):
                with self.assertRaises(ValueError):
                    observe(probe(), local_raw=None, nfs_raw=None, append_raw=None)

    def test_unit_content_is_deterministic_bounded_and_only_exact_mounts(self):
        render = P["nas_enrollment_units"]
        ro = render(probe())
        self.assertEqual(len(ro), 1)
        self.assertEqual(ro[0]["name"], r"mnt-homecloud\x2dexternal-nas\x2dlab-export.mount")
        self.assertIn("What=192.168.20.25:/exports/media\n", ro[0]["content"])
        self.assertIn("TimeoutSec=15s\n", ro[0]["content"])
        self.assertIn("Before=docker.service\n", ro[0]["content"])
        self.assertIn("WantedBy=remote-fs.target\n", ro[0]["content"])
        pair = render(self.append())
        self.assertEqual(len(pair), 2)
        self.assertIn("Requires=" + pair[0]["name"] + "\n", pair[1]["content"])
        self.assertIn("After=" + pair[0]["name"] + "\n", pair[1]["content"])
        self.assertIn("What=/mnt/homecloud-external-rw/nas-lab/export\n", pair[1]["content"])
        with self.assertRaises(ValueError):
            render(probe(exportPath="/exports/media\nExecStart=/bin/sh"))

    def test_receipt_binds_signed_policy_profiles_and_physical_mounts(self):
        context = dict(manifest_sha256="1"*64, policy_sha256="2"*64,
                       authorities={"local": None, "nfs": "3"*64, "append": None,
                                    "overlay": "4"*64},
                       profile_sha256="5"*64,
                       mount_ids=[{"mountId":"17","devMajor":"0","devMinor":"44"}])
        receipt = P["nas_enrollment_receipt"](probe(), **context)
        self.assertRegex(receipt, r"^[a-f0-9]{64}$")
        for changed in ({"manifest_sha256":"6"*64}, {"policy_sha256":"7"*64},
                        {"profile_sha256":"8"*64},
                        {"authorities":{**context["authorities"], "nfs":"9"*64}},
                        {"mount_ids":[{"mountId":"18","devMajor":"0","devMinor":"44"}]}):
            self.assertNotEqual(receipt, P["nas_enrollment_receipt"](probe(), **{**context, **changed}))
        self.assertNotEqual(receipt, P["nas_enrollment_receipt"](probe(server="10.77.0.1"), **context))
        for changed in ({"mount_ids":[]}, {"mount_ids":[{"mountId":"17","devMajor":"0","devMinor":"44"}]*2},
                        {"policy_sha256":"0"*64}, {"authorities":{}}):
            with self.assertRaises(ValueError):
                P["nas_enrollment_receipt"](probe(), **{**context, **changed})

    def test_existing_read_approval_is_byte_semantically_unchanged(self):
        old = self.existing_ro()
        previous = raw({"version": 2, "sources": [old]})
        profile = self.plan(probe(), "/", {"rootHandleSha256": "f"*64},
                            local_raw=None, nfs_raw=previous, append_raw=None)
        parsed = P["_ext_parse_nfs_profile"](profile)
        self.assertEqual(parsed["older"], old)
        self.assertEqual(parsed["nas-lab"]["rootHandleSha256"], "f"*64)
        self.assertEqual(parsed["nas-lab"]["markerSha256"], HASH)
        mounts = self.mounts(probe())
        self.assertEqual(mounts, [{"where": "/mnt/homecloud-external/nas-lab/export",
                                  "what": "192.168.20.25:/exports/media",
                                  "type": "nfs", "options": "ro,hard,vers=4.2,proto=tcp,sec=sys,lookupcache=none,nosuid,nodev,noexec,_netdev,nofail"}])

    def test_append_plan_has_separate_ro_projection_and_exact_immutable_scope(self):
        request = self.append()
        handles = dict(zip(("rootHandleSha256","markerHandleSha256","stagingHandleSha256","uploadHandleSha256"),
                           ("a"*64,"b"*64,"c"*64,"d"*64)))
        profile = self.plan(request, "/", handles, local_raw=None, nfs_raw=None, append_raw=None)
        source = P["_ext_parse_append_profile"](profile)["nas-lab"]
        self.assertEqual(source["uploadDirectory"], "Входящие")
        self.assertEqual(source["server"], "192.168.20.25")
        self.assertEqual({k:source[k] for k in handles}, handles)
        mounts = self.mounts(request)
        self.assertEqual(mounts[0]["where"], "/mnt/homecloud-external-rw/nas-lab/export")
        self.assertTrue(mounts[0]["options"].startswith("rw,hard,vers=4.2,"))
        self.assertEqual(mounts[1]["where"], "/mnt/homecloud-external-append-read/nas-lab/export")
        self.assertEqual(mounts[1]["what"], mounts[0]["where"])
        self.assertEqual(mounts[1]["options"], "bind,ro,nosuid,nodev,noexec,_netdev,nofail")

    def test_existing_key_marker_overlapping_export_or_writable_are_never_replaced(self):
        old = self.existing_ro()
        previous = raw({"version": 2, "sources": [old]})
        for request in (probe(sourceKey="older"), probe(markerSha256=old["markerSha256"]),
                        probe(exportPath="/exports"), probe(exportPath="/exports/archive/child"),
                        self.append()):
            with self.subTest(request=request), self.assertRaises(ValueError):
                self.plan(request, "/", {"rootHandleSha256": "f"*64},
                          local_raw=None,nfs_raw=previous,append_raw=None)
        local = {"version":1,"sources":[{"key":"nas-lab","filesystemUuid":"12345678-1234-1234-1234-123456789abc",
                 "filesystemRoot":"/","filesystemType":"ext4","inode":"12","birthtimeNs":"123"}],
                 "writers":[],"guestRegistry":None}
        with self.assertRaises(ValueError):
            self.plan(probe(), "/", {"rootHandleSha256": "f"*64},
                      local_raw=raw(local),nfs_raw=None,append_raw=None)
        old_append = self.plan(self.append(), "/", {
            "rootHandleSha256":"a"*64,"markerHandleSha256":"b"*64,
            "stagingHandleSha256":"c"*64,"uploadHandleSha256":"d"*64},
            local_raw=None,nfs_raw=None,append_raw=None)
        with self.assertRaises(ValueError):
            self.plan(probe(server="10.77.0.1"), "/", {"rootHandleSha256":"f"*64},
                      local_raw=None,nfs_raw=None,append_raw=old_append)

    def test_unobserved_or_placeholder_handles_not_published(self):
        for handles in ({}, {"rootHandleSha256": "0"*64},
                        {"rootHandleSha256":"f"*64,"extra":"x"}):
            with self.subTest(handles=handles),self.assertRaises(ValueError):
                self.plan(probe(), "/", handles, local_raw=None,nfs_raw=None,append_raw=None)
        with self.assertRaises(ValueError):
            self.plan(probe(), "/a/..", {"rootHandleSha256":"f"*64},
                      local_raw=None,nfs_raw=None,append_raw=None)


if __name__ == "__main__":
    unittest.main()
