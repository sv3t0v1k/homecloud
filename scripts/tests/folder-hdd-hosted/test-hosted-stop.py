#!/usr/bin/env python3
"""Exercise the real host proof decoder for the new STOP protocol."""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
import runpy
import unittest

decode=runpy.run_path(str(Path(__file__).with_name("hosted-folder.py")))["checked_receipt"]
STOP=dict(phase="STOP",stage="fixture",step="api-ready",browser="unavailable",exit=1,oom=False,api="unavailable",relay="unavailable",bootstrap="unavailable",apiExit=None,proof=None,upstream=None,timing=None)

class TestStop(unittest.TestCase):
    def reason(self, proof):
        try:
            decode(json.dumps(proof))
        except ValueError as error:
            return str(error)
        self.fail("STOP became PASS")

    def test_exact_valid_enriched_stop_preserves_reason(self):
        self.assertEqual(self.reason(STOP),
                         "guest step=api-ready; browser=unavailable; exit=1; oom=False; api=unavailable; relay=unavailable; bootstrap=unavailable; apiExit=None; proof=None; upstream=None; timing=None")
        self.assertEqual(self.reason({**STOP, "step":"unknown","oom":None}),
                         "guest step=unknown; browser=unavailable; exit=1; oom=None; api=unavailable; relay=unavailable; bootstrap=unavailable; apiExit=None; proof=None; upstream=None; timing=None")
        self.assertEqual(self.reason({**STOP,"step":"browser","browser":"accepted-chunk-before-reload"}),
                         "guest step=browser; browser=accepted-chunk-before-reload; exit=1; oom=False; api=unavailable; relay=unavailable; bootstrap=unavailable; apiExit=None; proof=None; upstream=None; timing=None")

    def test_unknown_enum_or_extra_field_is_not_relayed(self):
        for mutation in ({"step":"private-value"},{"browser":"private-value"},{"exit":True},
                         {"exit":0},{"oom":"private-value"},{"stage":"private-value"},
                         {"api":"private-value"},{"relay":"private-value"},{"bootstrap":"private-value"},
                         {"apiExit":True},{"apiExit":256},{"proof":"private-value"},{"upstream":"private-value"},{"timing":"private-value"}):
            self.assertEqual(self.reason({**STOP,**mutation}),"invalid fixture diagnostic")
        self.assertNotIn("private-value",self.reason({**STOP,"dump":"private-value"}))

    def test_enriched_stop_relay_codes(self):
        message=self.reason({**STOP,"step":"api-relay-wait","api":"exited","relay":"address"})
        self.assertEqual(message,"guest step=api-relay-wait; browser=unavailable; exit=1; oom=False; api=exited; relay=address; bootstrap=unavailable; apiExit=None; proof=None; upstream=None; timing=None")
        self.assertEqual(self.reason({key:value for key,value in STOP.items() if key!="relay"}),"invalid stop")

    def test_api_bootstrap_and_exit_preserved(self):
        message=self.reason({**STOP,"step":"api-relay-wait","api":"exited","bootstrap":"migration-apply:42501","apiExit":42})
        self.assertIn("bootstrap=migration-apply:42501; apiExit=42",message)

    def test_original_outer_stop_still_valid(self):
        self.assertEqual(self.reason({"phase":"STOP","stage":"disks"}),"guest stopped at disks")
class TestGuestReceipt(unittest.TestCase):
    def test_exact_shell_invocation_creates_fresh_fd3_and_refuses_symlink(self):
        # Use the exact shell text shipped to runuser; execute under an
        # already ordinary local UID. Never invoke or fake privileged runuser.
        guest=Path(__file__).with_name("folder-guest.sh").read_text()
        launch=re.search(r"/bin/bash -c '([^']+)'",guest)[1]
        self.assertNotEqual(os.getuid(),0)
        with tempfile.TemporaryDirectory() as work:
            root=Path(work); staged=root/"staged.sh"; receipt=root/"fixture-stages.receipt"
            staged.write_text('printf "started\\n" >&3\n')
            def shell():
                return subprocess.run(["/bin/bash","-c",launch,"hc-folder-receipt",str(staged)],
                   env={"HOME":work,"PATH":"/usr/bin:/bin"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
            self.assertEqual(shell().returncode,0)
            self.assertEqual(receipt.read_bytes(),b"started\n")
            self.assertEqual(receipt.stat().st_mode & 0o777,0o600)
            receipt.unlink(); sentinel=root/"sentinel"; sentinel.write_text("unchanged")
            receipt.symlink_to(sentinel)
            self.assertNotEqual(shell().returncode,0)
            self.assertEqual(sentinel.read_text(),"unchanged")
            read=runpy.run_path(str(Path(__file__).with_name("fixture-diagnostic.py")))["regular"]
            self.assertEqual(read(receipt,64),b"")
            receipt.unlink(); os.mkfifo(receipt)
            self.assertEqual(read(receipt,64),b"")
            receipt.unlink(); receipt.write_bytes(b"x"*65)
            self.assertEqual(read(receipt,64),b"")

if __name__=="__main__":
    unittest.main()
