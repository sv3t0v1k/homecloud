"""Loopback browser acceptance for the authenticated upload dock; no live server.
Build frontend first, optionally set HOMECLOUD_CHROMIUM_PATH.
UPLOAD_DOCK_BASELINE=1 captures old UI without post-fix assertions.
"""
import importlib.util
import json
import os
import tempfile
import threading
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright

spec=importlib.util.spec_from_file_location("upload_fixture",Path(__file__).with_name("owner-upload-reopen-browser.py"))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
data=fixture.DATA
chunk=fixture.CHUNK


class Handler(fixture.Handler):
    def do_GET(self):
        if self.route in ("/favorites", "/external-libraries"): return self.send_json([])
        if self.route == "/auth/sessions": return self.send_json(None,404)
        return super().do_GET()

    def do_POST(self):
        if self.route == "/uploads/session/full/complete":
            self.f.finished_calls+=1
            body=json.dumps({"message":"SSD finalization is busy","code":"SSD_FINALIZATION_BUSY"}).encode()
            self.send_response(503);self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(body)));self.send_header("Retry-After","30");self.end_headers();self.wfile.write(body)
            return
        return super().do_POST()


def run():
    f=fixture.Fixture()
    for sid,name,size,accepted in [("full","long-file-ready-for-storage.bin",len(data),len(data)),("part","partial.bin",len(data),chunk)]:
        f.sessions[sid]=dict(uploadId=sid,filename=name,totalSize=size,parentId=None,chunkSize=chunk,totalChunks=(size+chunk-1)//chunk,status="uploading",expiresAt="2099-01-01T00:00:00Z")
        f.parts[sid]={i:data[i*chunk:min((i+1)*chunk,accepted)] for i in range((accepted+chunk-1)//chunk)}
        f.chunk_calls[sid]=[]
    f.block_at=""
    baseline=os.environ.get("UPLOAD_DOCK_BASELINE")=="1"
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1",0),partial(Handler,directory=str(fixture.DIST))) as http:
        http.daemon_threads=True;http.fixture=f
        threading.Thread(target=http.serve_forever,daemon=True).start()
        url=f"http://127.0.0.1:{http.server_port}"
        with sync_playwright() as pw:
            kw={}
            if os.environ.get("HOMECLOUD_CHROMIUM_PATH"):kw["executable_path"]=os.environ["HOMECLOUD_CHROMIUM_PATH"]
            browser=pw.chromium.launch(headless=True,**kw)
            for label,width,height in [("desktop",1440,900),("mobile",390,844)]:
                ctx=browser.new_context(viewport={"width":width,"height":height})
                ctx.route("**/*",lambda route:route.continue_() if route.request.url.startswith(url+"/") else route.abort())
                page=ctx.new_page();page.goto(url+"/files")
                page.locator("#email").fill("owner@example.test");page.locator("#password").fill("fixture-only")
                page.get_by_role("button",name="Войти").click()
                row=page.get_by_role("listitem",name="Загрузка: long-file-ready-for-storage.bin")
                row.wait_for()
                panel=page.get_by_role("region",name="Загрузки")
                summary=panel.get_by_role("button",name="Пульт загрузок")
                screenshot=os.environ.get("UPLOAD_DOCK_SCREENSHOT_DIR",tmp)
                page.screenshot(path=str(Path(screenshot)/f"upload-dock-{'before' if baseline else 'after'}-{label}.png"))
                if not baseline:
                    assert "Готово: 0 из 2" in summary.inner_text()
                    assert "Передано" in summary.inner_text() and "62%" in summary.inner_text()
                    assert row.get_by_role("progressbar").evaluate("(el)=>el.value")==100
                row.get_by_role("button",name="Завершить сохранение: long-file-ready-for-storage.bin").click()
                row.locator('[role="status"]').get_by_text("Ожидает записи на HDD",exact=True).wait_for()
                if not baseline:
                    assert row.get_by_role("progressbar").evaluate("(el)=>el.value")==100
                    assert row.get_by_role("button",name="Пауза: long-file-ready-for-storage.bin").is_enabled()
                    assert "Ждут записи: 1" in summary.inner_text()
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                    summary.click()
                    assert summary.get_attribute("aria-expanded")=="false"
                    summary.click()
                    assert summary.get_attribute("aria-expanded")=="true"
                    assert f.chunk_calls=={"full":[],"part":[]}
                page.screenshot(path=str(Path(screenshot)/f"upload-dock-{'before' if baseline else 'after'}-{label}-hdd.png"))
                if not baseline:
                    row.get_by_role("button",name="Пауза: long-file-ready-for-storage.bin").click()
                    row.get_by_role("button",name="Завершить сохранение: long-file-ready-for-storage.bin").wait_for()
                    assert row.get_by_text("Все части переданы",exact=True).is_visible()
                    assert row.get_by_label("Исходный файл: long-file-ready-for-storage.bin").count()==0
                    assert f.chunk_calls=={"full":[],"part":[]}
                print(f"{label} width={width}: {summary.inner_text()}",flush=True)
                ctx.close()
            browser.close()
        http.shutdown()


if __name__=="__main__":run()
