"""Contract tests for the NAS enrollment request and operator-owned allowlist."""
import json
from pathlib import Path
import runpy
import unittest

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


if __name__ == "__main__":
    unittest.main()
