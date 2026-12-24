"""Локальная приёмка собранного UI: два закрытия браузера. Только синтетика и loopback.
Сначала собрать frontend; запуск: python3 scripts/tests/owner-upload-reopen-browser.py
Нужен установленный Python Playwright и его chromium (либо HOMECLOUD_CHROMIUM_PATH).
Никаких обращений к существующему стенду, учётным записям или профилю браузера.
"""
import hashlib
import json
import math
import os
import tempfile
import threading
import time
from email import policy
from email.parser import BytesParser
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
CHUNK = 1024 * 1024
DATA = bytes(range(251)) * ((CHUNK * 4) // 251 + 1)


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Fixture:
    def __init__(self):
        self.sessions, self.parts, self.published, self.chunk_calls = {}, {}, {}, {}
        self.gated, self.release = threading.Event(), threading.Event()
        self.block_at = "chunk"
        self.finished_calls = 0


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    @property
    def f(self):
        return self.server.fixture

    @property
    def route(self):
        return urlsplit(self.path).path.removeprefix("/api/v1")

    def send_json(self, data, status=200):
        body = json.dumps({"data": data}, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def metadata(self, sid, detail=False):
        original = self.f.sessions[sid]
        parts = self.f.parts[sid]
        result = dict(original, uploadedSize=sum(map(len, parts.values())))
        if detail:
            result["chunks"] = [dict(chunkIndex=i, byteSize=len(p), sha256=sha(p)) for i, p in sorted(parts.items())]
        return result

    def do_GET(self):
        if not self.path.startswith("/api/v1/"):
            if not (DIST / urlsplit(self.path).path.lstrip("/")).is_file():
                self.path = "/index.html"
            return super().do_GET()
        if self.route == "/users/me":
            return self.send_json(dict(id=42, email="owner@example.test", name="Local", role="USER",
                                       isActive=True, isEmailVerified=True, avatar=None, storageUsed=0,
                                       storageQuota=100 * CHUNK, createdAt="2026-01-01", updatedAt="2026-01-01"))
        if self.route == "/uploads/limits":
            return self.send_json(dict(storageMode="ssd", wholeSha256Required=True, ownerAdmissionReplay=True,
                                       effectiveMaxFileBytes=99 * CHUNK, maxChunkBytes=CHUNK, maxChunks=1000))
        if self.route == "/uploads/sessions":
            return self.send_json([self.metadata(s) for s in self.f.sessions if s not in self.f.published])
        if self.route.startswith("/uploads/session/"):
            return self.send_json(self.metadata(self.route.split("/")[3], True))
        if self.route == "/files":
            return self.send_json(list(self.f.published.values()))
        if self.route in ("/files/folders", "/libraries", "/favorites"):
            return self.send_json([])
        return self.send_json(None, 404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.route in ("/auth/login", "/auth/refresh"):
            return self.send_json(dict(accessToken="fixture-only", refreshToken="fixture-only"))
        if self.route == "/uploads/session":
            body = json.loads(body)
            sid = str(len(self.f.sessions) + 1)
            assert body["expectedSha256"] == sha(DATA)
            self.f.sessions[sid] = dict(uploadId=sid, filename=body["filename"], totalSize=body["totalSize"],
                                         parentId=body.get("parentId"), chunkSize=body["chunkSize"],
                                         totalChunks=math.ceil(len(DATA) / CHUNK), expectedSha256=sha(DATA),
                                         status="pending", expiresAt="2099-01-01T00:00:00Z")
            self.f.parts[sid], self.f.chunk_calls[sid] = {}, []
            return self.send_json(self.metadata(sid), 201)
        if not self.route.startswith("/uploads/session/"):
            return self.send_json(None, 404)
        _, _, _, sid, action = self.route.split("/")
        if action == "chunk":
            mime = BytesParser(policy=policy.default).parsebytes(
                ("Content-Type: " + self.headers["Content-Type"] + "\r\n\r\n").encode() + body)
            fields = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True) for p in mime.iter_parts()}
            index, part = int(fields["chunkIndex"]), fields["chunk"]
            assert part == DATA[index * CHUNK:(index + 1) * CHUNK]
            self.f.chunk_calls[sid].append(index)
            if self.f.block_at == "chunk" and index == 1:
                self.f.gated.set()
                self.f.release.wait(15)
                return self.send_json(None, 503)
            self.f.parts[sid][index] = part
            self.f.sessions[sid]["status"] = "uploading"
            return self.send_json({})
        assert action == "complete"
        self.f.finished_calls += 1
        if self.f.block_at == "complete":
            self.f.gated.set()
            self.f.release.wait(15)
            return self.send_json(None, 503)
        assert b"".join(v for _, v in sorted(self.f.parts[sid].items())) == DATA
        assert sid not in self.f.published, "duplicate publication"
        self.f.sessions[sid]["status"] = "completed"
        self.f.published[sid] = dict(id=int(sid), name=self.f.sessions[sid]["filename"], size=len(DATA),
                                     mimeType="application/octet-stream", isDeleted=False, isStarred=False,
                                     parentId=None, updatedAt="2026-01-01T00:00:00Z")
        return self.send_json(self.f.published[sid])


def run():
    assert (DIST / "index.html").is_file(), "Сначала собрать frontend"
    f = Fixture()
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(DIST))) as http:
        http.daemon_threads = True
        http.fixture = f
        threading.Thread(target=http.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{http.server_port}"
        with sync_playwright() as pw:
            def login():
                args = {}
                if os.environ.get("HOMECLOUD_CHROMIUM_PATH"):
                    args["executable_path"] = os.environ["HOMECLOUD_CHROMIUM_PATH"]
                ctx = pw.chromium.launch_persistent_context(str(Path(tmp) / "isolated-profile"), headless=True, **args)
                ctx.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base + "/") else route.abort())
                page = ctx.new_page()
                page.goto(base + "/files")
                if page.locator("#email").count() or page.get_by_text("Войти", exact=True).first.is_visible():
                    page.locator("#email").fill("owner@example.test")
                    page.locator("#password").fill("only-for-this-fixture")
                    page.get_by_role("button", name="Войти").click()
                else:
                    page.locator("#email, input.upload-input").first.wait_for(state="attached")
                    if page.locator("#email").count():
                        page.locator("#email").fill("owner@example.test")
                        page.locator("#password").fill("only-for-this-fixture")
                        page.get_by_role("button", name="Войти").click()
                page.locator('input[aria-label="Выбрать файл для загрузки"]').wait_for(state="attached")
                return ctx, page

            for mode in ("chunk", "complete"):
                f.block_at = mode
                f.gated.clear()
                f.release.clear()
                source = Path(tmp) / f"{mode}.bin"
                source.write_bytes(DATA)
                ctx, page = login()
                page.get_by_label("Выбрать файл для загрузки").set_input_files(str(source))
                deadline = time.monotonic() + 15
                while not f.gated.is_set() and time.monotonic() < deadline:
                    page.wait_for_timeout(30)
                assert f.gated.is_set(), (mode, list(f.sessions), f.chunk_calls, page.locator("body").inner_text()[-800:])
                sid = str(len(f.sessions))
                accepted = set(f.parts[sid])
                assert len(accepted) == (1 if mode == "chunk" else math.ceil(len(DATA) / CHUNK))
                page.wait_for_function("() => JSON.parse(localStorage.getItem('homecloud.uploads.v1.owner.42') || '[]').some(i => i.committedBytes > 0)")
                ctx.close()
                f.block_at = ""
                f.release.set()
                prior = len(f.chunk_calls[sid])
                ctx, page = login()
                if mode == "chunk":
                    page.get_by_label("Выбрать файл для загрузки").set_input_files(str(source))
                else:
                    page.get_by_role("button", name="Завершить сохранение: complete.bin").click()
                page.locator('[data-upload-state="completed"]').first.wait_for(state="attached", timeout=15000)
                after = f.chunk_calls[sid][prior:]
                missing = sorted(set(range(math.ceil(len(DATA) / CHUNK))) - accepted)
                assert after == missing, (after, missing)
                assert len(f.sessions) == len(f.published) == (1 if mode == "chunk" else 2)
                print(f"{mode}: verified={len(DATA)} accepted_before_close={sorted(accepted)} sent_after_reopen={after} published_once=yes")
                ctx.close()
            http.shutdown()


if __name__ == "__main__":
    run()
