"""Native rc.19 regression gates against synthetic, isolated application state."""
import json

from playwright.sync_api import sync_playwright

from browser_rc16 import application_server, sign_in
from browser_rc18 import ready, assert_page_invariants
from helpers import Instance, STRONG
from test_rc14 import library


def home_geometry(page):
    result = page.evaluate("""() => {
      const groups = [];
      for (const row of document.querySelectorAll('.dashboard-four, .dashboard-resources, .system-cards')) {
        const cards = [...row.children];
        const columns = getComputedStyle(row).gridTemplateColumns.split(' ').length;
        for (let i = 0; i < cards.length; i += columns) {
          groups.push(cards.slice(i, i + columns).map(card => ({
            height: card.getBoundingClientRect().height,
            link: card.querySelector(':scope > a')?.getBoundingClientRect().bottom
          })));
        }
      }
      return {groups, scopes: [...document.querySelectorAll('.dashboard-scope')].map(node => node.textContent),
        cards: document.querySelectorAll('.dashboard-kpi, .dashboard-card, .system-card').length,
        operations: [...document.querySelectorAll('.recent-operations li')].map(node => ({
          title: node.querySelector('strong').textContent, detail: node.querySelector('.muted').textContent,
          table: !!node.closest('table')
        }))};
    }""")
    assert len(result["scopes"]) == result["cards"], result
    expected_scope = "My Sources" if "scope=user" in page.url else "All Sources"
    assert all(scope == expected_scope for scope in result["scopes"]), result
    for group in result["groups"]:
        assert max(card["height"] for card in group) - min(card["height"] for card in group) <= 1, group
        links = [card["link"] for card in group if card.get("link") is not None]
        assert not links or max(links) - min(links) <= 1, group
    for operation in result["operations"]:
        assert operation["title"].startswith("Job #") and not operation["table"], operation
        assert "file" in operation["detail"] and " · " in operation["detail"], operation
        assert "Move Duplicates" not in operation["detail"], operation
    details = page.locator(".year-chart-data, .library-details").first
    if details.count():
        before = page.locator(".dashboard-kpi, .dashboard-card, .system-card").evaluate_all(
            "cards => cards.map(card => card.getBoundingClientRect().height)")
        owner = details.evaluate("node => [...document.querySelectorAll('.dashboard-kpi, .dashboard-card, .system-card')].indexOf(node.closest('.dashboard-card'))")
        details.locator("summary").click()
        page.wait_for_timeout(150)
        after = page.locator(".dashboard-kpi, .dashboard-card, .system-card").evaluate_all(
            "cards => cards.map(card => card.getBoundingClientRect().height)")
        assert after[owner] > before[owner], (before, after, owner)
        assert all(abs(one - two) <= 1 for index, (one, two) in enumerate(zip(before, after)) if index != owner), (before, after)
        details.locator("summary").click()
        page.wait_for_timeout(100)
    return [card["height"] for group in result["groups"] for card in group]


def message_placements(page):
    invalid = page.evaluate("""() => [...document.querySelectorAll(
      '[role="alert"], [role="status"], .banner, .alert, .notice'
    )].filter(node => node.getClientRects().length && !node.closest(
      '.field, .field-error, .toasts, .header-note-slot, .dialog-message-slot, ' +
      '[role="dialog"], .job-card, .empty-state, .combo-list'
    )).map(node => ({tag: node.tagName, class: node.className,
      text: node.textContent.slice(0, 120)}))""")
    assert not invalid, (page.url, invalid)
    assert page.locator(".banner, .alert, .notice, .security-banner").count() == 0


def field_accessibility(page):
    invalid = page.evaluate("""() => [...document.querySelectorAll('input, select, textarea')]
      .filter(node => node.type !== 'hidden' && (!(node.id || node.name) ||
        !(node.labels?.length || node.getAttribute('aria-label') ||
          node.getAttribute('aria-labelledby'))))
      .map(node => ({tag: node.tagName, type: node.type, id: node.id, html: node.outerHTML.slice(0, 180)}))""")
    assert not invalid, (page.url, invalid)


def header_note_geometry(page):
    positions = page.evaluate("""async () => {
      const slot = document.querySelector('.header-note-slot');
      if (!slot) throw new Error('Missing header note slot: ' + location.hash);
      const first = [...document.querySelector('main').children].find(
        node => !node.matches('.page-header, .subnav') && node.getClientRects().length);
      if (!first) throw new Error('Missing content: ' + location.hash);
      const version = new URL(document.querySelector('script[src]').src).search;
      const {inlineNote, toast} = await import('/static/js/notifications.js' + version);
      const result = [first.getBoundingClientRect().top];
      const original = [...slot.childNodes];
      slot.replaceChildren();
      result.push(first.getBoundingClientRect().top);
      slot.appendChild(inlineNote('Synthetic page-state message', ' ',
        Object.assign(document.createElement('button'), {textContent: 'Synthetic action', className: 'btn secondary small'})));
      result.push(first.getBoundingClientRect().top);
      const message = toast('Synthetic sign-in', 'info');
      result.push(first.getBoundingClientRect().top);
      message.dispatchEvent(new Event('toast-dismiss'));
      result.push(first.getBoundingClientRect().top);
      slot.replaceChildren(...original);
      return result;
    }""")
    assert max(positions) - min(positions) <= 0.1, (page.url, positions)


def main():
    inst = Instance().start()
    try:
        inst.setup()
        uid, user, _ = library(inst, inst.admin(), "pippo", 3919)
        inst.core.db.execute("UPDATE files SET chosen_date=?", ("2020-01-02 03:04:05",))
        job = inst.core.db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)",
                                  ("dedupe_apply", uid, "completed"))
        inst.core.db.execute("INSERT INTO manifest (owner_id,job_id,action,orig_path,new_path) VALUES (?,?,?,?,?)",
                             (uid, job, "dup_move", str(inst.data / "pippo" / "past.jpg"),
                              str(inst.data / "pippo" / "Duplicates" / "past.jpg")))
        routes = ["home", "analyze", "duplicates", "metadata", "organize", "report",
                  "jobs", "logs", "me", "security-activity", "admin/users",
                  "admin/groups", "admin/settings", "admin/database",
                  "admin/transfer", "admin/security"]
        layout_routes = {"home", "duplicates", "metadata", "organize", "report",
                         "analyze", "jobs", "admin/settings"}
        scenarios = 0
        with application_server(inst) as (base, _), sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path="/usr/bin/chromium", headless=True)
            try:
                for theme in ("light", "dark"):
                    with inst.core.vault.transaction() as data:
                        for account in data["users"].values():
                            account["theme"] = theme
                    for width in (1600, 375):
                        with browser.new_context(viewport={"width": width, "height": 1000},
                                                 color_scheme=theme) as context:
                            page = context.new_page()
                            page.add_init_script("""window.cspViolations = [];
                              document.addEventListener('securitypolicyviolation', event =>
                                window.cspViolations.push(event.effectiveDirective));""")
                            page.goto(base + "/")
                            page.locator('input[autocomplete="username"]').wait_for()
                            field_accessibility(page)
                            sign_in(page, base, "admin", STRONG)
                            page.evaluate("(theme) => document.documentElement.dataset.theme = theme", theme)
                            home_heights = None
                            for route in routes:
                                for scope in ("all", "user") if route in layout_routes else ("all",):
                                    page.goto(base + "/#/" + route + "?scope=" + scope)
                                    ready(page)
                                    assert_page_invariants(page)
                                    message_placements(page)
                                    field_accessibility(page)
                                    if route == "home":
                                        heights = home_geometry(page)
                                        if home_heights is not None:
                                            assert all(abs(one - two) <= 1 for one, two in zip(home_heights, heights)), (home_heights, heights)
                                        home_heights = heights
                                        if scope == "user":
                                            assert page.locator(".recent-operations li").count() == 0
                                        else:
                                            assert page.locator(".recent-operations li").count() == 1
                                    if route in layout_routes:
                                        header_note_geometry(page)
                                    scenarios += 1
                            print(json.dumps({"rc19_messages": True, "theme": theme,
                                              "width": width, "passed": True}), flush=True)
                print(json.dumps({"rc19_dom_scenarios": scenarios}), flush=True)
            finally:
                browser.close()
    finally:
        inst.cleanup()


if __name__ == "__main__":
    main()
