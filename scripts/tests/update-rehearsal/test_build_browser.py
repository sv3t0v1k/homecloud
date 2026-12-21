#!/usr/bin/env python3
"""Offline security and packaging-contract checks for build-browser.py."""
import hashlib
import importlib.util
import io
import json
import os
import stat
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("build_browser", HERE / "build-browser.py")
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class Contract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.d = Path(self.temp.name).resolve()

    def test_pins_are_public_exact_and_bounded(self):
        urls = [x[0] for x in MOD.PINS.values()]
        self.assertEqual(MOD.CHROME_MEMBER, "browsers/chromium-1234/chrome-linux64/chrome")
        self.assertEqual(len(urls), 4)
        self.assertTrue(all(u.startswith("https://") and "latest" not in u for u in urls))
        self.assertIn("generation=1784092744255039", MOD.PINS["chrome"][0])

    def test_paths_reject_escapes(self):
        for name in ("/package/bin", "package/../bin", "package//bin", "package/bin\n",
                     "elsewhere/bin", "package\\bin", "package/./x", "package/.//bin"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                MOD.safe_path(name, "package")
        self.assertEqual(MOD.safe_path("package/lib/x", "package").as_posix(), "package/lib/x")

    def test_sha_and_size_fail_closed(self):
        data = self.d/"data"
        data.write_bytes(b"fixture")
        digest = hashlib.sha256(b"fixture").hexdigest()
        MOD.verify(data, "sha256", digest, 7)
        for expected, limit in (("0"*64, 7), (digest, 6)):
            with self.assertRaises(ValueError):
                MOD.verify(data, "sha256", expected, limit)
        nick=self.d/"linked"
        nick.symlink_to(data)
        with self.assertRaises(ValueError):
            MOD.verify(nick,"sha256",digest,7)

    def test_only_new_destination(self):
        dst = self.d/"browser.tar.gz"
        def download(name, path):
            path.write_text(name)
        def pack(archives, output):
            self.assertEqual(set(archives), set(MOD.PINS))
            output.write_bytes(b"tar")
        self.assertEqual(MOD.build(dst, download, pack), hashlib.sha256(b"tar").hexdigest())
        with self.assertRaises(ValueError):
            MOD.build(dst, download, pack)
        self.assertEqual(dst.read_bytes(), b"tar")
        self.assertEqual(list(self.d.iterdir()), [dst])

    def test_download_failure_leaves_no_artifact(self):
        dst = self.d/"browser.tar.gz"
        def download(name, path):
            path.write_bytes(b"bad")
            raise ValueError("refused")
        with self.assertRaises(ValueError):
            MOD.build(dst,download)
        self.assertEqual(list(self.d.iterdir()), [])

    def test_never_overwrite_late_creation(self):
        dst = self.d/"browser.tar.gz"
        def pack(archives, output):
            dst.write_bytes(b"retain")
            output.write_bytes(b"temporary")
        with self.assertRaises(FileExistsError):
            MOD.build(dst,lambda name,path:path.touch(),pack)
        self.assertEqual(dst.read_bytes(),b"retain")
        self.assertEqual(list(self.d.iterdir()), [dst])

    def test_normalizes_mode_and_rejects_duplicate(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf,mode="w") as tar:
            archive = MOD.Archive(tar)
            path = PurePosixPath("node_modules/name/private.bin")
            archive.put(path,io.BytesIO(b"x"),1,0o6777)
            with self.assertRaises(ValueError):
                archive.put(path,io.BytesIO(b"x"),1,0o755)
        buf.seek(0)
        with tarfile.open(fileobj=buf,mode="r") as tar:
            item = tar.getmember(path.as_posix())
            self.assertEqual((item.mode,item.uid,item.gid,item.mtime),(0o755,0,0,0))

    def test_chrome_destination(self):
        source = self.d/"chrome.zip"
        binary = zipfile.ZipInfo("chrome-linux64/chrome")
        binary.external_attr = (stat.S_IFREG | 0o4755) << 16
        with zipfile.ZipFile(source,"w") as z:
            z.writestr(binary, b"fixture")
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf,mode="w") as tar:
            MOD.copy_chrome(MOD.Archive(tar),source)
        buf.seek(0)
        with tarfile.open(fileobj=buf,mode="r") as tar:
            out=tar.getmember(MOD.CHROME_MEMBER)
            self.assertTrue(out.isfile())
            self.assertEqual(out.mode,0o755)

    def test_refuse_links_and_wrong_chromium_revision(self):
        source = self.d/"package.tgz"
        blob=json.dumps({"name":"playwright-core","version":MOD.PLAYWRIGHT}).encode()
        with tarfile.open(source,"w:gz") as tar:
            for filename,data in [("package/package.json",blob),("package/browsers.json",b'{"browsers":[{"name":"chromium","revision":"000","browserVersion":"0.0.0.0"}]}')]:
                info=tarfile.TarInfo(filename);info.size=len(data);tar.addfile(info,io.BytesIO(data))
        with tarfile.open(fileobj=io.BytesIO(),mode="w") as dest,self.assertRaises(ValueError):
            MOD.copy_npm(MOD.Archive(dest),"playwright-core",source)
        with tarfile.open(source,"w:gz") as tar:
            link=tarfile.TarInfo("package/x");link.type=tarfile.SYMTYPE;link.linkname="/etc/passwd";tar.addfile(link)
        with tarfile.open(fileobj=io.BytesIO(),mode="w") as dest,self.assertRaises(ValueError):
            MOD.copy_npm(MOD.Archive(dest),"playwright-core",source)


if __name__ == "__main__":
    unittest.main(verbosity=2)
