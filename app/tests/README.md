# Tests

Standard-library `unittest` (also runnable with `pytest`). No network, no real photos: every test
builds its own sample library and instance in a temporary directory.

```sh
python3 -B -m unittest discover -s app/tests -v        # from the repository root
```

Requirements on the host: Python ≥ 3.12, `cryptography`; `ffmpeg` with an HEVC encoder for the HEVC
preview test (skipped otherwise). When `exiftool` is not installed the metadata tests use
`fake_exiftool.py`, a stand-in that stores tags in a JSON file and honours create-only writes; the
container test-suite always uses the real ExifTool.

| File | Covers |
|------|--------|
| `test_crypto_vault.py` | key parsing/generation, vault encryption, fresh nonce, tamper detection, wrong key, rotation + rollback, archive stream encryption, no plaintext in `/state`, startup refusal, no secrets in API responses |
| `test_web_security.py` | wizard (token, lock after use), cookie flags, security headers, CSRF, `ALLOWED_NETWORKS` (wizard and login included), `TRUSTED_PROXIES`, login throttling, no directory listing, request limits, no TLS code, role matrix, administrator limits, isolation between users, path traversal and symlinks, overlapping sources, groups, `reset-admin-password` |
| `test_database.py` | automatic structure creation, reuse, schema older (migration after confirmation) and newer (refused), simultaneous starts, instance lock, Unicode/long/case-different paths, database switch with paused jobs + reconciliation + return + failed switch rollback, crash recovery of jobs and of the move journal |
| `test_workflow.py` | metadata rules (never invent, never overwrite, conflicts, QuickTime UTC, Takeout), the whole flow on the sample folder (duplicates in different folders, no EXIF, date conflicts, HEVC video, sidecars, same names), undo, verification, HEVC preview, cross-volume moves |
| `test_transfer.py` | archive verification (wrong passphrase, tampering, truncation, newer version), old-schema archive upgraded, round trip with identical checksums, Unicode/long/case paths, non-empty destination refused, export/import/migrate through the UI, permissions, interrupted migration resumed from checkpoints, purge after confirmation, large dataset with bounded memory |
| `test_i18n.py` | same keys and placeholders in every language, plural categories (ru, ar), checker detects defective files, discovery of a new language file, `/state/locales` override, pseudo-locale, per-user language, English-only logs |
| `test_sysinfo.py` | header metrics vs. `statvfs`/`nproc`/`/proc/meminfo`, cgroup limits, `n/a` values, disk levels, read-only mounts, different volumes, offline assets, RTL-safe CSS |
| `test_docs_consistency.py` | every parameter in the README tables exists in the code/compose files and vice versa; release workflow tag outputs keep pre-releases separate from stable images |

## Optional parameters

| Variable | Effect | Default |
|----------|--------|---------|
| `TWINCHECK_TEST_MARIADB_HOST` | run the database and transfer tests also on MariaDB at this host | unset (MariaDB skipped) |
| `TWINCHECK_TEST_MARIADB_PORT` | MariaDB port | `3306` |
| `TWINCHECK_TEST_MARIADB_USER` | MariaDB user (needs CREATE/DROP DATABASE) | `root` |
| `TWINCHECK_TEST_MARIADB_PASSWORD` | MariaDB password | empty |
| `TWINCHECK_BIG_ROWS` | rows of the large-dataset test (use `2000000` for the millions-of-rows run) | `200000` |
| `TWINCHECK_FAKE_EXIFTOOL` | force the fake ExifTool even if the real one is installed | unset |

MariaDB for tests: `docker compose -f docker/docker-compose.test.yml up -d`, then
`TWINCHECK_TEST_MARIADB_HOST=127.0.0.1 TWINCHECK_TEST_MARIADB_PORT=33306 TWINCHECK_TEST_MARIADB_PASSWORD=test-only-password python3 -B -m unittest discover -s app/tests`.

Container-level tests (permissions, network, kill/resume): `bash docker/tests/run_container_tests.sh`.
The container unit gate mounts tests, tools and deployment fixtures read-only;
application code still comes from the built image. Deployment assertions do not
require Git or add files/dependencies to the production image.

## Frontend regressions

### rc.20 Final-Candidate Gates

`test_rc20.py` covers per-source reserved duplicate trees, collision suffixes,
legacy preservation/Undo/Verify, nested reserved-folder exclusion, independent
Organize with undated/empty-folder preservation, mountinfo/device detection,
server-enforced cross-device acknowledgment, exact move-estimate inputs, Jobs
counts, named unreadable files, useful source labels and group uniqueness.
The denied-reset regression in `test_rc18_reset.py` checks mutexes, vault flock,
a write transaction and subsequent requests from another thread.

The retained DOM gates now additionally cover the shared HTTP clipboard fallback
and manual hint, passphrase Generate/Copy, every reset/orphan Back/Cancel path,
Setup field retention, non-secret uniqueness versus password feedback, SVG
contrast in fields and warning toasts, Title Case, one-line header notes, compact
centered/labeled mobile tables, real destination controls, disk acknowledgment,
independent-tool explanations and purpose-specific preview columns. The
real-server page matrix includes both themes at **1600/375/400px**; reset/export
adds 400px to its existing widths, validation runs 1280/400px, and settings keeps
every original width plus 400px. Its temporary menu-resize test restores the
original viewport rather than accidentally running mobile cases at desktop width.

Run all retained commands below before publication. Test expectations are adapted
only where rc.20 deliberately changes the UI: All Jobs default, browser-local
Security dates, actual selected paths, SVG warning icons, labeled headings,
text-only List and scoped-only Home captions. Organize safety fixtures now choose
dates explicitly rather than depending on the obsolete No_date move behavior.
No scenario is removed, skipped or weakened.
The container kill/move fixture also keeps its 4,000 random-byte files and seeds
explicit owner-confirmed index dates after metadata completes, rather than relying
on No_date moves. It now checks metadata readiness, a planned move for every file
and completion of the resumed job, in addition to the retained interrupted state,
file-count and journal/temp-file checks. No file metadata is fabricated.

The rc.20 local gate passes **222 unittest methods** in the SQLite run and the
same full **222-method** run with authenticated isolated MariaDB 11.8.9 enabled
(portable backend loops exercise both engines), with no skips. DOM/native gates
pass **3,609 counted scenarios** plus **32 retained live matrix groups**:
1,256 fixture, 16 restart/account, 208 native rc.17, 378 native rc.18, 330 rc.20
real-page, 224 Home/System, 480 library, 140 settings, 344 progress,
93 reset/export and 140 validation scenarios. Theme/viewport repetitions are
counted as scenarios, not individual assertions. The live gate retains 30 reloads
per matrix case, one in-flight dashboard read, stopped polling after navigation
and health/shell responses under two seconds. Schema stays 6.

rc.19 adds `test_rc19.py`: ownership-aware picker listing/selection/assignment,
specific username rejection, strong unambiguous generated credentials, verification
scope/owner counts and a real 50-JPEG ffmpeg/ExifTool generator gate (no fake,
no skip). A 1,001-file high-duplicate case verifies the 500-file folder limit.
These cases are discovered by the existing CI suite; database cases also run on MariaDB.

`browser_rc19.py` exercises every real route (asserting no accidental Home redirect),
reserved header-note geometry in both scopes, both themes at wide/narrow widths,
all-page labels, equal closed Home card heights/footers and independent disclosure
growth, compact scoped operations, picker ownership/keyboard/empty folders,
username/checklist/receipt/clipboard workflows, computed row-button sizing,
sticky/anchor geometry and `scroll=45`, and real Verify live scope/owner refresh:

```sh
PYTHONPATH=app/tests python -B -m browser_rc19
```

Retained rc.18 validation additionally checks primary-first Tab/Shift+Tab/Enter/Space,
unavailable actions, persistent server errors, normal borders/red fill/blue focus,
text contrast and forced colours. Existing fixture assertions are adapted to the
new shared header/toast/picker rules without removing scenarios. Keep all retained
rc.16/rc.17/rc.18 and live gates before publication.

The rc.19 local release gate completed 208 unittest methods with SQLite and the
same full 208-method suite with authenticated, isolated MariaDB enabled (backend
loops exercise both engines). No tests were skipped. Browser gates completed
3,332 counted DOM/native scenarios plus 32 retained live matrix groups:
1,256 fixture, 196 rc.19, 378 native rc.18, 208 native rc.17, 224 Home/System,
480 library, 104 settings, 344 progress, 62 maintenance, 64 validation and
16 restart/account scenarios. Counts include theme/viewport repetitions, not
individual assertions. The live gate retains maximum one in-flight dashboard
read, one current-scope refresh per 30 seconds, stopped polling after navigation,
30 real reloads per matrix case and sub-two-second health/shell responses.

rc.18 retains the previous matrices and adds scoped DB-only navigation snapshots,
global job labels and one-card selection, current-source verification breakdowns,
reset/orphan category invariants, readable denied audit events and trusted client IPs.
`test_rc18_assets.py`, `test_rc18_progress.py` and `test_rc18_reset.py` run their
database cases on SQLite and MariaDB when configured. No migration is introduced.

The native real-server gate listens for `securitypolicyviolation` on every routed
page, including details, in both themes and at 1600/1280/900/375 px for admin/pippo.
It checks ordinary cached upgrades, theme/contrast, button reasons, Scope races,
disclosure retention, live Home completion and global labels. The focused DOM
gates cover blur/submit timing, setup/export/import errors, notifications, source
overlap, metadata proposal confirmation and the maintenance/export wizard.

```sh
PYTHONPATH=app/tests python -B -m browser_rc18
node app/tests/frontend_rc18_progress.mjs
node app/tests/frontend_rc18_reset.mjs
node app/tests/frontend_rc18_validation.mjs
```

Set `PLAYWRIGHT_ENTRY` as documented below for the Node runners. All instances,
accounts, files, servers and databases are synthetic/task-owned; no owner library
or operational database is inspected. Keep the retained rc.16/rc.17 and live gates.

rc.17 preserves the existing scenarios and adds supervisor/owner rejection for
every tool-writing endpoint, every base-user administrative API denial,
cross-role source overlap, built-in identity, serialized file writers, complete
file/group partitions, outside-source manifest/CSV/undo/verification and exact
writable-field counts. Fixtures are synthetic; no owner's library is opened.
The 168-row population regression proves `168 = 59 + 109`, where the 109 outside
rows include 39 moved files previously omitted from orphan counts.

Run the retained fixture/restart gate, native scope/route/logout acceptance,
and retained live gates:

```sh
PYTHONPATH=app/tests python -B -m browser_rc16
PYTHONPATH=app/tests python -B -m browser_rc17
PYTHONPATH=app/tests python -B -c 'from browser_rc16 import legacy_gate; legacy_gate()'
```

The fixture includes the database/picker/maintenance scenarios from
`frontend_rc17_database.mjs`. The independent Home, settings and library matrices
also have executable Node entrypoints:

```sh
export PLAYWRIGHT_ENTRY="$(python -B -c 'from pathlib import Path; import playwright; print(Path(playwright.__file__).parent / "driver/package/index.mjs")')"
TMPDIR=/tmp node app/tests/frontend_rc17_home.mjs
TWINCHECK_BROWSER_RUNTIME=/tmp TMPDIR=/tmp node app/tests/frontend_rc17_settings.mjs
TMPDIR=/tmp node app/tests/frontend_rc17_library.mjs
```

Keep the production CSP intact: native checks must not add `unsafe-eval`, inline
script permissions or a bypass. Route attacks return Home without rendering URL
text; base administrative routes show Not allowed. Logout is tested in both
themes with one direct login navigation, no document reload and immediate
Username focus. Shared Scope, private workflow steps, contextual detail/Back,
URL-restored filters/pagination/scroll, read-only foreign reviews, unclipped menus
and number/unit nonbreaking behavior are checked at the documented widths/themes.

rc.16 retains the existing scenarios and adds scope/disabled-action, canonical
Flagged, picker/test invalidation, camera/chart, normal-user row and System threshold
checks. The real-server gate warms the asset cache, restarts the synthetic instance
and signs in without F5, checking first-shell/header/menu geometry and strong
ETag/no-cache/304 responses for both accounts at every viewport/theme combination.

```sh
PYTHONPATH=app/tests python -B -m browser_rc16
```

Run this in the project virtualenv with host Playwright and Chromium installed;
these tools are not application/container dependencies. It owns and stops every
temporary HTTP/application server and uses generated accounts/libraries only.
Keep the existing live regression functions as additional publication gates.

rc.15 retains all scenarios and adds five dashboard regressions: exact unchanged
header/navigation/content geometry with the user overlay open, keyboard/dismissal
and focus restoration, ten-locale rendered Jobs plurals without adjacent repeated
words, library-versus-instance scope labels, role-specific source notices, corrected
needs-recheck counts and real empty Jobs counters. Single/15/40-year charts and
single-type donuts are bounded, scaled and readable, including zero categories;
Libraries Details with a long path remains inside its card. Contextual empty
messages, undated counts and large KPI number wrapping are also checked.
Run all 80 scenarios in Light/Dark at 1600/1280/900/375 px. Interactive embedded
fixtures run only the synthetic app, never regression scenarios during user input.
`runRc15Regressions(page, role)` adds native keyboard/mouse menu tests, both roles,
all ten dashboard locales, single/many-year scaling and complete 100% donut rings.
Retain `runLiveRegressions`, `runRc13Regressions` and `runRc14Regressions` in the
native publication gate. `test_i18n.py` checks every completion plural form;
`test_rc14.py` extends the all-library/private/no-source API regression.

rc.14 adds `test_rc14.py` for dashboard/target count scoping, current metadata subsets,
no-source availability, empty-plan rejection and admin-only per-user/all-user reset on both
engines. Reset tests compare every library file's SHA-256 before/after, preserve other users,
vault settings/preferences and retained history, reject wrong passwords/stale previews/active
jobs/non-admins, and verify scoped optional clears and the surviving Security Log event.
The rc.10 population test now asserts the requested current population (not its obsolete
historical mixed-scope total) and additionally checks each file subset's bound.

The DOM fixture retains all scenarios and adds dashboard geometry/ARIA/text alternatives,
empty states, compact header/menu navigation bounds, Database sub-tabs and reset wizard,
and connection outcomes. Former technical-header/Home-job assertions are updated for their
explicit replacements, with no scenario removed or skipped. Run all eight Light/Dark ×
1600/1280/900/375 combinations. `runRc14Regressions(page)` adds 30 dashboard navigations,
maximum one in-flight dashboard request, one refresh per 30 seconds, no polling after
navigation, safe per-user maintenance preview and health/home replies within two seconds.
It never executes a reset against a live owner library.

rc.9 adds SQLite/MariaDB fixtures in `test_rc9.py` for skip-only migration preservation,
re-analysis and historical duplicate links, Organize preview/confirmation, migration logging,
review populations, timezone catalogue and role-scoped log list/count/CSV export.
The browser fixture checks numeric 24-hour dates (rejecting AM/PM on every routed page),
skip/decision badge-filter-count agreement, timezone search, stay/next actions, sticky table
headers, checkbox alignment, log controls/empty states and compact analysis history.
Run both themes at 1600/1280/900/375 px; fixtures contain synthetic data only.

Serve `app/` locally with `python3 -B -m http.server 18767 --bind 127.0.0.1 --directory app`
and open `http://127.0.0.1:18767/tests/frontend.html` in a browser. The page runs
automated DOM/CSS regression checks against the real frontend modules with synthetic,
in-memory API responses only; every result must show `"passed": true`.
rc.10 extends this fixture with combobox ARIA and keyboard selection/restore, invalid free-text
protection, zero-event grouping, per-user/per-table pagination persistence, confirmation before
All above 1,000 (also during Jobs polling), dash/tooltip postponements, translated Report & Undo,
count wording, role-aware CSV counts/notes and shared population summaries. Export-button and
Job-input bottom bounding boxes must differ by at most 2 px at every matrix width.
Playwright checks should additionally use real keyboard, mouse and touch input and a full
reload to verify persistence; optional browser tooling must stay outside application dependencies.
`test_rc10.py` covers the matching API pagination/visibility/counts, UTC/local CSV columns
including daylight saving, current population identities, invalid timezone preservation and
readable singular/plural analysis events on SQLite and MariaDB.
The session-expiry regression overlaps system/job 401 responses while typing,
checks values, focus and caret, waits longer than the system refresh interval to
check that polling stops, and verifies failed login, successful login and a late
old-session response.
Stop the server afterwards. These browser checks supplement the Python suite.

rc.11 extends the same fixture to 52 scenarios, including focus/scroll-preserving Jobs
polling, closed searchable selects, role-specific catalogues, zero-result controls,
direct Metadata review, short placeholder measurements, fields-first preview layout,
Escape enlargement and database-independent sign-in banners. Run Light/Dark at
1600/1280/900/375 px. `test_rc11.py` covers legacy scan/duplicate log identity across
list/count/CSV, relative paths, admin `path_container`, descriptive filenames, initial
HTML theme precedence, instance security isolation/retention, unknown-account failures,
password resets, session expiry, role/group changes and lockouts.
Real-browser checks must preserve the production CSP, inspect the computed background
at DOMContentLoaded on login/reload/logout, open the native Jobs select through a refresh
cycle and choose 10/100/All, and exercise searchable-select keyboard/mouse/touch.
Use synthetic accounts/libraries only. Browser tools and their optional dependencies must
remain outside application dependencies; the fixture tests need no build step or Node.js project.

The required-password regression covers a new account and an admin reset,
including five preceding failed logins. It checks the single change-password
page, stopped polling, preserved values on wrong/weak passwords, in-place
recovery and continued responsiveness for health checks and another user.

rc.12 adds `test_rc12.py`: the exact 362-admin/357-private event fixture, explicit analysis
reasons versus global History counts, reusable/stale/discarded previews, execution-level stale
guards, scoped operation history with journaled global undo, per-sign-in banner dismissal,
30 concurrent reload/navigation requests and health/home responses below two seconds.
The browser fixture covers two Organize preview refresh cycles with a scrolled table and
retained select, History/Settings/Security Log naming, URL filters, clear example placeholders,
banner persistence/dismissal, timezone order, opaque headers, specific empty results and
double-submit prevention. Run the existing Light/Dark × 1600/1280/900/375 px matrix.
The rc.8/rc.9 old-plan tests now assert complete 409 stale-plan rejection, not partial execution;
all original private scope, decision, date and no-overwrite assertions remain.
`browser_live.mjs` exports `runLiveRegressions(page)` for a Playwright page signed in to an
isolated synthetic application with a fresh, scrollable Organize preview. It uses a real
native open select through two refresh cycles, performs 30 actual reloads/navigations,
requires `/health` and `/` below two seconds, and verifies F5/default navigation filters.
Run it at the same eight viewport/theme combinations; never point it at an owner's library.

The rc.6 regressions cover stale per-user records outside current source scope,
capture-date reading before keeper selection, the resumable five-stage library
analysis, duplicate date columns, readable metadata summaries, persistent
ExifTool process recovery and preview cache hit/invalidation/scope checks.

rc.13 adds `test_rc13.py` for validated, confirmed exclusion-list persistence, scanner-matched
name tests, unchanged file bytes and no job submission on SQLite/MariaDB. The catalogue test
requires all plural categories for every counted message and rejects a deliberately removed
form. The frontend fixture renders 0/1/2 in all ten languages and tests banner geometry/focus,
both dimension displays, exact History wording, missing/legacy-analysis states, compact
selects, immediate versus deferred filters on every applicable page, and exclusion dialogs.
Run Light/Dark × 1600/1280/900/375 px. `runRc13Regressions(page)` in `browser_live.mjs`
adds real keyboard focus, selector/date/Enter/Apply/F5/Clear tests and a server-validated
exclusion dialog with cancelled save. It requires the synthetic admin/pippo instance
described above; never use it on real libraries. Documentation tests request both health
endpoints and compare their exact response with the README instructions.
rc.7 also interrupts the library job in hash and capture-date batches, restarts
the job runner and verifies checkpoint resume plus `ANALYSIS_RESUMED`; concurrent
same-scope submissions are tested atomically on SQLite and MariaDB.

Theme checks exercise Auto/Light/Dark, the sun/moon button, whole-header palette
and active-section contrast (at least 4.5:1). An embedded synthetic app checks
actual reload/logout/login persistence and authenticated preference precedence.
Alternating synthetic Dark/Light users in the same browser verifies that logout
remembers the last authenticated user, including a first visit with no history.
Menu-icon checks cover inline SVG, decorative accessibility, visible labels,
translated accessible names/tooltips, inherited contrast and viewport bounds.
For live system-preference changes, `frontend.html?interactive` leaves the
synthetic app running and persists its synthetic user theme/session in local
storage. No real credentials are used.
