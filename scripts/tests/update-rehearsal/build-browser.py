#!/usr/bin/env python3
"""Build a version-pinned public Linux x64 browser tar for the disposable guest."""
import argparse
import base64
import gzip
import hashlib
import io
import json
import os
import platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

NODE = "24.21.0"
PLAYWRIGHT = "1.62.1"
REVISION = "1234"
CHROME = "151.0.7922.34"
CHROME_GENERATION = "1784092744255039"
CHROME_MEMBER = f"browsers/chromium-{REVISION}/chrome-linux64/chrome"
ASSEMBLY_LIMIT = 800 * 1024**2
NODE_ROOT = f"node-v{NODE}-linux-x64"
PINS = {
    # Node.js project signed release-note digest and exact Linux x64 distribution.
    "node": (f"https://nodejs.org/dist/v{NODE}/{NODE_ROOT}.tar.xz",
             "sha256", "fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6", 40 * 1024**2),
    # Published npm integrity values; archive bytes are never executed at build time.
    "playwright": (f"https://registry.npmjs.org/playwright/-/playwright-{PLAYWRIGHT}.tgz", "sha512",
                   "0M+L3LAD8/nm554LOla9Ayx0j0tmFZ0FBcoQ7F1VuVHpM/XpiC8RcDzBQB8W5+hA8L22THxELzeF+2WcUzvcLg==",
                   3 * 1024**2),
    "playwright-core": (f"https://registry.npmjs.org/playwright-core/-/playwright-core-{PLAYWRIGHT}.tgz", "sha512",
                        "wPYSwEBJY9GHraISXqyqtx0na0LpO3XEX7jNDhntbex7tzUS7kLnZsOlFruFJB4Hi/rhDMjXGqHewDZ68nYZVw==",
                        15 * 1024**2),
    # Official Chrome for Testing immutable object generation pinned by full archive SHA-256.
    "chrome": (f"https://storage.googleapis.com/chrome-for-testing-public/{CHROME}/linux64/chrome-linux64.zip?generation={CHROME_GENERATION}",
               "sha256", "ae8736ac28bc69278551500f219fc749575648263c43ec5990749eff43b9fcf8", 205 * 1024**2),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def verify(path, algorithm, expected, limit):
    require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size <= limit,
            "downloaded archive size or type not permitted")
    with path.open("rb") as stream:
        result = hashlib.file_digest(stream, algorithm)
    actual = result.hexdigest() if algorithm == "sha256" else base64.b64encode(result.digest()).decode("ascii")
    require(actual == expected, "public tool integrity mismatch")


def fetch_pinned(name, target):
    url, method, checksum, cap = PINS[name]
    curl = shutil.which("curl")
    require(curl is not None, "curl required")
    subprocess.run(
        [curl, "--disable", "--fail", "--silent", "--show-error", "--proto", "=https",
         "--tlsv1.2", "--max-filesize", str(cap), "--max-time", "180", "--retry", "1",
         "--output", str(target), url],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin", "LANG": "C", "HOME": str(target.parent)}, check=True, timeout=365,
    )
    verify(target, method, checksum, cap)


def safe_path(raw, root):
    name = raw[:-1] if raw.endswith("/") else raw
    path = PurePosixPath(name)
    require(path.parts and path.parts[0] == root and path.as_posix() == name
            and not any(part in (".", "..") for part in path.parts)
            and not any(ord(c) < 32 or ord(c) == 127 for c in name)
            and "\\" not in name, "unsafe archive path")
    return path


class Archive:
    """Canonical output entries; no devices, links, passwords, ACLs or real UID/GID."""
    def __init__(self, tar):
        self.tar = tar
        self.files = set()
        self.dirs = set()
        self.bytes = 0

    def mkdir(self, path):
        if str(path) == "." or path in self.dirs:
            return
        require(path not in self.files, "file/directory conflict")
        self.mkdir(path.parent)
        item = tarfile.TarInfo(path.as_posix())
        item.type = tarfile.DIRTYPE
        item.mode = 0o755
        self.tar.addfile(item)
        self.dirs.add(path)

    def put(self, path, source, size, mode):
        require(path not in self.files and path not in self.dirs and len(self.files) < 4096,
                "duplicate file or too many tool entries")
        require(0 <= size <= ASSEMBLY_LIMIT - self.bytes, "tool expansion limit exceeded")
        self.mkdir(path.parent)
        item = tarfile.TarInfo(path.as_posix())
        item.mode = 0o755 if mode & 0o111 else 0o644
        item.size = size
        self.tar.addfile(item, source)
        self.files.add(path)
        self.bytes += size


def copy_node(archive, path):
    with tarfile.open(path, "r:xz") as source:
        rel = NODE_ROOT + "/bin/node"
        matches = [item for item in source if item.name == rel]
        require(len(matches) == 1 and matches[0].isfile() and 0 < matches[0].size <= 200 * 1024**2,
                "Node archive does not identify one Linux node binary")
        item = matches[0]
        with source.extractfile(item) as data:
            head = data.read(20)
            require(head.startswith(b"\x7fELF\x02\x01") and head[18:20] == b"\x3e\x00", "Node is not ELF Linux x64")
        with source.extractfile(item) as data:
            archive.put(PurePosixPath("node"), data, item.size, 0o755)


def small_json(stream, size):
    require(0 < size <= 64 * 1024, "tool metadata too large")
    return json.load(stream)


def copy_npm(archive, name, path):
    seen = set()
    metadata = {}
    with tarfile.open(path, "r:gz") as source:
        for item in source:
            rel = safe_path(item.name, "package")
            require(rel not in seen, "duplicate npm archive entry")
            seen.add(rel)
            if item.isdir():
                continue
            require(item.isfile() and len(rel.parts) > 1, "unsupported npm archive entry")
            if rel.as_posix() in ("package/package.json", "package/browsers.json"):
                with source.extractfile(item) as f:
                    metadata[rel.name] = small_json(f, item.size)
            with source.extractfile(item) as f:
                archive.put(PurePosixPath("node_modules", name, *rel.parts[1:]), f, item.size, item.mode)
    manifest = metadata.get("package.json", {})
    require((manifest.get("name"), manifest.get("version")) == (name, PLAYWRIGHT), "incorrect npm identity")
    if name == "playwright-core":
        rows = [r for r in metadata.get("browsers.json", {}).get("browsers", []) if r.get("name") == "chromium"]
        require(len(rows) == 1 and rows[0].get("revision") == REVISION and rows[0].get("browserVersion") == CHROME,
                "Chromium does not match the reviewed Playwright revision")
    else:
        require(manifest.get("dependencies") == {"playwright-core": PLAYWRIGHT},
                "Playwright acquired a new mandatory dependency")


def copy_chrome(archive, path):
    seen = set()
    with zipfile.ZipFile(path) as source:
        for item in source.infolist():
            rel = safe_path(item.filename, "chrome-linux64")
            require(rel not in seen, "duplicate Chromium archive entry")
            seen.add(rel)
            mode = (item.external_attr >> 16) & 0xFFFF
            if item.is_dir():
                require(stat.S_ISDIR(mode), "unsupported browser directory")
                continue
            require(stat.S_ISREG(mode) and len(rel.parts) > 1 and not item.flag_bits & 1,
                    "unsupported browser entry")
            with source.open(item) as f:
                archive.put(PurePosixPath("browsers", f"chromium-{REVISION}", rel), f, item.file_size, mode)
    require(PurePosixPath(CHROME_MEMBER) in archive.files, "missing Chromium executable")


def assemble(archives, output):
    # All real callers use fetch_pinned; verify again at the packaging boundary.
    for name in PINS:
        _, method, expected, limit = PINS[name]
        verify(archives[name], method, expected, limit)
    with output.open("xb") as file, gzip.GzipFile(filename="", mode="wb", fileobj=file, mtime=0, compresslevel=1) as gz:
        with tarfile.open(fileobj=gz, mode="w|", format=tarfile.PAX_FORMAT) as tar:
            archive = Archive(tar)
            copy_node(archive, archives["node"])
            for name in ("playwright", "playwright-core"):
                copy_npm(archive, name, archives[name])
            copy_chrome(archive, archives["chrome"])


def build(destination, download=fetch_pinned, pack=assemble):
    # Never overwrite caller files. An interrupted or bad download is not an output.
    dst = destination.absolute()
    parent = dst.parent.resolve(strict=True)
    require(parent.is_dir() and dst.parent == parent and not os.path.lexists(dst),
            "output must be new, in an existing canonical directory")
    with tempfile.TemporaryDirectory(prefix="hc-ui-browser-", dir=parent) as work:
        d = Path(work)
        archives = {name: d/name for name in PINS}
        for name, path in archives.items():
            download(name, path)
        payload = d/"browser.tar.gz"
        pack(archives, payload)
        payload.chmod(0o644)
        with payload.open("rb") as f:
            os.fsync(f.fileno())
            checksum = hashlib.file_digest(f, "sha256").hexdigest()
        os.link(payload, dst)
    return checksum


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    require(sys.platform == "linux" and platform.machine() == "x86_64" and os.geteuid() != 0,
            "requires an ordinary Linux x64 host user")
    checksum = build(args.output)
    print(json.dumps({"result": "BROWSER_TOOLS_ARCHIVED_NOT_RUN", "sha256": checksum,
                      "node": NODE, "playwright": PLAYWRIGHT, "chrome": CHROME}))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, subprocess.SubprocessError, tarfile.TarError, zipfile.BadZipFile) as exc:
        # Child failures and archive paths are not part of evidence.
        info = str(exc) if type(exc) is ValueError and not isinstance(exc, json.JSONDecodeError) else type(exc).__name__
        print("STOP browser tools: " + info, file=sys.stderr)
        sys.exit(1)
