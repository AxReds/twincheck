"""Native rc.18 cache, CSP, scope, theme and accessibility regression gates."""
import json
import re
from unittest.mock import patch

from playwright.sync_api import sync_playwright

from browser_rc16 import application_server, sign_in
from helpers import Instance, STRONG, wait_job
from test_rc14 import library


def ready(page):
    page.locator("main").wait_for()
    page.wait_for_function("""() => {
      const main = document.querySelector('main');
      return main && main.textContent.trim() && !main.querySelector('.loading');
    }""")
    page.wait_for_timeout(100)


def assert_page_invariants(page):
    violations = page.evaluate("window.cspViolations")
    assert not violations, violations
    controls = page.locator("button").evaluate_all("""buttons => buttons.map(button => ({
      text: button.textContent, classes: button.className, disabled: button.disabled,
      title: button.title, description: button.getAttribute('aria-description'),
      label: button.getAttribute('aria-label')
    }))""")
    for control in controls:
        assert set(control["classes"].split()) & {"primary", "secondary", "danger", "icon"}, control
        if control["disabled"]:
            assert control["title"] and (control["description"] or control["label"]), control
    assert page.locator(".step-guide").count() == 0
    if "/plans/" in page.url:
        page.locator(".detail-header > span").wait_for()
        assert re.match(r"› Job #\d+ · ", page.locator(".detail-header > span").inner_text())
    overflow = page.evaluate("""() => ({
      route: location.hash, width: innerWidth, scroll: document.documentElement.scrollWidth,
      elements: [...document.querySelectorAll('main *')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width && (rect.left < -1 || rect.right > innerWidth + 1);
      }).slice(0, 10).map(element => ({tag: element.tagName, class: element.className,
        text: element.textContent.slice(0, 100)}))
    })""")
    assert overflow["scroll"] <= overflow["width"] + 1, overflow


def contrast(foreground, background):
    def luminance(rgb):
        channels = [float(value) / 255 for value in re.findall(r"[\d.]+", rgb)[:3]]
        linear = [value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4
                  for value in channels]
        return sum(value * weight for value, weight in zip(linear, (0.2126, 0.7152, 0.0722)))
    high, low = sorted((luminance(foreground), luminance(background)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def dashboard_scope_gate(page, base):
    page.goto(base + "/#/home?scope=all")
    page.locator(".dashboard-kpi").first.wait_for()
    titles = page.locator(".dashboard-kpi h2").all_text_contents()
    assert titles == ["Files Indexed", "Duplicates to Review", "Metadata to Review", "Ready to Organize"], titles
    assert re.match(r"Job #\d+ · ", page.locator(".recent-operations strong").first.inner_text())
    collapsibles = page.locator("main details")
    for index in range(collapsibles.count()):
        collapsibles.nth(index).evaluate("(element) => { element.open = true; }")
    opened = page.locator("main details[open]").count()
    assert opened >= 3
    scope = page.locator("main .library-scope")
    with page.expect_response(lambda response: "/api/dashboard?scope=user" in response.url), \
            page.expect_response(lambda response: "/api/counters?scope=user" in response.url, timeout=5000):
        scope.select_option("user")
    page.wait_for_function("() => !document.querySelector('.mainnav .nav-counter')")
    page.wait_for_function("""() => !!document.querySelector('main .inline-note') &&
      [...document.querySelectorAll('main .dashboard-scope')].every(node => node.textContent === 'My Sources')""")
    assert scope.input_value() == "user"
    assert "scope=user" in page.url
    assert all("scope=all" not in href for href in page.locator(".dashboard-kpi a").evaluate_all(
        "links => links.map(link => link.getAttribute('href'))"))
    assert page.locator("main .how-it-works[open]").count() == 1
    with page.expect_response(lambda response: "/api/dashboard?scope=all" in response.url):
        scope.select_option("all")
    page.wait_for_function("""() => [...document.querySelectorAll('.dashboard-scope')].length > 0 &&
      [...document.querySelectorAll('.dashboard-scope')].every(node => node.textContent === 'All Sources')""")
    assert page.locator("main details[open]").count() == opened
    assert all("scope=all" in href for href in page.locator(".dashboard-kpi a").evaluate_all(
        "links => links.map(link => link.getAttribute('href'))"))
    grid = page.locator(".dashboard-statistics")
    assert grid.evaluate("element => getComputedStyle(element).alignItems") == "start"
    scope_bottom = scope.bounding_box()
    tiles_top = page.locator(".dashboard-four").first.bounding_box()
    assert tiles_top["y"] - (scope_bottom["y"] + scope_bottom["height"]) >= 8
    delayed = []
    user_data = page.request.get(base + "/api/dashboard?scope=user").json()
    page.route("**/api/dashboard?scope=user", lambda route: delayed.append(route))
    try:
        with page.expect_request(lambda request: "/api/dashboard?scope=user" in request.url):
            scope.select_option("user")
        page.wait_for_timeout(50)
        assert delayed
        with page.expect_response(lambda response: "/api/dashboard?scope=all" in response.url):
            scope.select_option("all")
            delayed.pop().fulfill(json=user_data)
        page.wait_for_function("""() => [...document.querySelectorAll('.dashboard-scope')].length > 0 &&
          [...document.querySelectorAll('.dashboard-scope')].every(node => node.textContent === 'All Sources')""")
        page.wait_for_timeout(100)
        assert scope.input_value() == "all"
        assert page.locator(".dashboard-scope").count() > 0
        assert all("scope=all" in href for href in page.locator(".dashboard-kpi a").evaluate_all(
            "links => links.map(link => link.getAttribute('href'))"))
    finally:
        page.unroute("**/api/dashboard?scope=user")
    with page.expect_response(lambda response: "/api/dashboard?scope=all" in response.url):
        page.evaluate("window.dispatchEvent(new CustomEvent('po:job-completed', {detail: {job: {id: 900, status: 'completed'}}}))")
    assert page.locator("main details[open]").count() == opened
    return 9


def theme_gate(page, base, theme):
    page.goto(base + "/#/home")
    page.locator(".dashboard-kpi").first.wait_for()
    toggle = page.locator(".topbar .theme-toggle")
    colors = toggle.evaluate("""element => ({
      color: getComputedStyle(element).color,
      background: getComputedStyle(document.querySelector('.topbar')).backgroundColor,
      width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height
    })""")
    assert colors["width"] >= 32 and colors["height"] >= 32, colors
    assert contrast(colors["color"], colors["background"]) >= 3, colors
    assert not toggle.evaluate("element => getComputedStyle(element).backgroundColor").startswith("rgb(31, 111")
    cpu = page.evaluate("""async () => {
      const url = new URL('/static/js/system.js', location.origin);
      url.search = new URL(document.querySelector('script[src]').src).search;
      const {renderSystem} = await import(url);
      return [null, 0].map(process => renderSystem({cpu: {process}}).textContent);
    }""")
    assert "measuring" in cpu[0] and "measuring" not in cpu[1], cpu
    if theme == "light":
        colors = page.locator(".hint").first.evaluate("""element => ({
          text: getComputedStyle(element).color,
          background: getComputedStyle(document.querySelector('main')).backgroundColor
        })""")
        background = page.locator("body").evaluate("element => getComputedStyle(element).backgroundColor")
        assert background == "rgb(233, 237, 241)", background
        assert contrast(colors["text"], background) >= 4.5, colors
    page.locator(".user-btn").click()
    page.locator(".menu-panel > button").click()
    page.locator('input[autocomplete="username"]').wait_for()
    assert page.evaluate("document.documentElement.dataset.theme") == theme
    assert page.evaluate("document.activeElement.autocomplete") == "username"
    page.locator(".theme-toggle").click()
    chosen = "dark" if theme == "light" else "light"
    page.wait_for_function("(theme) => document.documentElement.dataset.theme === theme", arg=chosen)
    page.locator('input[autocomplete="username"]').fill("admin")
    page.locator('input[autocomplete="current-password"]').fill(STRONG)
    page.locator('button[type="submit"]').click()
    page.locator(".dashboard-kpi").first.wait_for()
    assert page.evaluate("document.documentElement.dataset.theme") == chosen
    assert page.request.get(base + "/api/bootstrap").json()["user"]["theme"] == chosen
    return 6


def cache_upgrade_gate(browser, inst, base):
    context = browser.new_context()
    page = context.new_page()
    try:
        page.goto(base)
        page.locator('input[autocomplete="username"]').wait_for()
        before = page.locator('link[rel="stylesheet"], script[src], link[rel="icon"]').evaluate_all(
            "elements => elements.map(element => element.href || element.src)")
        with patch("twincheck.web.app.VERSION", "1.0.1-rc.18-cache-upgrade"):
            page.reload()
            page.locator('input[autocomplete="username"]').wait_for()
            after = page.locator('link[rel="stylesheet"], script[src], link[rel="icon"]').evaluate_all(
                "elements => elements.map(element => element.href || element.src)")
            assert len(before) == len(after) == 3
            assert all(old != new for old, new in zip(before, after))
            assert page.request.get(base + "/").headers["cache-control"] == "no-cache"
        return 2
    finally:
        context.close()


def main():
    inst = Instance().start()
    try:
        inst.setup()
        uid, user, source = library(inst, inst.admin(), "pippo", 3418)
        inst.core.db.execute("UPDATE files SET chosen_date=?", ("2020-01-02 03:04:05",))
        plan = user.post("/api/organize/plan", {"source_id": source}).json()["job_id"]
        assert wait_job(inst.core, plan)["status"] == "completed"
        operation = inst.core.db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)", ("dedupe_apply", uid, "completed"))
        inst.core.db.execute("INSERT INTO manifest (owner_id,job_id,action,orig_path,new_path) VALUES (?,?,?,?,?)",
                             (uid, operation, "dup_move", str(inst.data / "pippo" / "historical.jpg"),
                              str(inst.data / "pippo" / "Duplicates" / "historical.jpg")))
        review_id = inst.core.db.scalar("SELECT MIN(id) FROM review_items")
        routes = ["home", "analyze", "duplicates", "metadata", "organize", "report", "jobs", "logs",
                  "me", "security-activity", f"metadata/review/{review_id}", f"plans/{plan}",
                  f"jobs?status=all&job_id={operation}"]
        admin_routes = ["admin/users", "admin/groups", "admin/settings", "admin/database",
                        "admin/transfer", "admin/security"]
        with application_server(inst) as (base, _), sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", headless=True)
            try:
                scenarios = cache_upgrade_gate(browser, inst, base)
                for theme in ("light", "dark"):
                    for width in (1600, 1280, 900, 375):
                        for username, password in (("admin", STRONG), ("pippo", user.password)):
                            with inst.core.vault.transaction() as data:
                                for account in data["users"].values():
                                    account["theme"] = theme
                            context = browser.new_context(viewport={"width": width, "height": 1000}, color_scheme=theme)
                            page = context.new_page()
                            errors = []
                            page.on("pageerror", lambda error: errors.append(str(error)))
                            page.add_init_script("""window.cspViolations = [];
                              document.addEventListener('securitypolicyviolation', event => {
                                window.cspViolations.push({
                                  directive: event.effectiveDirective, blocked: event.blockedURI,
                                  source: event.sourceFile, line: event.lineNumber
                                });
                              });""")
                            try:
                                sign_in(page, base, username, password)
                                for route in routes + (admin_routes if username == "admin" else []):
                                    page.goto(base + "/#/" + route)
                                    ready(page)
                                    assert_page_invariants(page)
                                    assert not errors, (route, errors)
                                    scenarios += 1
                                if username == "admin":
                                    scenarios += dashboard_scope_gate(page, base)
                                    scenarios += theme_gate(page, base, theme)
                                print(json.dumps({"theme": theme, "width": width, "account": username,
                                                  "native_rc18": True, "passed": True}), flush=True)
                            finally:
                                context.close()
                print(json.dumps({"native_rc18_scenarios": scenarios}), flush=True)
            finally:
                browser.close()
    finally:
        inst.cleanup()


if __name__ == "__main__":
    main()
