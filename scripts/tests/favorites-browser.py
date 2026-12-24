"""Приёмка собранного UI на отдельном loopback HTTP-стенде с синтетическими объектами.
Нужны frontend/dist, Python Playwright, Chromium (HOMECLOUD_CHROMIUM_PATH при необходимости).
Не подключается к TEST/PROD.
"""
import json
import os
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"
LIB = "f31f166e-e992-4d3e-8c4c-e5a7a04b271a"
ROOT, NODE, TICKET, PIN = "1" * 64, "2" * 64, "a" * 32, "b" * 64
FOLDER = dict(id=10, shareFileId=100, name="Документы", parentId=None, isDeleted=False, updatedAt="2026-01-01T00:00:00Z")
FILE = dict(id=101,name="Личный.txt",size=7,mimeType="text/plain",parentId=None,isDeleted=False,isStarred=False,updatedAt="2026-01-01T00:00:00Z")
ITEMS = {
    "f-100": dict(key="f-100",source="owner",kind="folder",name=FOLDER["name"],fileId=100,folderId=10,parentId=None,size=None),
    "f-101": dict(key="f-101",source="owner",kind="file",name=FILE["name"],fileId=101,parentId=None,size="7",mimeType="text/plain",updatedAt=FILE["updatedAt"]),
    f"l-{LIB}-{NODE}": dict(key=f"l-{LIB}-{NODE}",source="external",kind="file",name="Библиотека.txt",libraryId=LIB,nodeId=NODE,parentNodeId=ROOT,size="7",pinVersion=PIN),
}


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_): pass

    @property
    def route(self): return urlsplit(self.path).path.removeprefix("/api/v1")

    def send_data(self, data, status=200):
        body=json.dumps({"data":data},ensure_ascii=False).encode()
        self.send_response(status);self.send_header("Content-Type","application/json")
        self.send_header("Content-Length",str(len(body)));self.end_headers();self.wfile.write(body)

    def do_GET(self):
        if not self.path.startswith("/api/v1/"):
            if not (DIST / urlsplit(self.path).path.lstrip("/")).is_file(): self.path="/index.html"
            return super().do_GET()
        route=self.route
        if route=="/users/me": return self.send_data(dict(id=42,email="owner@example.test",name="Fixture",role="USER",isActive=True,isEmailVerified=True,avatar=None,storageUsed=7,storageQuota=1024**3,createdAt="2026-01-01",updatedAt="2026-01-01"))
        if route=="/favorites": return self.send_data([ITEMS[k] for k in sorted(self.server.pins)])
        if route.startswith("/favorites/"):
            key=route.rsplit("/",1)[1]
            return self.send_data(ITEMS[key] if key in self.server.pins else None,200 if key in self.server.pins else 404)
        if route=="/files": return self.send_data([] if "parentId" in parse_qs(urlsplit(self.path).query) else [FILE])
        if route=="/files/folders": return self.send_data([] if "parentId" in parse_qs(urlsplit(self.path).query) else [FOLDER])
        if route=="/files/folders/10": return self.send_data(FOLDER)
        if route=="/uploads/sessions": return self.send_data([])
        if route=="/uploads/limits": return self.send_data(dict(effectiveMaxFileBytes=1024**3,maxChunkBytes=1024**2,maxChunks=1000))
        if route=="/external-libraries": return self.send_data([dict(id=LIB,name="Диск",available=True)])
        if route==f"/external-libraries/{LIB}/entries":
            query=parse_qs(urlsplit(self.path).query)
            if "parent" not in query: return self.send_data(dict(name="Диск",entries=[dict(id=ROOT,name="Диск",kind="folder",bytes=None)],nextOffset=None,canUpload=False,canPublish=False,openRoot=ROOT))
            return self.send_data(dict(name="Диск",entries=[dict(id=NODE,name="Библиотека.txt",kind="file",bytes="7")],nextOffset=None,canUpload=False,canPublish=False))
        if route=="/previews/101": return self.send_data(dict(type="text",content="fixture",mimeType="text/plain"))
        if route==f"/external-library-downloads/{TICKET}":
            self.send_response(200);self.send_header("Content-Type","application/octet-stream");self.send_header("Content-Length","7");self.end_headers();self.wfile.write(b"fixture");return
        return self.send_data(None,404)

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length",0)))
        if self.route in ("/auth/login","/auth/refresh"): return self.send_data(dict(accessToken="fixture-only",refreshToken="fixture-only"))
        if self.route.startswith("/external-library-downloads/") and self.route.endswith("/prepare"):
            if parse_qs(urlsplit(self.path).query).get("favoriteVersion") != [self.server.pin_version]: return self.send_data(None,404)
            return self.send_data(dict(downloadPath=f"/external-library-downloads/{TICKET}"))
        return self.send_data(None,404)

    def do_PUT(self):
        key=self.route.rsplit("/",1)[1]
        assert key in ITEMS
        self.server.pins.add(key);return self.send_data(dict(key=key))

    def do_DELETE(self):
        key=self.route.rsplit("/",1)[1]
        self.server.pins.discard(key);return self.send_data(dict(key=key))


def run():
    assert (DIST/"index.html").is_file()
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1",0),partial(Handler,directory=str(DIST))) as server:
        server.daemon_threads=True;server.pins=set();server.pin_version=PIN;threading.Thread(target=server.serve_forever,daemon=True).start()
        base=f"http://127.0.0.1:{server.server_port}"
        with sync_playwright() as pw:
            kwargs={}
            if os.environ.get("HOMECLOUD_CHROMIUM_PATH"): kwargs["executable_path"]=os.environ["HOMECLOUD_CHROMIUM_PATH"]
            browser=pw.chromium.launch(headless=True,**kwargs)
            def login(viewport):
                ctx=browser.new_context(viewport=viewport)
                ctx.route("**/*",lambda route:route.continue_() if route.request.url.startswith(base+"/") else route.abort())
                page=ctx.new_page();page.goto(base+"/files");page.locator("#email").fill("owner@example.test")
                page.locator("#password").fill("fixture-only");page.get_by_role("button",name="Войти").click()
                page.get_by_text("Личный.txt",exact=True).first.wait_for()
                return ctx,page
            def pin(page,name,right=False):
                if right: page.get_by_text(name,exact=True).first.click(button="right")
                else: page.get_by_role("button",name=f"Действия: {name}").click()
                page.get_by_role("menuitem",name="В избранное",exact=True).click()
                page.get_by_text("Добавлено в избранное.",exact=True).wait_for()
            desktop,page=login(dict(width=1440,height=900))
            pin(page,FILE["name"],True);pin(page,FOLDER["name"])
            page.get_by_role("link",name="Диск").click()
            page.get_by_text("Библиотека.txt",exact=True).first.wait_for()
            pin(page,"Библиотека.txt",True)
            page.get_by_role("link",name="Избранное").click()
            page.locator(".favorite-row").last.wait_for()
            assert page.locator(".favorite-row").count()==3
            # Verify actual preview surface, not a bespoke favorites-only preview.
            page.get_by_text("Личный.txt",exact=True).click(button="right")
            page.get_by_role("menuitem",name="Просмотр",exact=True).click()
            page.get_by_role("dialog").get_by_text("fixture",exact=True).wait_for()
            page.get_by_label("Закрыть просмотр",exact=True).click()
            page.get_by_text("Библиотека.txt",exact=True).click(button="right")
            page.get_by_role("menuitem",name="Просмотр",exact=True).click()
            page.get_by_role("dialog").get_by_text("fixture",exact=True).wait_for()
            # Replacement while the pinned preview is open: native handoff must
            # never retry without the pin. The real PG HTTP test checks the FD/ticket.
            server.pin_version="c"*64
            downloads=[]
            page.on("download",lambda download:downloads.append(download))
            page.get_by_role("button",name="Скачать оригинал").click()
            page.get_by_text("Не удалось начать скачивание.",exact=False).wait_for()
            assert not downloads
            server.pin_version=PIN
            page.get_by_label("Закрыть просмотр",exact=True).click()
            page.get_by_text("Документы",exact=True).click(button="right")
            page.get_by_role("menuitem",name="Открыть",exact=True).click()
            page.wait_for_url("**/files/folders/10")
            desktop.close()
            # Fresh independent mobile browser session still sees all server-side pins.
            mobile,page=login(dict(width=390,height=844))
            page.get_by_role("link",name="Избранное").click()
            page.locator(".favorite-row").last.wait_for()
            assert page.locator(".favorite-row").count()==3
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            if os.environ.get("HOMECLOUD_FAVORITES_SCREENSHOT"): page.screenshot(path=os.environ["HOMECLOUD_FAVORITES_SCREENSHOT"])
            page.get_by_role("button",name="Действия: Личный.txt").click()
            page.get_by_role("menuitem",name="Убрать из избранного",exact=True).click()
            page.wait_for_function("document.querySelectorAll('.favorite-row').length===2")
            assert "f-101" not in server.pins and len(server.pins)==2
            print("FAVORITES_BROWSER_PASS desktop context + mobile actions; own/external previews; stale-pinned download denied; folder navigation; fresh independent session; no horizontal overflow")
            mobile.close();browser.close()
        server.shutdown()


if __name__=="__main__": run()
