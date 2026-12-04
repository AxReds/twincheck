"""Native Chromium fixture matrix and restart/first-sign-in layout gate.

Run separately: PYTHONPATH=app/tests python -B -m browser_rc16.
Requires the host's Playwright and Chromium, never application dependencies.
All servers, accounts and libraries are synthetic and task-owned.
"""
import functools
import http.server
import json
import os
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path

import uvicorn
import playwright
from playwright.sync_api import sync_playwright

from helpers import APP_DIR, Instance, STRONG, write, jpeg_bytes, wait_job
from test_rc14 import library


class FixtureHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


@contextmanager
def fixture_server():
    handler = functools.partial(FixtureHandler, directory=str(APP_DIR))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=10)
        if thread.is_alive():
            raise AssertionError("Fixture server did not stop")


@contextmanager
def application_server(inst, port=0):
    sock = socket.socket()
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", port))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(inst.app, lifespan="off", log_level="error"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]})
    thread.start()
    try:
        for attempt in range(100):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as response:
                    assert json.load(response) == {"status": "ok"}
                break
            except urllib.error.URLError:
                if not thread.is_alive() or attempt == 99:
                    raise
                time.sleep(0.1)
        yield f"http://127.0.0.1:{port}", port
    finally:
        server.should_exit = True
        thread.join(timeout=15)
        sock.close()
        if thread.is_alive():
            raise AssertionError("Application server did not stop")


def sign_in(page, base, username, password):
    page.goto(base + "/")
    page.locator('input[autocomplete="username"]').fill(username)
    page.locator('input[autocomplete="current-password"]').fill(password)
    page.locator('button[type="submit"]').click()
    page.locator(".dashboard-kpi").first.wait_for()


def assert_first_layout(page):
    layout = page.evaluate("""() => ({
      first: window.firstShellLayout,
      current: ['.topbar','.mainnav','main'].map(selector => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return [r.top,r.left,r.width];
      })
    })""")
    assert layout["first"]["position"] == "absolute", layout
    assert layout["first"]["layout"] == layout["current"], layout
    before = page.locator("main").bounding_box()
    assert page.locator(".menu-panel").is_hidden()
    page.locator(".user-btn").click()
    assert page.locator("main").bounding_box() == before, "Opening user menu moved content"
    page.keyboard.press("Escape")
    assert page.locator(".menu-panel").is_hidden()


def restart_gate(browser, inst, password):
    try:
        scenarios = 0
        for theme in ("light", "dark"):
            with inst.core.vault.transaction() as data:
                for account in data["users"].values():
                    account["theme"] = theme
            for width in (1600, 1280, 900, 375):
                context = browser.new_context(viewport={"width": width, "height": 1000})
                page = context.new_page()
                page.add_init_script("""new MutationObserver(() => {
                  if (window.firstShellLayout || !document.querySelector('.topbar') ||
                      !document.querySelector('.mainnav') || !document.querySelector('main')) return;
                  window.firstShellLayout = {
                    position: getComputedStyle(document.querySelector('.menu-panel')).position,
                    layout: ['.topbar','.mainnav','main'].map(selector => {
                      const r = document.querySelector(selector).getBoundingClientRect();
                      return [r.top,r.left,r.width];
                    })
                  };
                }).observe(document, {childList:true,subtree:true});""")
                with application_server(inst) as (base, port):
                    sign_in(page, base, "admin", STRONG)
                    cached = {path: context.request.get(base + path) for path in
                              ("/", "/static/css/app.css", "/static/js/app.js")}
                inst.stop()
                inst.start()
                with application_server(inst, port) as (base, _):
                    sign_in(page, base, "admin", STRONG)
                    assert_first_layout(page)
                    for path, old in cached.items():
                        response = context.request.get(base + path, headers={"If-None-Match": old.headers["etag"]})
                        assert response.status == 304, (path, response.status)
                        assert response.headers["cache-control"] == "no-cache"
                        assert response.headers["etag"] == old.headers["etag"]
                    page.goto(base + "/#/duplicates?scope=user")
                    preview = page.get_by_role("button", name="Preview Move to Duplicates Folder", exact=True)
                    preview.wait_for(state="visible")
                    page.locator("main .inline-note").first.wait_for(state="visible")
                    assert page.locator("main .empty-state").count() == 0, "No-source guidance is duplicated"
                    assert preview.is_visible() and preview.is_disabled()
                    assert preview.get_attribute("aria-description")
                    csv = page.locator("main a[download]")
                    assert csv.is_visible() and csv.get_attribute("aria-disabled") == "true"
                    page.goto(base + "/#/metadata?scope=all")
                    page.locator(".review-queue").wait_for()
                    data = context.request.get(base + "/api/dashboard").json()
                    metadata = context.request.get(base + "/api/metadata/results?scope=all").json()
                    assert data["metadata"] == metadata["population"]
                    page.goto(base + "/#/admin/database")
                    page.get_by_role("tab", name="Switch Database", exact=True).click()
                    page.locator(".database-switch").get_by_role("button", name="Browse…", exact=True).click()
                    page.locator(".picker-dialog").wait_for()
                    page.keyboard.press("Escape")
                    page.locator(".picker-dialog").wait_for(state="detached")
                    assert page.locator(".picker-dialog").count() == 0
                    page.locator(".user-btn").click()
                    page.locator(".menu-panel > button").click()
                    page.locator(".auth-card").wait_for()
                    assert page.locator(".theme-select").count() == 0
                    sign_in(page, base, "pippo", password)
                    assert_first_layout(page)
                    assert page.locator("main").evaluate("(node) => node.scrollWidth <= node.clientWidth")
                context.close()
                scenarios += 2
        return scenarios
    finally:
        inst.stop()


def main():
    inst = Instance().start()
    try:
        inst.setup()
        _, user, _ = library(inst, inst.admin(), "pippo", 3216)
        run_browser(inst, user.password)
    finally:
        inst.cleanup()


def run_browser(inst, password):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", headless=True)
        try:
            total = 0
            with fixture_server() as base:
                for theme in ("light", "dark"):
                    for width in (1600, 1280, 900, 375):
                        page = browser.new_page(viewport={"width": width, "height": 1000})
                        errors = []
                        page.on("pageerror", lambda error: errors.append(str(error)))
                        page.goto(base + f"/tests/frontend.html?theme={theme}")
                        page.wait_for_function("window.testsDone === true", timeout=180000)
                        results = page.evaluate("window.testResults")
                        failed = [result for result in results if not result["passed"]]
                        print(json.dumps({"theme": theme, "width": width, "scenarios": len(results), "failed": failed, "errors": errors}), flush=True)
                        assert not failed and not errors, (theme, width, failed, errors)
                        total += len(results)
                        page.close()
            print(json.dumps({"dom_scenarios": total, "restart_account_scenarios": restart_gate(browser, inst, password)}), flush=True)
        finally:
            browser.close()


def legacy_gate():
    inst = Instance().start()
    try:
        inst.setup()
        admin = inst.admin()
        library(inst, admin, "pippo", 4316)
        assert inst.client().login("pippo", "synthetic-wrong-password").status == 401
        for number in range(120):
            write(inst.data / "admin-library" / f"synthetic-{number:03}.jpg", jpeg_bytes(4400 + number))
        inst.core.exiftool.write(str(inst.data / "admin-library" / "synthetic-000.jpg"),
                                {"ExifIFD:DateTimeOriginal": "2026:11:24 12:00:00"})
        uid = admin.get("/api/me").json()["id"]
        assert admin.patch("/api/admin/users/" + uid, {"sources": [{"path": "admin-library"}]}).status == 200
        source = admin.get("/api/sources").json()["sources"][0]["id"]
        for endpoint in ("/api/library/analyze", "/api/organize/plan"):
            job = admin.post(endpoint, {"source_id": source}).json()["job_id"]
            assert wait_job(inst.core, job)["status"] == "completed"
        script = """
import {pathToFileURL} from 'node:url';
const {chromium} = await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY));
const regressions = await import(pathToFileURL(process.env.REGRESSION_FILE));
const browser = await chromium.launch({executablePath:'/usr/bin/chromium',headless:true});
try {
  for (const theme of ['light','dark']) for (const width of [1600,1280,900,375]) {
    const context = await browser.newContext({viewport:{width,height:1000},colorScheme:theme});
    const page = await context.newPage();
    await page.goto(process.env.BASE + '/');
    await page.locator('[autocomplete="username"]').fill('admin');
    await page.locator('[autocomplete="current-password"]').fill(process.env.PASSWORD);
    await page.locator('[type="submit"]').click();
    await page.locator('.dashboard-kpi').first().waitFor();
    for (const name of ['runLiveRegressions','runRc13Regressions','runRc14Regressions','runRc15Regressions']) {
      console.log(JSON.stringify({theme,width,name,result:await regressions[name](page)}));
    }
    await context.close();
  }
} finally {await browser.close();}
"""
        with application_server(inst) as (base, _):
            result = subprocess.run(["node", "--input-type=module", "-"], input=script, text=True, env={
                **os.environ, "BASE": base, "PASSWORD": STRONG,
                "PLAYWRIGHT_ENTRY": str(Path(playwright.__file__).parent / "driver" / "package" / "index.mjs"),
                "REGRESSION_FILE": str(APP_DIR / "tests" / "browser_live.mjs"),
            })
            if result.returncode:
                raise AssertionError("Retained native regression gate failed")
    finally:
        inst.cleanup()


if __name__ == "__main__":
    main()
