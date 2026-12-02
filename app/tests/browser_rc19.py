"""Native rc.19 regression gates against synthetic, isolated application state."""
import json

from playwright.sync_api import sync_playwright

from browser_rc16 import application_server, sign_in
from browser_rc18 import ready, assert_page_invariants
from helpers import Instance, STRONG
from test_rc14 import library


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
        _, user, _ = library(inst, inst.admin(), "pippo", 3919)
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
                    for width in (1600, 375):
                        with browser.new_context(viewport={"width": width, "height": 1000},
                                                 color_scheme=theme) as context:
                            page = context.new_page()
                            page.add_init_script("""window.cspViolations = [];
                              document.addEventListener('securitypolicyviolation', event =>
                                window.cspViolations.push(event.effectiveDirective));""")
                            sign_in(page, base, "admin", STRONG)
                            page.evaluate("(theme) => document.documentElement.dataset.theme = theme", theme)
                            for route in routes:
                                for scope in ("all", "user") if route in layout_routes else ("all",):
                                    page.goto(base + "/#/" + route + "?scope=" + scope)
                                    ready(page)
                                    assert_page_invariants(page)
                                    message_placements(page)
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
