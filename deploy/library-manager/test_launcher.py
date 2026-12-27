"""Strict host-owned authority config; no browser supplied path/certificate."""
import unittest
from launcher import config_schema, instance
from authority import Rejected
from nfs_binding import source_identity

ROOT_ID="native-v1:1:2:3:4"
TRASH_ID="native-v1:1:2:5:6"

class LauncherTest(unittest.TestCase):
    def config(self):
        return dict(version=1,sourceIdentity="a"*64,rootIdentity=ROOT_ID,
                    trashIdentity=TRASH_ID,listen="192.168.20.25",port=7443,
                    clientCertificateSha256="b"*64,nfs=None)
    def test_strict_local_profile(self):
        self.assertEqual(config_schema(self.config())["sourceIdentity"],"a"*64)
    def test_v2_profile_and_no_legacy_append(self):
        c=self.config()
        reader=dict(version=2,kind="nfs4-readonly",key="test",server="192.168.20.25",
                    exportPath="/",filesystemRoot="/",minor=2,security="sys",
                    rootHandleSha256="c"*64,markerSha256="d"*64)
        c.update(sourceIdentity=source_identity(reader),nfs={
            "export":"192.168.20.25:/","readerProfile":reader,"clientAddress":"192.168.20.100"})
        self.assertEqual(config_schema(c)["nfs"]["export"],"192.168.20.25:/")
        c["sourceIdentity"]="nfs-append-v1:"+"a"*64
        with self.assertRaises(Rejected): config_schema(c)
    def test_no_arbitrary_paths(self):
        for key in ("root","journal","cert","command"):
            c=self.config(); c[key]="/etc"
            with self.assertRaises(Rejected): config_schema(c)
    def test_no_public_addresses_or_invalid_instance(self):
        for host in ("0.0.0.0","8.8.8.8","example.com","::1"):
            c=self.config();c["listen"]=host
            with self.assertRaises(Rejected):config_schema(c)
        for key in ("../root","foo/bar","Hello","", "a"*30):
            with self.assertRaises(Rejected):instance(key)
        self.assertEqual(instance("nas-qa"),"nas-qa")
    def test_local_cannot_get_nfs_projection_without_profile(self):
        c=self.config();c["sourceIdentity"]="nfs-v1:"+"a"*64
        with self.assertRaises(Rejected):config_schema(c)
if __name__=="__main__":unittest.main(verbosity=2)
