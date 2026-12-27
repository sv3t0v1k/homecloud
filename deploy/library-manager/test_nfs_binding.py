"""Actual NFSv4.2 integration on a separately provisioned synthetic export.

Run only as the dedicated nonroot writer. The read-only mount must point to the
same disposable Linux root; no production paths are accepted.
"""
import hashlib
import os
import pathlib
import unittest
from authority import Authority, TRASH, identity_at, Rejected, root_fd
from nfs_binding import NfsBinding, snapshot, catalogue, source_identity
from test_authority import op

class NfsBindingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        base=os.environ.get("HC_MANAGEMENT_NFS_FIXTURE")
        if not base or not base.startswith("/srv/hc-management-qa-"):
            raise unittest.SkipTest("requires isolated real NFS fixture")
        cls.base=pathlib.Path(base)
        cls.root=cls.base/"data"; cls.read=cls.base/"read"; cls.journal=cls.base/"journal"
        cls.export=os.environ.get("HC_MANAGEMENT_NFS_EXPORT",os.environ.get("HC_MANAGEMENT_NFS_SELF","127.0.0.1")+":"+str(cls.root))
        cls.mount_root=os.environ.get("HC_MANAGEMENT_NFS_MOUNT_ROOT","/")
        fd=root_fd(cls.read)
        try:
            cls.root_handle=snapshot(fd)["handle"]
        finally: os.close(fd)
        cls.marker=hashlib.sha256((cls.root/".homecloud-nfs-source").read_bytes()).hexdigest()
        cls.client=os.environ.get("HC_MANAGEMENT_NFS_CLIENT","192.168.3.133")
        cls.profile=dict(version=2,kind="nfs4-readonly",key="management-qa",
            server=cls.export.split(":",1)[0],exportPath="/",filesystemRoot="/",
            minor=2,security="sys",rootHandleSha256=cls.root_handle,markerSha256=cls.marker)
        cls.source=source_identity(cls.profile)
    def test_copied_marker_cannot_bind_wrong_local_root(self):
        alternate=self.journal/"alternate"
        alternate.mkdir(mode=0o700)
        (alternate/TRASH).mkdir(mode=0o700)
        (alternate/".homecloud-nfs-source").write_bytes((self.root/".homecloud-nfs-source").read_bytes())
        other_journal=self.journal/"alternate-journal"; other_journal.mkdir(mode=0o700)
        alt=Authority(alternate,other_journal,identity_at(alternate),identity_at(alternate/TRASH))
        try:
            binding=NfsBinding(alt,self.source,self.read,self.export,self.profile,self.client)
            with self.assertRaises(Rejected): binding.verify_source()
        finally: alt.close()
    def test_real_nfs_catalogue_binding_and_operations(self):
        with_authority=Authority(self.root,self.journal,identity_at(self.root),identity_at(self.root/TRASH))
        try:
            b=NfsBinding(with_authority,self.source,self.read,self.export,self.profile,self.client)
            def binding(parts,kind):
                fd=root_fd(self.read)
                from authority import below
                target=below(fd,parts,os.O_PATH)
                try: idx=catalogue(self.source,snapshot(target)) if parts else self.source
                finally: os.close(target);os.close(fd)
                return b.resolve({"sourceIdentity":self.source,"nodes":[{"path":parts,"kind":kind,"catalogueIdentity":idx}]})["identities"][0]
            rootid=binding([],"folder")
            a=self.root/"source-proof2.bin"; a.write_bytes(b"fixture bytes")
            a.chmod(0o640)
            origin=binding(["source-proof2.bin"],"file")
            other=self.root/"collision-proof2.bin"; other.write_bytes(b"other"); other.chmod(0o640)
            req=op("move",source=["source-proof2.bin"],destination=["collision-proof2.bin"],expectedSource=origin,
                expectedSourceParent=rootid,expectedDestinationParent=rootid)
            self.assertEqual(with_authority.execute(req)["state"],"conflict")
            self.assertEqual((self.read/"collision-proof2.bin").read_bytes(),b"other")
            move=op("move",source=["source-proof2.bin"],destination=["new-proof2.bin"],expectedSource=origin,
                expectedSourceParent=rootid,expectedDestinationParent=rootid)
            self.assertEqual(with_authority.execute(move)["state"],"done")
            self.assertEqual(binding(["new-proof2.bin"],"file"),origin)
            self.assertEqual((self.read/"new-proof2.bin").read_bytes(),b"fixture bytes")
            trash=op("trash",source=["new-proof2.bin"],expectedSource=origin,expectedSourceParent=rootid)
            self.assertEqual(with_authority.execute(trash)["state"],"done")
            self.assertFalse((self.read/"new-proof2.bin").exists())
            restore=op("restore",trashId=trash["operationId"],destination=["restored-proof2.bin"],expectedSource=origin,expectedDestinationParent=rootid)
            self.assertEqual(with_authority.execute(restore)["state"],"done")
            self.assertEqual(binding(["restored-proof2.bin"],"file"),origin)
            self.assertEqual(hashlib.sha256((self.read/"restored-proof2.bin").read_bytes()).digest(),
                            hashlib.sha256(b"fixture bytes").digest())
            wrong_profile={**self.profile,"rootHandleSha256":"0"*64}
            with self.assertRaises(Rejected):
                NfsBinding(with_authority,self.source,self.read,self.export,wrong_profile,self.client)
            wrong=NfsBinding(with_authority,source_identity(wrong_profile),self.read,self.export,wrong_profile,self.client)
            with self.assertRaises(Rejected): wrong.verify_source()
            with self.assertRaises(Rejected): b.resolve({"sourceIdentity":self.source,"nodes":[
                {"path":["restored-proof2.bin"],"kind":"file","catalogueIdentity":"nfs-node-v1:"+("0"*64)}]})
        finally: with_authority.close()

if __name__=="__main__":unittest.main(verbosity=2)
