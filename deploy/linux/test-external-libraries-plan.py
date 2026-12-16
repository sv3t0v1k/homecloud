#!/usr/bin/env python3
"""Test the enrollment parser; no writes to real mountpoints."""
import runpy
import unittest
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

if __name__ == "__main__":
    unittest.main()
