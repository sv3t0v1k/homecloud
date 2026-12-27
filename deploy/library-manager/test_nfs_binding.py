"""Actual NFSv4.2 integration on a separately provisioned synthetic export.

Run only as the dedicated nonroot writer. The read-only mount must point to the
same disposable Linux root; no production paths are accepted.
"""
import hashlib
import os
import pathlib
import unittest
from authority import Authority, TRASH, identity_at, Rejected, root_fd
from nfs_binding import NfsBinding, snapshot, catalogue
from test_authority import op

class NfsBindingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        base=os.environ.get("HC_MANAGEMENT_NFS_FIXTURE")
        if not base or not base.startswith("/srv/hc-management-qa-"):
            raise unittest.SkipTest("requires isolated real NFS fixture")
        cls.base=pathlib.Path(base)
        cls.root=cls.base/"data"; cls.read=cls.base/"read"; cls.journal=cls.base/"journal"
        cls.source="nfs-v1:"+("a"*64)
        cls.export=os.environ.get("HC_MANAGEMENT_NFS_EXPORT",os.environ.get("HC_MANAGEMENT_NFS_SELF","127.0.0.1")+":"+str(cls.root))
        cls.mount_root=os.environ.get("HC_MANAGEMENT_NFS_MOUNT_ROOT","/")
        fd=root_fd(cls.read)
        try:
            cls.root_handle=snapshot(fd)["handle"]
        finally: os.close(fd)
        cls.marker=hashlib.sha256((cls.root/".homecloud-nfs-source").read_bytes()).hexdigest()
    def test_real_nfs_catalogue_binding_and_operations(self):
        with_authority=Authority(self.root,self.journal,identity_at(self.root),identity_at(self.root/TRASH))
        try:
            b=NfsBinding(with_authority,self.source,self.read,self.export,self.mount_root,self.root_handle,self.marker)
            def binding(parts,kind):
                fd=root_fd(self.read)
                from authority import below
                target=below(fd,parts,os.O_PATH)
                try: idx=catalogue(self.source,snapshot(target)) if parts else self.source
                finally: os.close(target);os.close(fd)
                return b.resolve({"sourceIdentity":self.source,"nodes":[{"path":parts,"kind":kind,"catalogueIdentity":idx}]})["identities"][0]
            rootid=binding([],"folder")
            a=self.root/"source.bin"; a.write_bytes(b"fixture bytes")
            a.chmod(0o640)
            origin=binding(["source.bin"],"file")
            other=self.root/"collision.bin"; other.write_bytes(b"other"); other.chmod(0o640)
            req=op("move",source=["source.bin"],destination=["collision.bin"],expectedSource=origin,
                expectedSourceParent=rootid,expectedDestinationParent=rootid)
            self.assertEqual(with_authority.execute(req)["state"],"conflict")
            self.assertEqual((self.read/"collision.bin").read_bytes(),b"other")
            move=op("move",source=["source.bin"],destination=["new.bin"],expectedSource=origin,
                expectedSourceParent=rootid,expectedDestinationParent=rootid)
            self.assertEqual(with_authority.execute(move)["state"],"done")
            self.assertEqual(binding(["new.bin"],"file"),origin)
            self.assertEqual((self.read/"new.bin").read_bytes(),b"fixture bytes")
            trash=op("trash",source=["new.bin"],expectedSource=origin,expectedSourceParent=rootid)
            self.assertEqual(with_authority.execute(trash)["state"],"done")
            self.assertFalse((self.read/"new.bin").exists())
            restore=op("restore",trashId=trash["operationId"],destination=["restored.bin"],expectedSource=origin,expectedDestinationParent=rootid)
            self.assertEqual(with_authority.execute(restore)["state"],"done")
            self.assertEqual(binding(["restored.bin"],"file"),origin)
            self.assertEqual(hashlib.sha256((self.read/"restored.bin").read_bytes()).digest(),
                            hashlib.sha256(b"fixture bytes").digest())
            wrong=NfsBinding(with_authority,self.source,self.read,self.export,self.mount_root,"0"*64,self.marker)
            with self.assertRaises(Rejected): wrong.verify_source()
            with self.assertRaises(Rejected): b.resolve({"sourceIdentity":self.source,"nodes":[
                {"path":["restored.bin"],"kind":"file","catalogueIdentity":"nfs-node-v1:"+("0"*64)}]})
        finally: with_authority.close()

if __name__=="__main__":unittest.main(verbosity=2)
