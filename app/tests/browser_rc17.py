"""Native, isolated rc.17 route, scope, ownership and logout acceptance checks."""
import json

from playwright.sync_api import sync_playwright

from browser_rc16 import application_server, sign_in
from helpers import Instance, STRONG
from test_rc14 import library


def main():
    inst = Instance().start()
    try:
        inst.setup()
        admin = inst.admin()
        _, user, _ = library(inst, admin, "pippo", 3417)
        review = inst.core.db.scalar("SELECT MIN(id) FROM review_items")
        user.post(f"/api/review/{review}", {"action": "save", "date": "2020-01-02 03:04:05"})
        with application_server(inst) as (base, _), sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", headless=True)
            try:
                scenarios = 0
                for theme in ("light", "dark"):
                    with inst.core.vault.transaction() as data:
                        for account in data["users"].values():
                            account["theme"] = theme
                    for width in (1600, 1280, 900, 375):
                        for username, password in (("admin", STRONG), ("pippo", user.password)):
                            context = browser.new_context(viewport={"width": width, "height": 1000}, color_scheme=theme)
                            page = context.new_page()
                            errors = []
                            documents = []
                            page.on("pageerror", lambda error: errors.append(str(error)))
                            page.on("request", lambda request: documents.append(request.url)
                                    if request.is_navigation_request() and request.frame == page.main_frame else None)
                            page.add_init_script("""document.addEventListener('DOMContentLoaded', () => {
                              window.firstPaintTheme = getComputedStyle(document.documentElement).backgroundColor;
                            });""")
                            sign_in(page, base, username, password)
                            if username == "admin":
                                scope = page.locator("main .library-scope")
                                assert scope.input_value() == "all"
                                scope.select_option("user")
                                assert scope.input_value() == "user"
                                scope.select_option("all")
                                page.locator(".dashboard-scope").first.wait_for()
                                for route in ("duplicates", "metadata", "organize", "report"):
                                    page.locator(f'.mainnav a[href="#/{route}"]').click()
                                    page.locator("main .library-scope").wait_for()
                                    assert page.locator("main .library-scope").input_value() == "all", route
                                    assert page.locator("main .step-guide").count() == 0, route
                                    assert page.locator(".mainnav a").count() == 7, route
                                page.goto(base + "/#/metadata?scope=all&status=decided&search=synthetic")
                                page.locator(".review-queue tbody tr").first.wait_for()
                                page.get_by_role("link", name="Open", exact=True).first.click()
                                save = page.get_by_role("button", name="Save and Next", exact=True)
                                save.wait_for()
                                assert save.is_disabled()
                                assert save.get_attribute("title") == "Only the library owner can change files"
                                page.keyboard.press("Escape")
                                page.locator(".review-queue").wait_for()
                                assert "status=decided" in page.url and "search=synthetic" in page.url
                                scenarios += 7
                            else:
                                assert page.locator("main .scope-field:visible").count() == 0
                                for route in ("users", "groups", "settings", "database", "transfer", "security"):
                                    page.goto(base + "/#/admin/" + route)
                                    page.get_by_role("heading", name="Not allowed", exact=True).wait_for()
                                scenarios += 7
                            for hash_ in (
                                "#/unknown/<script>alert(1)</script>",
                                "#/metadata?scope=javascript:alert(1)",
                                "#/metadata?status=%22%3E%3Cimg%20onerror%3Dalert(1)%3E",
                                "#/../../admin/users",
                            ):
                                page.goto(base + "/" + hash_)
                                page.locator(".dashboard-kpi").first.wait_for()
                                assert page.evaluate("location.hash") == "#/home"
                                assert "<script>" not in page.locator("main").inner_text()
                                scenarios += 1
                            page.evaluate("""() => {
                              window.loginNavigations = 0;
                              const replace = history.replaceState.bind(history);
                              history.replaceState = (state, unused, url) => {
                                if (url === '#/login') window.loginNavigations++;
                                return replace(state, unused, url);
                              };
                            }""")
                            document_count = len(documents)
                            page.locator(".user-btn").click()
                            page.locator(".menu-panel > button").click()
                            page.locator('input[autocomplete="username"]').wait_for()
                            assert page.evaluate("document.activeElement.autocomplete") == "username"
                            assert page.evaluate("location.hash") == "#/login"
                            assert page.evaluate("window.loginNavigations") == 1
                            assert len(documents) == document_count, "Logout reloaded the document"
                            assert page.evaluate("document.documentElement.dataset.theme") == theme
                            expected = "rgb(13, 17, 23)" if theme == "dark" else "rgb(233, 237, 241)"
                            assert page.evaluate("window.firstPaintTheme") == expected
                            assert not errors, errors
                            scenarios += 2
                            print(json.dumps({"theme": theme, "width": width, "account": username, "passed": True}), flush=True)
                            context.close()
                print(json.dumps({"native_rc17_scenarios": scenarios}), flush=True)
            finally:
                browser.close()
    finally:
        inst.cleanup()


if __name__ == "__main__":
    main()
