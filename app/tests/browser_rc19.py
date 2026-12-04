"""Native rc.19 regression gates against synthetic, isolated application state."""
import json

from playwright.sync_api import sync_playwright

from browser_rc16 import application_server, sign_in
from browser_rc18 import ready, assert_page_invariants, contrast
from helpers import Instance, STRONG, make_user, write
from test_rc14 import library, wait_job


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
        cards: [...document.querySelectorAll('.dashboard-kpi, .dashboard-card')].filter(card =>
          card.querySelector('h2')?.textContent !== 'Users').length,
        systemScopes: document.querySelectorAll('.system-card .dashboard-scope').length,
        operations: [...document.querySelectorAll('.recent-operations li')].map(node => ({
          title: node.querySelector('strong').textContent, detail: node.querySelector('.muted').textContent,
          table: !!node.closest('table')
        }))};
    }""")
    assert len(result["scopes"]) == result["cards"], result
    assert result["systemScopes"] == 0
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
    for selector in (".year-chart-data", ".library-details"):
        details = page.locator(selector)
        if not details.count():
            continue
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
        closed = page.locator(".dashboard-kpi, .dashboard-card, .system-card").evaluate_all(
            "cards => cards.map(card => card.getBoundingClientRect().height)")
        assert all(abs(one - two) <= 0.1 for one, two in zip(before, closed)), (selector, before, closed)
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
    disabled = page.evaluate("""() => [...document.querySelectorAll('main [disabled], main [aria-disabled="true"]')]
      .filter(node => node.getClientRects().length && node.matches('button,input,select,textarea,a,[role=option]') &&
        (!node.title || !(node.getAttribute('aria-description') || node.getAttribute('aria-label'))))
      .map(node => node.outerHTML.slice(0,250))""")
    assert not disabled, (page.url, disabled)


def english_title_case(page):
    from pathlib import Path
    messages = json.loads((Path(__file__).parents[1] / "frontend/locales/en.json").read_text())["messages"]
    values = {value for value in messages.values() if isinstance(value, str)}
    exceptions = {"a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "nor", "of", "on", "or", "per", "the", "to", "via", "with"}
    for text in page.locator('h1,h2,h3,summary,.btn:not(.icon):not(.icon-button),thead th,.mainnav a,.subnav a').all_text_contents():
        if text not in values:
            continue
        words = text.split(" ")
        expected = " ".join(word if index not in (0, len(words) - 1) and word in exceptions else word[:1].upper() + word[1:]
                            for index, word in enumerate(words))
        assert text == expected, (page.url, text, expected)


def table_rules(page):
    failures = page.evaluate("""() => [...document.querySelectorAll('table')].filter(table => table.getClientRects().length)
      .flatMap(table => {
        const failures = [];
        for (const header of table.querySelectorAll('thead th'))
          if (!header.textContent.trim()) failures.push('Empty table header');
        for (const cell of table.querySelectorAll('th,td')) {
          const style = getComputedStyle(cell);
          if (style.verticalAlign !== 'middle' || style.wordBreak === 'break-all' || style.overflowWrap === 'anywhere')
            failures.push(cell.outerHTML.slice(0,200));
        }
        for (const cell of table.querySelectorAll('tbody > tr > td'))
          if (!cell.dataset.label?.trim()) failures.push('Missing mobile label: ' + cell.outerHTML.slice(0,150));
        if (innerWidth <= 640 && getComputedStyle(table.querySelector('tbody > tr')).display !== 'block')
          failures.push('Not stacked');
        return failures;
      })""")
    assert not failures, (page.url, failures)
    gaps = page.evaluate("""() => [...document.querySelectorAll('.table-wrap')].filter(node => node.getClientRects().length)
      .flatMap(node => {
        let boundary = node;
        while (!boundary.previousElementSibling && boundary.parentElement !== document.querySelector('main') &&
          boundary.parentElement) boundary = boundary.parentElement;
        const previous = boundary.previousElementSibling;
        if (!previous?.getClientRects().length || !previous.matches('.filters,.actions')) return [];
        return [{gap:node.getBoundingClientRect().top-previous.getBoundingClientRect().bottom,
          token:parseFloat(getComputedStyle(node).marginBlockStart)}];
      })""")
    assert all(item["gap"] >= item["token"] - 0.1 for item in gaps), (page.url, gaps)


def jobs_filter_gate(page, base):
    page.goto(base + "/#/jobs")
    ready(page)
    select = page.get_by_label("Show", exact=True)
    assert select.input_value() == "all"
    expected = page.evaluate("async () => (await (await fetch('/api/jobs?limit=1')).json()).status_counts")
    labels = select.locator("option").evaluate_all("nodes => nodes.map(node => ({value:node.value,text:node.textContent}))")
    for option in labels:
        assert option["text"].endswith("(" + str(expected.get(option["value"], 0)) + ")"), (option, expected)
    clear = page.get_by_role("button", name="Clear Filters", exact=True)
    assert clear.is_visible() and clear.get_attribute("aria-disabled") == "true"
    assert clear.get_attribute("title") == clear.get_attribute("aria-description") == "No filter is active"
    select.select_option("failed")
    page.wait_for_function("() => document.querySelector('.filters button')?.getAttribute('aria-disabled') === 'false'")
    clear.click()
    page.wait_for_function("() => document.querySelector('.filters select')?.value === 'all' && document.querySelector('.filters button')?.getAttribute('aria-disabled') === 'true'")
    assert page.locator('.job-card a.primary[href^="#/plans/"]').count() == 0
    return 1


def signin_geometry(page):
    toast = page.locator(".toast.info").filter(has_text="Last sign-in:")
    toast.wait_for()
    before = page.locator(".dashboard-kpi").first.bounding_box()["y"]
    page.locator(".user-btn").click()
    assert "Last sign-in:" in page.locator(".menu-last-login").inner_text()
    page.keyboard.press("Escape")
    page.wait_for_timeout(7100)
    assert toast.count() == 0
    assert abs(page.locator(".dashboard-kpi").first.bounding_box()["y"] - before) < 1
    page.locator(".user-btn").click()
    assert "Last sign-in:" in page.locator(".menu-last-login").inner_text()
    page.keyboard.press("Escape")


def button_hierarchy(page):
    invalid = page.evaluate("""() => {
      const failures = [];
      for (const row of document.querySelectorAll('.actions')) {
        const controls = [...row.children].filter(node => node.matches('.btn') && node.getClientRects().length);
        if (controls.length < 2) continue;
        const styles = controls.map(node => ({text:node.textContent,
          height:node.getBoundingClientRect().height, size:getComputedStyle(node).fontSize}));
        if (Math.max(...styles.map(style=>style.height)) - Math.min(...styles.map(style=>style.height)) > 1 ||
          new Set(styles.map(style=>style.size)).size > 1) failures.push(styles);
        const bounds = controls.map(node => node.getBoundingClientRect());
        const direction = getComputedStyle(row).direction;
        for (let index=1; index<bounds.length; index++) {
          const previous=bounds[index-1], current=bounds[index];
          const gap = current.top >= previous.bottom ? current.top-previous.bottom :
            direction === 'rtl' ? previous.left-current.right : current.left-previous.right;
          if (gap <= 0) failures.push({touching:styles});
        }
      }
      for (const control of document.querySelectorAll('main a.btn')) {
        if (!control.matches('.primary, .secondary, .danger, .icon')) failures.push(control.outerHTML);
      }
      return failures;
    }""")
    assert not invalid, (page.url, invalid)


def sticky_geometry(page):
    page.evaluate("""() => {
      const spacer = document.createElement('div');
      spacer.id = 'rc19-sticky-spacer'; spacer.style.blockSize = '1800px';
      document.querySelector('main').appendChild(spacer);
      window.scrollTo(0, 320);
    }""")
    page.wait_for_timeout(60)
    positions = page.evaluate("""() => {
      const chrome = document.querySelector('.app-chrome').getBoundingClientRect();
      const header = document.querySelector('.topbar').getBoundingClientRect();
      const nav = document.querySelector('.mainnav').getBoundingClientRect();
      let transforms = [], node = document.querySelector('.app-chrome');
      while (node) { if (getComputedStyle(node).transform !== 'none') transforms.push(node.tagName); node=node.parentElement; }
      const hit = document.elementFromPoint(innerWidth/2, chrome.bottom+2);
      return {scroll:scrollY, chrome:chrome.top, header:header.top, headerHeight:header.height,
        nav:nav.top, bottom:chrome.bottom, padding:parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop),
        transforms, hitChrome:!!hit?.closest('.app-chrome')};
    }""")
    assert positions["scroll"] >= 300, positions
    assert abs(positions["chrome"]) < 1 and abs(positions["header"]) < 1, positions
    assert abs(positions["nav"] - positions["headerHeight"]) < 1, positions
    assert abs(positions["padding"] - positions["bottom"]) < 1, positions
    assert not positions["transforms"] and not positions["hitChrome"], positions
    anchor = page.evaluate("""() => {
      const target = document.querySelector('main .card, main .job-card, main .table-wrap, main .form') ||
        document.querySelector('main .page-header');
      target.scrollIntoView({block:'start'});
      return {top:target.getBoundingClientRect().top,
        bottom:document.querySelector('.app-chrome').getBoundingClientRect().bottom};
    }""")
    assert anchor["top"] >= anchor["bottom"] - 1, anchor
    page.evaluate("document.getElementById('rc19-sticky-spacer').remove(); window.scrollTo(0,0)")


def history_gate(page, base):
    page.goto(base + "/#/report?scope=all")
    ready(page)
    assert page.locator(".operation-units").inner_text() == "2 operations · 3 files"
    assert "1 operation · 2 files" in page.locator(".outside-sources > h3").inner_text()
    assert page.locator('a[download]').get_attribute("class").split().count("secondary") == 1
    button_hierarchy(page)
    with page.expect_response(lambda response: response.url.endswith("/api/verify") and response.request.method == "POST") as response:
        page.get_by_role("button", name="Verify", exact=True).click()
    job = response.value.json()["job_id"]
    page.wait_for_function("(id) => document.querySelector('.verification-summary')?.textContent.includes('Job #' + id)", arg=job)
    summary = page.locator(".verification-summary")
    assert "in the source folders of all users (pippo: 3)" in summary.inner_text()
    assert "3 files" in summary.inner_text()
    page.locator(".job-card .verification-scope").wait_for()
    assert "3 files in the source folders of all users (pippo: 3)" in page.locator(".job-card .verification-scope").inner_text()
    page.locator(".library-scope").select_option("user")
    page.wait_for_function("() => document.querySelector('.library-scope')?.value === 'user' && document.querySelector('.header-note-slot')?.textContent.includes('No source')")
    verify = page.get_by_role("button", name="Verify", exact=True)
    assert verify.is_disabled() and verify.get_attribute("title") == "You have no source folders"
    assert verify.get_attribute("aria-description") == "You have no source folders"
    assert page.locator(".outside-sources > h3").inner_text() == "Outside Current Source Folders"
    assert page.locator(".operation-units").inner_text() == "1 operation · 2 files"
    assert page.locator("main").inner_text().count("1 operation · 2 files") == 1
    size = page.viewport_size
    page.set_viewport_size({"width": size["width"], "height": 400})
    page.goto(base + "/#/report?scope=all&scroll=45")
    ready(page)
    assert page.evaluate("scrollY") == 45
    positions = page.evaluate("""() => ({
      header:document.querySelector('.topbar').getBoundingClientRect().top,
      nav:document.querySelector('.mainnav').getBoundingClientRect().top,
      height:document.querySelector('.topbar').getBoundingClientRect().height})""")
    assert abs(positions["header"]) < 1 and abs(positions["nav"] - positions["height"]) < 1, positions
    page.set_viewport_size(size)
    return 7


def users_picker_gate(page, base, suffix):
    page.goto(base + "/#/admin/users")
    page.get_by_role("button", name="New User", exact=True).click()
    user = page.locator('.settings-rc17-user-dialog input[autocomplete="off"]').first
    password = page.locator('.settings-rc17-user-dialog input[type="password"]')
    field_accessibility(page)
    english_title_case(page)
    table_rules(page)
    for value, expected in (("pi ppo!", "Spaces are not allowed."),
                            ("ab", "At least 3 characters."), ("a" * 41, "At most 40 characters.")):
        user.fill(value)
        user.blur()
        error = page.locator(".settings-rc17-user-dialog .field-error").first
        assert expected in error.inner_text(), error.inner_text()
        assert error.bounding_box()["y"] < page.locator(".settings-rc17-user-dialog .field > .hint").first.bounding_box()["y"]
    user.fill("new-fixture")
    assert page.locator(".password-empty").inner_text() == "A strong password will be generated"
    assert not page.locator(".password-checklist").is_visible()
    assert page.locator(".password-checklist li").count() == 0
    password.fill("a")
    assert page.locator(".password-checklist").is_visible()
    assert page.locator(".password-checklist li.ok").count() == 1
    assert page.locator(".password-checklist li").count() == 3
    password.fill("")
    page.locator(".sources-editor > button").click()
    dialog = page.locator(".picker-dialog")
    dialog.locator('[role="option"]').first.wait_for()
    field_accessibility(page)
    choice = dialog.locator(".actions .primary")
    assert dialog.get_by_label("Show Files", exact=True).is_checked() is False
    assert dialog.locator('[data-path="loose.jpg"]').count() == 0
    assert "The /data root cannot be chosen" in dialog.locator(".rc17-picker-selected").inner_text()
    assert choice.get_attribute("aria-disabled") == "true" and choice.get_attribute("disabled") is None
    dialog.get_by_label("Show Files", exact=True).check()
    loose = dialog.locator('[data-path="loose.jpg"]')
    loose.wait_for()
    assert loose.get_attribute("aria-disabled") == "true"
    dialog.get_by_label("Show Files", exact=True).uncheck()
    loose.wait_for(state="detached")
    same = dialog.locator('[data-path="pippo"]')
    same.click(force=True)
    assert same.locator(".picker-owner").inner_text() == "pippo"
    assert same.locator(".picker-owner svg").count() == 1
    assert "Already used by pippo." in same.get_attribute("title")
    assert same.get_attribute("title") in dialog.locator(".rc17-picker-selected").inner_text()
    same.dblclick(force=True)
    dialog.locator('.picker-breadcrumb strong').filter(has_text="pippo").wait_for()
    inside = dialog.locator('[data-path="pippo/child"]')
    inside.click(force=True)
    assert inside.locator(".picker-owner").inner_text() == "pippo"
    assert "Inside /data/pippo (pippo)." in inside.get_attribute("title")
    assert inside.get_attribute("title") in dialog.locator(".rc17-picker-selected").inner_text()
    dialog.locator(".picker-breadcrumb button").first.click()
    contains = dialog.locator('[data-path="contains"]')
    contains.wait_for()
    contains.click(force=True)
    assert contains.locator(".picker-owner").inner_text() == "other-owner"
    assert "Contains /data/contains/assigned (other-owner)." in contains.get_attribute("title")
    assert contains.get_attribute("title") in dialog.locator(".rc17-picker-selected").inner_text()
    dialog.locator('[data-path="empty"]').click()
    assert choice.get_attribute("aria-disabled") == "false"
    colours = dialog.locator('[data-path="empty"]').evaluate("""row => ({
      foreground:getComputedStyle(row.querySelector('td')).color,
      background:getComputedStyle(row.querySelector('td')).backgroundColor,
      icon:getComputedStyle(row.querySelector('svg')).color,
      unselected:getComputedStyle(row.parentElement.querySelector('[data-path="pippo"] td')).backgroundColor})""")
    assert colours["foreground"] == colours["icon"] == "rgb(230, 237, 243)", colours
    assert colours["background"] == "rgb(26, 95, 208)" and colours["unselected"] != colours["background"], colours
    assert round(contrast(colours["foreground"], colours["background"]), 2) >= 4.95, colours
    area = dialog.locator(".picker-content").bounding_box()
    page.mouse.click(area["x"] + 3, area["y"] + area["height"] - 2)
    assert "Selected (current folder): /data" in dialog.locator(".rc17-picker-selected").inner_text()
    assert choice.get_attribute("aria-disabled") == "true"
    row = dialog.locator('[data-path="empty"]')
    row.focus()
    page.keyboard.press("ArrowRight")
    dialog.locator(".picker-breadcrumb strong").filter(has_text="empty").wait_for()
    assert dialog.locator('[role="option"]').count() == 0
    assert dialog.locator(".picker-empty").inner_text() == "This folder is empty."
    assert "Selected (current folder): /data/empty" in dialog.locator(".rc17-picker-selected").inner_text()
    assert choice.get_attribute("aria-disabled") == "false"
    page.keyboard.press("Backspace")
    dialog.locator('[data-path="empty"]').wait_for()
    dialog.locator('[data-path="files-only"]').dblclick()
    dialog.locator(".picker-empty").get_by_role("button", name="Show Files", exact=True).wait_for()
    assert "No subfolders · 1 file hidden" in dialog.locator(".picker-empty").inner_text()
    dialog.locator(".picker-empty").get_by_role("button", name="Show Files", exact=True).click()
    dialog.locator('[data-path="files-only/hidden.jpg"]').wait_for()
    assert dialog.get_by_label("Show Files", exact=True).is_checked()
    page.keyboard.press("Backspace")
    dialog.get_by_label("Show Files", exact=True).uncheck()
    dialog.locator('[data-path="empty"]').wait_for()
    dialog.locator('[role="option"]').first.focus()
    page.keyboard.press("End")
    assert dialog.locator('[role="option"][tabindex="0"]').count() == 1
    page.keyboard.press("ArrowUp")
    assert dialog.locator('[role="option"][tabindex="0"]').evaluate("node => node === document.activeElement"), page.evaluate(
        "() => ({active:document.activeElement?.outerHTML, rows:[...document.querySelectorAll('.picker-dialog [role=option]')].map(row=>({path:row.dataset.path,tab:row.tabIndex}))})")
    dialog.locator('[data-path="empty"]').dblclick()
    dialog.locator(".picker-breadcrumb strong").filter(has_text="empty").wait_for()
    choice.click()
    dialog.wait_for(state="detached")
    assert page.locator('.sources-editor .source-path[title="/data/empty"]').count() == 1
    gap = page.locator('.sources-editor').evaluate("""editor => {
      const add=editor.querySelector(':scope > button'), table=editor.querySelector('.table-wrap');
      return {actual:add.getBoundingClientRect().top-table.getBoundingClientRect().bottom,
        token:parseFloat(getComputedStyle(add).marginBlockStart)};
    }""")
    assert gap["actual"] >= gap["token"] - 0.1, gap
    page.locator(".modal > .actions").get_by_role("button", name="Cancel", exact=True).click()
    pippo = page.locator("tbody tr").filter(has=page.locator("strong", has_text="pippo"))
    pippo.locator(".settings-rc17-row-actions > button").first.click()
    source = page.locator('.sources-editor .source-path[title="/data/pippo"]')
    assert source.get_attribute("aria-label") == "/data/pippo"
    assert source.evaluate("""node => {
      const parts = [...node.children].map(part => part.getBoundingClientRect());
      return getComputedStyle(node).whiteSpace === 'nowrap' && Math.abs(parts[0].top - parts[1].top) < 1;
    }"""), source.evaluate("""node => ({html:node.outerHTML, display:getComputedStyle(node).display,
      whiteSpace:getComputedStyle(node).whiteSpace, parts:[...node.children].map(part=>part.getBoundingClientRect().toJSON())})""")
    assert page.get_by_role("columnheader", name="Source Folders", exact=True).count() >= 1
    assert page.locator('.sources-editor input[placeholder="Same as source"]').count() == 0
    assert "Source menus and Home Libraries" in page.locator(".sources-editor thead").inner_text()
    page.locator(".sources-editor").get_by_role("button", name="Destination", exact=True).first.click()
    dialog.locator('[data-path="pippo"]').wait_for()
    assert dialog.locator('[data-path="pippo"]').get_attribute("aria-disabled") is None
    dialog.locator('[data-path="empty"]').click()
    choice.click()
    dialog.wait_for(state="detached")
    page.locator('.source-destination .source-path[title="/data/empty"]').wait_for()
    page.locator('.source-destination button').click()
    page.locator('.source-destination .muted').wait_for()
    assert page.locator(".source-destination").inner_text() == "Same as source"
    page.locator(".modal > .actions").get_by_role("button", name="Cancel", exact=True).click()
    page.get_by_role("button", name="New User", exact=True).click()
    user.fill("receipt-" + suffix)
    page.locator(".modal > .actions").get_by_role("button", name="Create", exact=True).click()
    receipt = page.locator(".modal-overlay")
    receipt.locator(".temporary-password").wait_for()
    field_accessibility(page)
    assert receipt.get_by_role("button", name="Cancel", exact=True).count() == 0
    assert receipt.locator(".actions > button").all_text_contents() == ["Close"]
    field = receipt.locator(".temporary-password")
    assert field.get_attribute("readonly") is not None
    assert not set(field.input_value()) & set("0O1lI")
    assert "mono" in field.evaluate("node => getComputedStyle(node).fontFamily").lower()
    page.keyboard.press("Escape")
    assert receipt.is_visible()
    receipt.click(position={"x": 2, "y": 2})
    assert receipt.is_visible()
    page.evaluate("""() => {
      Object.defineProperty(navigator, 'clipboard', {configurable:true, value:undefined});
      document.execCommand = () => false;
    }""")
    receipt.get_by_role("button", name="Copy", exact=True).click()
    assert receipt.locator(".copy-hint").inner_text() == "Press Ctrl+C to copy"
    assert receipt.locator(".copy-hint").is_visible()
    assert field.evaluate("node => node.selectionStart === 0 && node.selectionEnd === node.value.length")
    page.evaluate("""Object.defineProperty(navigator, 'clipboard', {configurable:true,
      value:{writeText: async value => {window.copiedSyntheticPassword=value}}})""")
    receipt.get_by_role("button", name="Copy", exact=True).click()
    page.locator(".toast.ok").filter(has_text="Copied").wait_for()
    assert field.evaluate("node => node.value === window.copiedSyntheticPassword")
    receipt.get_by_role("button", name="Close", exact=True).click()
    receipt.wait_for(state="detached")
    return 17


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
      const row = document.querySelector('.page-header-row');
      const maximum = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--small-control-height')) *
        (innerWidth <= 600 ? 2 : 1);
      if (row.getBoundingClientRect().height > maximum + 1) throw new Error('Header reserves more than one/two control lines');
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


def security_time_gate(page, base):
    page.goto(base + "/#/security-activity")
    ready(page)
    assert "Times in your local time zone," in page.locator(".security-timezone").inner_text()
    assert "Trial:" not in page.locator("main").inner_text()
    assert "encrypted vault" in page.locator("main").inner_text()
    since = page.get_by_label("From Date", exact=True)
    with page.expect_response(lambda response: "/api/admin/audit?" in response.url and "since=" in response.url) as reply:
        since.fill("2026-07-15")
        since.blur()
    from urllib.parse import parse_qs, urlparse
    assert parse_qs(urlparse(reply.value.url).query)["since"] == ["2026-07-14T22:00:00.000Z"]
    until = page.get_by_label("To Date", exact=True)
    with page.expect_response(lambda response: "/api/admin/audit?" in response.url and "until=" in response.url) as reply:
        until.fill("2026-07-15")
        until.blur()
    assert parse_qs(urlparse(reply.value.url).query)["until"] == ["2026-07-15T21:59:59.999Z"]
    return 1


def independent_tools_gate(page, base, inst, user, sid):
    page.evaluate("""async () => {
      const version = new URL(document.querySelector('script[src]').src).search;
      const {post} = await import('/static/js/api.js' + version);
      await post('/api/logout');
    }""")
    sign_in(page, base, "pippo", user.password)
    home = page.locator(".how-it-works")
    home.locator("summary").click()
    assert home.locator("ol").count() == 0
    assert home.locator(".flow > li").count() == 4
    assert home.locator(".flow .badge").all_text_contents() == ["Required first", "Independent", "Independent", "Independent"]
    assert home.locator(".safety-facts > li").count() == 4
    assert "Analyze first." in home.inner_text()
    page.goto(base + "/#/analyze")
    ready(page)
    assert page.locator('main p code .source-path[title="' + str(inst.data / "pippo") + '"]').count() == 1
    selection = page.locator('.source-selection-row').evaluate("""row => {
      const field=row.querySelector('.field').getBoundingClientRect(), button=row.querySelector('button').getBoundingClientRect();
      return {gap:button.left-field.right, vertical:button.top-field.bottom, token:parseFloat(getComputedStyle(row).columnGap)};
    }""")
    assert max(selection["gap"], selection["vertical"]) >= selection["token"] - 0.1, selection
    page.goto(base + "/#/duplicates")
    ready(page)
    assert "Nothing else is moved." in page.locator(".intro").inner_text()
    assert page.locator('.tool-path-chips .source-path[title^="' + str(inst.data / "pippo" / "_Duplicates_") + '"]').count() == 1
    assert "Kept files: not moved" in page.locator(".tool-path-chips").inner_text()
    how = page.locator(".duplicate-help")
    assert how.get_attribute("open") is None
    how.locator("summary").click()
    assert how.locator(".tree-moved").count() == 2
    assert "Delete _Duplicates_ yourself" in how.inner_text()
    duplicate = page.evaluate("""async () => {
      const version = new URL(document.querySelector('script[src]').src).search;
      const {post} = await import('/static/js/api.js' + version);
      return (await post('/api/duplicates/plan')).job_id;
    }""")
    assert wait_job(inst.core, duplicate)["status"] == "completed"
    page.goto(base + "/#/plans/" + str(duplicate))
    ready(page)
    assert page.locator("thead th").all_text_contents() == ["Group", "Kept (Stays Here)", "Extra Copy → New Place"]
    assert "_Duplicates_" in page.locator("tbody").inner_text()
    assert "[object NodeList]" not in page.locator("main").inner_text()
    assert "Estimated duration:" in page.locator(".move-estimate").inner_text()
    table_rules(page)
    page.goto(base + "/#/organize")
    ready(page)
    assert "Independent from Duplicates" in page.locator(".intro").inner_text()
    assert page.locator('.tool-path-chips .source-path[title="' + str(inst.data / "pippo") + '"]').count() == 1
    how = page.locator(".help-details")
    assert how.get_attribute("open") is None
    how.locator("summary").click()
    assert "Files without a reliable date stay where they are" in how.inner_text()
    assert how.locator(".tree-moved").count() == 2
    organized = page.evaluate("""async source => {
      const version = new URL(document.querySelector('script[src]').src).search;
      const {post} = await import('/static/js/api.js' + version);
      return (await post('/api/organize/plan', {source_id:source})).job_id;
    }""", sid)
    assert wait_job(inst.core, organized)["status"] == "completed"
    page.goto(base + "/#/plans/" + str(organized))
    ready(page)
    assert page.locator("thead th").all_text_contents() == ["File", "Now", "After Organize"]
    table_rules(page)
    field_accessibility(page)
    return 4


def main():
    inst = Instance().start()
    try:
        inst.setup()
        uid, user, sid = library(inst, inst.admin(), "pippo", 3919)
        (inst.data / "pippo" / "child").mkdir()
        (inst.data / "empty").mkdir()
        write(inst.data / "files-only" / "hidden.jpg", b"synthetic")
        (inst.data / "contains" / "assigned").mkdir(parents=True)
        write(inst.data / "loose.jpg", b"synthetic")
        make_user(inst.admin(), "other-owner", [{"path": "contains/assigned"}])
        inst.core.db.execute("UPDATE files SET chosen_date=?", ("2020-01-02 03:04:05",))
        job = inst.core.db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)",
                                  ("dedupe_apply", uid, "completed"))
        inst.core.db.execute("INSERT INTO manifest (owner_id,job_id,action,orig_path,new_path) VALUES (?,?,?,?,?)",
                             (uid, job, "dup_move", str(inst.data / "pippo" / "past.jpg"),
                              str(inst.data / "pippo" / "Duplicates" / "past.jpg")))
        admin_id = inst.admin().get("/api/bootstrap").json()["user"]["id"]
        outside = inst.core.db.insert("INSERT INTO jobs (kind,owner_id,status) VALUES (?,?,?)",
                                     ("dedupe_apply", admin_id, "completed"))
        for index in range(2):
            inst.core.db.execute("INSERT INTO manifest (owner_id,job_id,action,orig_path,new_path) VALUES (?,?,?,?,?)",
                                 (admin_id, outside, "dup_move", str(inst.data / "removed" / f"past-{index}.jpg"),
                                  str(inst.data / "removed" / "Duplicates" / f"past-{index}.jpg")))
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
                    for width in (1600, 375, 400):
                        with browser.new_context(viewport={"width": width, "height": 1000},
                                                 color_scheme=theme, timezone_id="Europe/Rome") as context:
                            page = context.new_page()
                            page.add_init_script("""window.cspViolations = [];
                              document.addEventListener('securitypolicyviolation', event =>
                                window.cspViolations.push(event.effectiveDirective));""")
                            page.goto(base + "/")
                            page.locator('input[autocomplete="username"]').wait_for()
                            field_accessibility(page)
                            button_hierarchy(page)
                            sign_in(page, base, "admin", STRONG)
                            signin_geometry(page)
                            scenarios += 1
                            page.evaluate("(theme) => document.documentElement.dataset.theme = theme", theme)
                            home_heights = None
                            for route in routes:
                                for scope in ("all", "user") if route in layout_routes else ("all",):
                                    query = "?scope=" + scope if route in layout_routes and route != "admin/settings" else ""
                                    page.goto(base + "/#/" + route + query)
                                    ready(page)
                                    assert page.url.split("#/", 1)[-1].split("?", 1)[0] == route, page.url
                                    assert_page_invariants(page)
                                    message_placements(page)
                                    field_accessibility(page)
                                    if route == "me":
                                        assert page.locator(".password-checklist li").count() == 0
                                        page.locator('input[autocomplete="new-password"]').first.fill("a")
                                        assert page.locator(".password-checklist li").count() == 3
                                        page.locator('input[autocomplete="new-password"]').first.fill("")
                                        assert page.locator(".password-checklist li.ok").count() == 0
                                    if route == "metadata":
                                        group = page.locator(".automatic-fills")
                                        assert group.locator('a.secondary').count() == 1
                                        assert group.locator('button.primary').count() == 1
                                        assert group.bounding_box()["y"] < page.locator(".metadata-help").bounding_box()["y"]
                                    if route == "home":
                                        heights = home_geometry(page)
                                        if home_heights is not None:
                                            assert all(abs(one - two) <= 1 for one, two in zip(home_heights, heights)), (home_heights, heights)
                                        home_heights = heights
                                        if scope == "user":
                                            assert page.locator(".recent-operations li").count() == 0
                                            assert page.get_by_role("link", name="Show All Sources", exact=True).count() == 0
                                            if width > 600:
                                                select = page.locator(".library-scope").bounding_box()
                                                action = page.get_by_role("link", name="Assign Source Folders", exact=True).bounding_box()
                                                assert abs(select["height"] - action["height"]) <= 1, (select, action)
                                                assert abs(select["y"] - action["y"]) <= 1, (select, action)
                                        else:
                                            assert page.locator(".recent-operations li").count() == 2
                                    if route in layout_routes:
                                        header_note_geometry(page)
                                    sticky_geometry(page)
                                    scenarios += 1
                            scenarios += history_gate(page, base)
                            scenarios += security_time_gate(page, base)
                            scenarios += jobs_filter_gate(page, base)
                            scenarios += users_picker_gate(page, base, theme + "-" + str(width))
                            scenarios += independent_tools_gate(page, base, inst, user, sid)
                            print(json.dumps({"rc19_messages": True, "theme": theme,
                                              "width": width, "passed": True}), flush=True)
                print(json.dumps({"rc19_dom_scenarios": scenarios}), flush=True)
            finally:
                browser.close()
    finally:
        inst.cleanup()


if __name__ == "__main__":
    main()
