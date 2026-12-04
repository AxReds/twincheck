# Application

Python backend (`backend/`), offline web frontend (`frontend/`), tests (`tests/`) and tools
(`tools/`). Deployment parameters are in [`../docker/README.md`](../docker/README.md) (container)
and [`backend/README.md`](backend/README.md) (all environment variables read by the code).

| Folder | Content |
|--------|---------|
| [`backend/`](backend/README.md) | package `twincheck`: web server, jobs, database layer, encryption |
| [`frontend/`](frontend/README.md) | HTML/JS/CSS served by the backend, logo, translations |
| [`frontend/locales/`](frontend/locales/README.md) | `<code>.json` translation files |
| [`tests/`](tests/README.md) | test-suite (`python3 -B -m unittest discover -s app/tests`) |
| `tools/check_locales.py` | translation checker (also used by CI) |
| `tools/make_pseudo_locale.py` | generates a long pseudo-language to test layouts |

## Synthetic Library for Pause/Resume Tests

The image includes `make_test_library`, implemented by
`python3 -B -m twincheck.tools.make_test_library`. It uses the bundled ffmpeg and
real ExifTool, needs no packages, Internet, vault access or root, and creates only
synthetic JPEGs. Use a new folder that has never been assigned to a real library.

On the Raspberry Pi in **Portainer → Containers → twincheck → Console**:

1. Select `/bin/sh`, leave the User override blank so the container's configured
   non-root user is retained, and press **Connect**. Do not select root.
2. Run `id -u`; it must not print `0`.
3. Run:

   ```sh
   make_test_library --out /data/rc19-pause-8000 --count 8000 --duplicates 10 --seed 1
   ```

The equivalent host command (uses the container's own configured user, without
`--user root`) is:

```sh
docker exec -it twincheck make_test_library --out /data/rc19-pause-8000 --count 8000 --duplicates 10 --seed 1
```

Replace `twincheck` only if you changed the container name. The module equivalent is:

```sh
docker exec -it twincheck python3 -B -m twincheck.tools.make_test_library --out /data/rc19-pause-8000 --count 8000 --duplicates 10 --seed 1
```

The parent must already exist inside `/data`; `/data` itself, outside paths,
symlinks and existing nonempty destinations are refused. Existing files are never
overwritten or removed. Interrupted output is left in place; retry with a new
folder. The same seed/count/percentage reproduces relative paths and JPEG bytes
in a different new folder; rerunning against a populated folder safely refuses.
Defaults are `--duplicates 10` (percent) and `--seed 1`. Folders hold at most 500
files. Progress and the final unique/duplicate counts are printed. Colours,
dimensions, EXIF dates and camera models vary; a same-name/different-content pair
is included when at least two unique originals are requested. Exact duplicates
are written only after EXIF completion so they are byte-identical.

After generation, sign in as **admin**, use Settings → Users → pippo → Edit →
Add Source Folder to assign `/data/rc19-pause-8000`, then Save. Log out and sign in
as **pippo**, open Analyze, choose that source and start Analyze Library. Pause
while running, record phase/progress/job number, then Resume and check completion
without duplicate records. For restart testing, pause another run, restart only
the test container, sign in again as pippo and resume the same paused job; a
deliberately paused job must not start itself on restart. Do not test this on
production files. The normal CI suite generates and decodes 50 real JPEGs, checks
EXIF, exact duplicate counts, deterministic bytes and refusal safety; a separate
1,001-file case checks the folder limit.

## Where data lives

| Data | Where | Protection |
|------|-------|-----------|
| accounts, roles, groups, sources, password hashes (scrypt), per-user language/theme, settings, MariaDB credentials, instance security activity and admin audit log | `/state/vault.enc` | AES-256-GCM, key from `APP_MASTER_KEY` (HKDF; scrypt for passphrases), decrypted only in memory |
| index, hashes, duplicates, jobs, checkpoints, execution log, move journal, manifest, metadata before/after, review decisions | operational database (SQLite in `/state` or MariaDB) | no credentials, no user names (only stable user ids); encrypt the disk/volume for encryption at rest |
| generated/transcoded previews | `/state/cache/previews/<user id>/` | deletable at any time; scope-checked before use |

Browser-compatible originals are served directly, without creating a disk-cache entry.
Only generated JPEG/H.264 previews use the directory above, bounded by `PREVIEW_CACHE_MAX_MB`
and invalidated by source identity/size/mtime. The browser also keeps preview promises and
blob ObjectURLs in memory and prefetches the next item; these are not files in `/state`.
Codec probing is cached in process memory. ExifTool/ffmpeg working files use `/tmp`.
Therefore `/state/cache` can intentionally stay empty after viewing many compatible originals;
this is not evidence that preview caching failed.

## Library analysis pipeline

The reserved extra-copy folder is always `_Duplicates_`, at each source root,
with the original relative path mirrored inside it. Destination is Organize-only.
New duplicate collisions use ` (2)`, ` (3)`, etc. before the extension, considering
companions too. Analysis, metadata, deduplication and organizing exclude that tree.
Legacy `Duplicates`/configured duplicate trees are not renamed or reorganized.
Their old manifest/journal paths remain valid for Verify and Undo. Existing vault
folder-name values are preserved for historical exclusion, not used for new moves;
the reserved new name cannot be changed in Settings. No migration is needed.

### Move Cost Estimates

Source/Destination comparisons use `st_dev` on the selected folder or nearest
existing destination ancestor. A different device requires an explicit checkbox
before saving, checked again server-side; changing Destination clears it.
Acknowledgment is saved with the assignment in the encrypted vault, not a schema
change. Moves still use the journal's copy, SHA-256 verification and only then
source removal across devices, never an unverified delete or an overwrite.

The existing `/proc/self/mountinfo` parser selects the longest matching mount.
NFS/NFS4, CIFS/SMB3/SMBFS, SSHFS/FUSE.*, 9p, Ceph, AFS, GlusterFS and DAVFS are
marked as network disks in Libraries and move previews. Bind/multiple mounts
remain distinguished by device IDs rather than by a guessed path prefix.
The preview estimate uses indexed primary-file count/size: local same-device
0.003 seconds/file; network same-device 0.05 seconds/file; cross-device
0.1 seconds/file plus twice the indexed bytes divided by 100 MiB/s locally or
20 MiB/s on a network. Round up, minimum one second. This models copy plus
verification, not a benchmark. Companion/unindexed bytes, competing load and
network conditions can add time. The UI explicitly calls it an estimate.

### Independent Tools and Organize Rules

Analyze reads/indexes/fingerprints without changing files. Duplicates only moves
extra copies into the per-source `_Duplicates_` tree and leaves each keeper alone.
Metadata writes missing reliable dates/camera data without moving files.
Organize is independent of both: after analysis, it uses chosen reliable or
owner-confirmed dates for zero-padded `YYYY/MM/DD` paths inside Destination.
It can organize files still marked as extra duplicates; use Duplicates first if
you do not want them sorted. Files with no usable chosen date are explicitly
skipped and left in place; the legacy no-date-folder setting is retained in the
vault for compatibility but no longer used for new organization. Empty old
directories are never removed. Reserved new and legacy duplicate trees remain
untouched. Every move is previewed, confirmed, journaled and undoable.

Home has four unnumbered tool explanations with Required first/Independent tags,
a suggested ordering tip (not a prerequisite), and four safety facts. Duplicates
and Organize show actual source/destination paths, closed before/after folder
examples and purpose-specific preview headings without hiding row status/errors.
The owner-approval issue remains open for evaluation after real use.

`analyze_library` is a read-only, auto-resuming job started from the Analyze page. It runs the
existing components in this order:

1. scan the selected source;
2. hash changed or new files by size + SHA-256, reusing unchanged hashes;
3. read capture dates with ExifTool, reusing valid stored metadata for unchanged files;
4. build exact duplicate groups by byte comparison and choose the keeper only after every candidate
   has capture-date data or a confirmed unknown result;
5. compute metadata fills, conflicts and review items.

The job stores a separate checkpoint for every completed phase/batch. After interruption it resumes
from the last checkpoint; it never moves, writes metadata or organizes files. Those actions remain
separate plan-and-confirm jobs and revalidate the file immediately before execution.

The log records one `ANALYSIS_PHASE_STARTED` and one `ANALYSIS_PHASE_COMPLETED` per phase,
including on resume. Completion parameters contain scan found/new/changed/unchanged/removed,
hash candidates/hashed/unreadable, capture dates read/unknown, duplicate groups/files and
metadata analysed/proposed-completion/review counts (`fills` remains the API/checkpoint key). It also records
`ANALYSIS_RESUMED` (phase and checkpoint position). These are English-only operational event codes.
The UI displays the phase name, `n/5`, and one overall progress value.

Base-user pipeline results and all stored historical results are filtered through the current
assigned source/destination paths, not only `owner_id`. The same check is applied while reading
duplicates, metadata, reviews, plans, logs, exports, previews, report data and cache entries.

## Supervisor Ownership and Scope (rc.18)

First setup creates the built-in `admin` account with a locked username; that
case-insensitive name is reserved for it. Existing built-in names are preserved.
The account cannot be renamed, deleted or deactivated. The console reset resolves
the built-in identity, including legacy names; an explicit `--user` can identify
only that account. Other password resets belong in the Users UI.

Administrative read/export visibility is separate from file-changing authority.
Analyze, preview, confirmation, keeper changes, review decisions, reopen and job
controls cannot change another owner's files (HTTP 403). Background execution
revalidates assignments too. Sources/destinations cannot overlap between any
roles. Same-owner file writers are serialized with a visible waiting reason.

The shared per-account Scope is All Sources by default or My Sources for
administrators; base users never get the control or all-library APIs. It persists
across library pages and browser sessions. Scoped navigation counters replace the
step bar. The incomplete global-analysis API is unavailable.

Current Database and reset/orphan previews report whole-index, inside-source and
outside-source partitions for files and duplicate groups. The identity
`total = inside_sources + outside_sources` includes moved and missing index rows.
An unreadable count from a past analysis is distinct from the current indexed
population; the metadata information text explains both.

History keeps administrative access to journaled operations outside assignments,
even after index cleanup. Only the built-in admin may preview and confirm undo of
those outside-source moves. Per-operation undo rejects later dependent operations
and rechecks expected content/metadata before restoration. Normal users remain
restricted to their current assigned paths.

Manifest CSV follows the same Scope and population as History. Its columns are
`id, job_id, file_id, action, original_path, new_path, sha256_before, sha256_after,
metadata_before, metadata_after, created_at, undone_at, user`; administrators also
receive `original_path_container, new_path_container`. The standard paths remain
library-relative; the additional columns contain full container paths.

No schema migration is added: version 6 remains current. Optional `HOST_LABEL`
defaults to an empty setting, and the UI falls back to the container hostname.
No application Internet access, runtime dependency or container privilege is added.

## Asset, Preference and Feedback Rules (rc.19)

The HTML shell always revalidates (`Cache-Control: no-cache`, strong ETag and
`Vary: Cookie`). The server adds `?v=<SHA-256(VERSION)[:16]>` to every local JS,
CSS and SVG reference, including transitive ES-module imports, favicon and login
assets. The opaque token changes on every version change without exposing a hidden
login version. A matching versioned asset uses
`public, max-age=31536000, immutable`; unversioned/obsolete assets use `no-cache`.
Reconciliation applies style changes through CSSOM, never `style` attributes.
CSP remains `script-src 'self'; style-src 'self'`, without eval or inline allowances.
COOP is HTTPS-only, with forwarding accepted only from `TRUSTED_PROXIES`.

The encrypted vault's per-user `preferences` map stores Scope, table sizes, applied
filters and dismissed hints. `/api/me/preferences` accepts only validated preference
keys/values; accounts cannot edit one another's preferences. Browser storage is a
mirror, not the only copy. An explicit pre-login theme choice is applied immediately
and persisted by login; without a new choice the account's stored theme is restored.
Logout preserves the current theme on the login screen.

Field validation is shared across setup, login, users, review, archive and maintenance
flows. Blur validates a non-empty field; empty blur is quiet. Typing can only remove
an existing error once valid, never introduce one. Submit validates all controls and
focuses the first error. Errors have a shared light-red fill, normal border, warning
icon/text and `aria-describedby`; the standard blue focus ring remains visible.
Forced-colour modes additionally use a thick system-colour border.
Wrong-password responses clear that password field and retain its error through
typing/blur until a successful submit. Typed confirmations require an
exact, case-sensitive token and explain why Confirm is disabled.

In rc.20 rejected non-secret values (including username uniqueness) clear their
server error immediately when edited and revalidate on blur. Only passwords keep
server errors while retyping. A visible password checklist owns local failed rules,
without repeating them below the field. Shared warning icons are filled 16px SVGs
with theme-aware amber fill and a dark exclamation mark, not font-dependent glyphs.
New User belongs at the right of the Users filter row, above the table.

Home Scope captions identify only scope-dependent cards, not Users or System.
Reserved header notes occupy one small-control line (two on narrow screens);
small note/header actions share row-button metrics. Libraries Details restores
its closed row base height. Disclosure titles are statements, not questions.
Security Log displays browser-local times and converts local date-filter bounds
to UTC instants (including daylight saving) for the API. CSV contains ISO-8601
UTC `Z` values in `time_utc`, not a misleading library-timezone companion column.
The former "Trial" text was only a leftover label for vault-backed, database-
independent security activity; there is no trial/expiry behavior behind it.

All tables share compact, vertically centered cells and standard small row actions.
At 640px and below they become labeled cards without breaking ordinary words.
Path components may wrap at slashes; full source paths retain their tooltips.
The shared list-gap token separates filters/actions and lists and keeps Add Source
Folder away from its table. Jobs defaults to All, displays counts computed before
status/paging but after ownership/type filters, and explains inactive Clear Filters.
Job preview links are secondary outline actions. The compact Jobs-table redesign
is deferred until after 1.0.1; rc.20 retains the current job cards.

Analyze displays the actual selected container path with middle ellipsis and a
tooltip, not the source label. Unreadable analysis/metadata results name sample
files and link to Diagnostics on a separate normal-size permissions-help line.
Metadata has explicit table headings and keeps its final message, secondary Open
Preview and primary Preview Writing together before the explanatory disclosure.
Missing previews and unwritable fields give separate disabled-action reasons.

Dialog/wizard actions follow DOM and visual order: primary, Back when present,
Cancel. Unavailable primary actions use `aria-disabled`, never HTML `disabled`,
so Tab from the last field reaches the primary action. Enter/click/Space on an
unavailable action validates fields without starting work. Enter in a field uses
the same submit path. Destructive dialogs focus the first field on opening;
Escape cancels. Back retains previous-step choices and clears confirmation secrets.

General notifications use filled bottom-right cards with icon, bold title and Close.
At most three are stacked, oldest first out. Success and information last seven seconds,
with a visible countdown paused while hovered or focused; warnings/errors remain until closed. Status announcements are
polite, errors assertive, and reduced-motion preferences disable animations.
Buttons use primary, secondary, danger or icon intent; danger is outlined except
for the final destructive confirmation, and disabled controls explain their reason.

The shared notifications module owns toasts and the compact inline-note component.
Page-state notes live in the reserved page-header row beside Scope/title, including
missing sources/analysis, stale results and maintenance locks. They never shift content.
Last sign-in is an information toast, or a persistent warning with a Security Log/Details
link when attempts failed; the user menu always retains the previous sign-in details.
Field errors, dialog/wizard messages, card/table empty states, row states, picker
selection and field help remain contextual. Unexpected modal errors stay next to
the dialog buttons rather than appearing behind the dialog.

## Users and Shared Path Picker (rc.19)

In rc.20 all Copy actions use one shared component: Clipboard API, then a
temporary read-only textarea and `execCommand('copy')`, including on plain HTTP
LAN addresses. The buffer is removed and Copy regains focus. If neither mechanism
succeeds, the visible text is selected with a Ctrl+C hint; success is never claimed.
The success notification lasts seven seconds, the button receipt two seconds.

Export and Download Export First always encrypt the archive. The passphrase
(at least 12 matching characters) is not saved and is required on import.
Generate uses unbiased `crypto.getRandomValues` sampling for 24 characters without
`0/O/1/l/I`, displayed in groups of four; both fields are filled and revealed.
Reset Back keeps choices; Cancel returns to the first step with those same choices.
Only RESET and the administrator password are discarded. Changing user resets
the optional choices; a fresh page starts empty. Orphan cleanup has no scope
choices and discards its confirmation password on Back/Cancel. Export/import/
migration confirmation dialogs retain their underlying form on cancellation.

New User reports spaces, the first disallowed character, and the 3/40-character
limits directly below Username, before its help. Empty optional passwords show
neutral generation guidance; password rules appear only after typing. Setup and
Change My Password use the same checklist without green checks on empty input.
Temporary Password is a receipt, not a cancellable operation: Copy plus Close,
no Cancel/Escape/outside dismissal. The labeled read-only field is monospace;
generated credentials exclude `0`, `O`, `1`, `l`, `I`. Clipboard-unavailable/denied
contexts try the shared textarea fallback before selecting text with Ctrl+C guidance.

All path contexts use the shared picker. Folder mode has Up/breadcrumbs, unchecked
Show Files, Name/Modified/Used By/chevron columns, line icons and roving listbox
keyboard focus. Click selects; double-click/chevron/Enter/Right opens; Left/Backspace
goes up; arrows move. No selected row means the current folder, including an empty
one; clicking blank list space returns to it. `/data` itself remains prohibited.
The server returns current-folder and per-row ownership conflicts (same, inside,
contains) with one lock/username badge format and precise translated reasons.
Selection and source-assignment APIs recheck those same source/destination rules;
the client never decides ownership from a cached users list. Editing an owner
permits that owner's existing assignments. Source paths remain single-line,
middle-ellipsized, with full-path tooltips.

Existing-file database/archive modes retain purpose-specific extension and root
allowlists; new-file modes require an unused file name. Database selection remains
limited to files directly in `/state`. File modes show selectable purpose-allowed
files; folder-mode files are always unselectable. All modes preserve traversal,
symlink-escape, recovery-mode and role checks.

rc.20 source rows show destinations as text with a dedicated Destination button
and an X to use the source again. Users has separate Source Folders/Destination
columns. Label is useful and stays: `access.areas` feeds it to `/api/sources`,
the Analyze/Organize Source selectors and Home Libraries. Its heading explains
those uses. No schema or stored-label change is made. Destination is used for
Organize only; previously duplicate targets were also rooted there, now they are
rooted in each source. Picker selection uses soft-white `#e6edf3` on `#1a5fd0`;
unselected colours are unchanged. Empty folders differ from files-only folders,
with a translated count and Show Files action.

### rc.20 Control, Copy and Wizard Inventory

One canonical spacing value (`--gap`, through action/list aliases) separates
button rows and lists. Small text actions use the same 36px minimum height and
0.9rem font, including note/header, table, Generate and Copy controls. Icon
geometry is unchanged. Text actions have no decorative icons; navigation and
icon-only controls retain theirs.

| Page / area | rc.20 result |
|---|---|
| Login, Setup, My Settings | Shared primary/secondary sizing; local password failures only in the checklist, persistent server errors without duplicate rules; Setup Back retains database fields/type and the chosen new password |
| Home | No redundant Show All Sources; source assignment aligns with Scope; only scoped cards have Scope captions; one-line notes, standard note actions, stable Libraries close height and shared warning SVG |
| Analyze | Source/Change Folder spacing, actual middle-ellipsized path, separate normal-size named unreadable-file line |
| Duplicates | One primary preview action, outline CSV, standard gaps; independent-tool help, actual reserved paths and before/after tree |
| Metadata / Review | Compact centered labeled tables; visible headings, status retained, standard row actions; final message/Open Preview/Preview Writing together, outline Open and one primary Write; text-only List |
| Organize / move previews | Independent-tool explanation, actual Destination and disk notes; purpose-specific three-column move tables retain status/errors; one primary confirmation |
| History & Undo | Current/outside-source tables share centered cells, row-button sizing, filters/list gaps and mobile cards; undo/CSV/Open remain secondary |
| Jobs | All default and counted options; inactive Clear Filters explains itself; Open Preview is secondary; current cards retained (P130 deferred) |
| Diagnostics / Security Log | Compact centered/mobile tables, outline exports and shared filter gaps; Security filters/times are browser-local, CSV is UTC |
| Users / Edit User | New User on the filter row; separate source/destination columns, destination text/chooser/reset, retained Label help, centered row controls and a standard gap above Add Source Folder |
| Groups / exclusions | Shared tables/gaps and unchanged pencil/trash geometry; group/pattern uniqueness clears on edit and rechecks on blur; text-only New actions |
| Database / Maintenance | Shared tabs/tables/action sizing; reset and orphan Back/Cancel rules, retained scope/options, Done/Home completion row |
| Export & Migration | Shared encrypted-passphrase Generate/Copy fields; consistent previews, outline secondary actions, primary Start with a reason when unavailable |
| Security / picker | Existing security workflow retained with shared controls; picker has soft-white selected text/icons, labeled mobile rows, explicit empty/hidden-file states and explained unavailable choices |

Copy actions are exhaustively: Temporary Password, Export & Migration passphrase,
and Download Export First passphrase. All three use `components.copyControl`;
there is no page-local clipboard implementation.

Multi-step inventory:
- Reset Analysis Data: Back keeps user/options, Cancel returns to the first step
  with those choices, and RESET/password are discarded. A different user clears
  optional choices; a fresh page starts empty. Done retains the selection.
- Orphan cleanup: Back/Cancel returns to its start, discards the password, and
  does not alter the reset wizard's selected user/options.
- First-run Setup: Back retains token, database type/fields, migration choice and
  the chosen new-account password. Mandatory initial setup has no Cancel exit.
- Switch Database / reconnect: confirmation Cancel leaves the tested target,
  form and disk-check choice in place; editing a target invalidates its test.
- Export, Import and direct Migration: confirmation Cancel leaves the underlying
  form/preview/mode intact. Download Export First also retains its reset preview.
- Shared folder/file pickers: Cancel leaves the calling form/selection unchanged.
  New/Edit User and review confirmations are dialogs, not separate wizard state.
- Master-key rotation is an introductory confirmation followed by a security
  receipt/final commit, with no user/scope choices; its existing behavior is unchanged.

Schema remains **6**, with **no migration**. SQLite and authenticated task-owned
MariaDB gates exercise the same portable queries and new rules.

### rc.19 Message and Confirmation Inventory

| Component / page | Previous placement → current placement |
|---|---|
| `dom.js`, all forms | Local validation helpers → shared field-error slot, warning text, red fill/blue focus and persistent server feedback; hints stay tied to fields |
| `notifications.js`, all pages | Toast implementation in `dom.js` → one shared notification stack; 7-second success/info, persistent warning/error, countdown and pause |
| `app.js`, all authenticated pages | Top sign-in banner → toast plus permanent user-menu details; database availability → header note; route/bootstrap errors → error toast |
| `dashboard.js`, Home | Analysis/source banners above cards → reserved Scope-row note; chart/library/system data explanations remain in their card; long guide stays collapsible |
| `views/tool.js`, Analyze | Analysis/source banners → header note; selected-folder/choose-folder help remains beside selection; execution feedback → one job card |
| `views/tool.js`, Duplicates/Metadata | Stale/results/no-source/not-analysed banners → header note; empty results remain in their list; keeper/completion explanations stay collapsible |
| `views/tool.js`, Organize/Plans | Analysis/source banners → header note; saved-preview/stale-record state remains in its preview record; long organization rules → disclosure; job feedback → job card |
| `views/tool.js`, History/Jobs/Logs | Missing/data summaries stay with their records; scope/visibility state → header note; undo/verify/job-number explanations → disclosures; unreadable-file help stays in its row |
| `views/tool.js`, Change Password/Security Log | Required-change notice → header note; password/server errors stay under fields; export/count/security-trial help stays with its control |
| `views/admin.js`, Settings/Database | HTTP/recovery/migration banners → header note; timezone, connection-test and same-database results remain next to the relevant field/wizard; key-rotation receipt stays in its confirmation area |
| `maintenance.js`, Reset/Orphans | Competing-wizard warnings → header note; preview/history/export/confirmation/completion/error messages remain in their wizard/dialog; progress → one shared maintenance job card |
| `views/transfer.js`, Export/Import/Migration | Preview warnings/errors remain in the wizard, password failures under fields, unexpected wizard errors by its buttons; job table → one shared job card; archive list refreshes on completion |
| `views/setup.js`, Setup | Token/password/DB errors and summary warnings remain in their wizard step; unexpected errors stay in its feedback slot |
| `views/login.js`, Login | Credential failures stay under Password; language/theme/help remain in the authentication card |
| `views/review.js`, Review | Queue-level analysis notices → header note; empty states, media failures, date/recheck/UTC/proposal/ownership explanations remain beside that record/control |
| `picker.js`, every path choice | Browser banners/selection → labeled picker status and inline field/dialog error slot; ownership reasons stay in status and lock badge tooltip |
| `exclusions.js`, Settings | Add/edit errors → shared field slot; match results stay in the edit dialog; live count stays with Search |
| `database-inventory.js`, `system.js` | Count/storage/cgroup explanations remain attached to their table/card, not promoted to notifications |

The old page banner/notice CSS and sign-in banner component are removed.
Context-specific text is not converted into a toast merely to hide it.
Closed-card geometry measures both authorized Scope snapshots. Those bounded,
database-only reads are serialized across Home view lifetimes; an in-flight
snapshot finishes before the next view starts one, while stale/queued views never
render. Current Scope still refreshes once per 30 seconds; navigation stops polling.

All shared confirmation dialogs now use primary-first DOM/visual order:
New/Edit User, Delete User, Reset Password, Temporary Password (Close only),
New/Edit/Delete Group, exclusion edit/remove/restore/staged save, database
switch/migration/reconnect, export/import/migration start/resume/purge/archive
removal, plan/apply and Undo confirmation, proposal/unsaved-edit confirmation,
key rotation and large-table confirmation. Reset and Orphan inline wizards,
Setup steps and all picker contexts use the same keyboard rules. Removing an
unsaved source row remains a staged edit, committed only by the user's Save.

The secondary-button audit covers Duplicates CSV, saved Organize preview Open,
History manifest CSV and operation Open, Diagnostics filtered/all CSV, Security
Log filtered/all CSV and archive Download. All now share secondary blue-outline
intent; action-row labels use matching fonts/heights, including narrow layouts.
Theme/user-menu triggers, tabs and icon-only edit/remove controls intentionally
retain their respective navigation/icon treatments.

`GET /api/counters` computes database-only scoped snapshots: undecided duplicate
groups, distinct metadata files to review, a valid unapplied Organize preview and
running jobs. Zero is hidden, values above 999 render as `999+` with the full accessible
sentence, and badges stay absent before analysis. During analysis the previous
snapshot is retained. Navigation, scope/actions, job completion, visible 60-second
polling and regaining focus refresh counters; hidden tabs do not poll.
The existing progress channel also refreshes Home, Last Verification and maintenance
partitions. Scope changes discard stale responses and retain Home disclosures.

Job IDs are the global database sequence, not a per-user count. Cards and details
use `Job #N · Kind`, with the reset target's readable username where applicable.
Only Jobs holds full history; other job sections select one running job or the latest
finished job and provide a filtered All Jobs link and remaining count.

Verify includes current assigned sources and their manifest-resolved destinations,
excluding unrelated orphan index rows. Each checked file contributes exactly once:
OK (matches indexed content), Moved (matching manifest destination), Missing (no file)
or Changed (content differs). `checked = ok + moved + missing + changed` and
`mismatches = missing + changed`; the same breakdown appears live in History.
Verification results/checkpoints additionally retain Scope and counts by stable owner
ID, never account names. The API resolves display names when reading results.
Result summaries and job cards explicitly show the checked file count and actual
Scope, including per-user counts for All Sources. My Sources without assigned
folders has an explained disabled Verify action; direct API submission is rejected.
Verification does not require existing move/metadata manifests.

History totals appear once above filters. Section headings add their own operation/
file counts only when both current and outside-source sections are present.
CSV/Open and other secondary links use the shared button intent and row sizing.
One sticky shell container holds the top bar followed by tabs; a ResizeObserver
sets the scroll-padding height through CSP-safe CSSOM, including wrapped mobile tabs.
Review sticky controls use the same measured offset.

## Times and CSV

The admin-only **Library timezone** setting in Settings → General is stored in the
encrypted vault. It accepts an IANA name, defaults to `TZ` when set, otherwise `UTC` with a
visible recommendation to configure it; it is optional (example: `Europe/Rome`).
Organizing dates are local wall-clock values in that timezone. File-system mtime proposals
are converted from UTC; offset EXIF values are converted for organizing only, preserving
the original metadata; timezone-free EXIF and manual choices are never shifted.
Each new review decision stores its source and applied timezone, including per-field
provenance. Editing unrelated fields preserves the selected date's provenance; editing
the date itself records a manual choice. Schema migration 4 adds these columns to version 1–3 databases and flags
unapplied ambiguous historical dates as **needs re-check**, without changing their values.
Mtime-matching choices are always flagged, even if they look manual. Unambiguous metadata
choices and already organized/applied decisions remain untouched. Organize skips flagged
files (including at confirmation) until the owner explicitly confirms or changes the date.
One `DECISIONS_FLAGGED_FOR_RECHECK` event summarizes the migration.

| Vault setting | Description | Default | Required | Example |
|---------------|-------------|---------|----------|---------|
| `library_timezone` / Library timezone | IANA timezone for organizing dates; admin-only, recorded as `SETTING_CHANGED`. | `TZ`, otherwise `UTC` with an admin notice | no | `Europe/Rome` |
| `show_version_on_login` / Show version on login page | Admin-only ON/OFF footer; OFF omits the version from public bootstrap. Same `VERSION` source as the authenticated header. | `true` (ON) | no | `false` (OFF) |

These values live in the encrypted vault, not the operational database. Only `TZ` is an
environment parameter; the login-version switch is intentionally not one.

Schema migration 5 separates `files.file_changed_at`, inode and device from ordinary
record updates. The stale-analysis check compares current scoped paths, sizes, mtimes
and inode/device against the index, including new and removed files. Saving a review
decision or logging a per-file read warning does not invalidate a completed analysis.
Only a newer paused/interrupted analysis in the exact accessible scope makes it incomplete;
an older paused job cannot invalidate a later completed run. Duplicates and Metadata display
the latest accessible library run, not later standalone compatibility jobs. Review totals are
computed live across status filters: total = pending + decided, and needs re-check is a subset
of pending. Automatic-fill and manually saved-field write previews are offered only when
there are actual values to write.

Operational instants are stored and serialized as ISO 8601 UTC values ending in `Z`. The browser
renders job, log, file-system, report and manifest instants in its local timezone. EXIF capture
dates without a timezone are local wall-clock values and are rendered without conversion. A capture
offset, when present, is returned and displayed with the date.

Duplicate CSV columns are `group_id, sha256, size, role, file_id, path, exif_date,
filesystem_date`. `filesystem_date` is UTC ISO 8601 with `Z`; `exif_date` remains as stored and
contains an explicit offset only when the file supplied one. Other CSV exports use the same rule
for instant columns.

Log CSV columns are `time_utc, time_local, level, event, message, job_id, user`.
All roles see library-relative paths in the UI and the `path`/message columns, independent
of source labels. Administrative CSV exports additionally include `path_container`:
one container path for duplicates, a JSON array of event paths for Logs (empty when absent).
Base-user CSV never includes container paths. Events without an owner are labelled `system`.
Exports use descriptive `twincheck-logs-filtered[-<user>][-job<N>]-YYYYMMDD-HHMM.csv`,
`twincheck-logs-all-YYYYMMDD-HHMM.csv`, `twincheck-duplicates-own|global-YYYYMMDD-HHMM.csv`
and `twincheck-manifest-YYYYMMDD-HHMM.csv` filenames, in the library timezone (24-hour).
`time_utc` is ISO 8601 UTC ending in `Z`. `time_local` is numeric
`YYYY-MM-DD hh:mm:ss±hh:mm` (24-hour) in the configured library timezone, with the
offset for that instant, including daylight saving. Messages remain English.
`scope=filtered` applies the current Event code, Level, Job and administrative User filters;
`scope=all` ignores those filters, but never bypasses role or source visibility.
The list returns both filtered `total` and accessible `all_total`, using the same scope as CSV.

Review items, Logs, Duplicates and Jobs accept `limit=10|50|100|all` and `offset`.
The UI defaults to 50 and remembers a separate choice for each user id and table in
the encrypted vault, with browser local storage as a mirror (no SQL preferences table).
Choosing All for more than 1,000 rows requires confirmation before the full request,
including on a later visit. Other paginated endpoints retain their existing bounds.

Metadata and Review items share a live population summary from the same canonical review
rows as their lists. Queue items satisfy `total = pending + decided`; several reasons can
refer to one file. Current files satisfy `current = reliable + review_files + other`:
`reliable` counts dated files outside the review queue, `review_files` counts distinct files
with review items, and `other` is the remainder. All displayed analysed/unreadable/reliable counts cover the same current assigned folders and exclude missing or
moved-duplicate files. Unreadable analysis files can also have review items, so that diagnostic
count is not an additional disjoint category. No stored decisions are changed.

## Home dashboard (rc.14, hotfixed in rc.15)

`GET /api/dashboard` is authenticated. It aggregates the current index and existing
job/manifest records, plus bounded system/volume metrics, without traversing the library
or reading media bytes. The UI refreshes no more often than every 30 seconds, pauses when
hidden and aborts reads on navigation. Base users are owner- and current-path-scoped;
administrative results explicitly use all libraries. Duplicates and Metadata links carry
`scope=all`, and preview links select planned rows. Camera make/model are read from the
already-stored metadata JSON, so no camera column or schema migration is needed.
Preview readiness uses an indexed-input fingerprint; opening or executing the plan still
performs the full authoritative disk check. Saved rc.13 previews must be recomputed once.

rc.15 has no schema migration from rc.14. All-library admin Home shows no-source
guidance only when the entire instance has no sources; private tool notices remain
per-user. Users/System have no library-scope label. Metadata flagged is the
needs-recheck subset. Jobs shows actual zero counters even without analysis.
Other empty cards explain absent assignments/operations/camera tags/dates rather
than incorrectly asking for analysis; undated counts remain visible. Large KPI
numbers wrap inside their cards.
The user menu is an absolute, viewport-bounded overlay, with no header/navigation
movement; keyboard, dismissal and focus restoration are tested. Year charts have
a fixed height, maximum-based y-axis and readable scrollable labels. Single-type
donuts render a full ring and 100% legend. All chart text is localized.

## Database recovery and file selection (rc.16)

The encrypted vault records the current Database ID and a connection generation.
Legacy vaults acquire the ID only after a successful configured-database inspection.
A missing configured SQLite file is never silently replaced with an empty database.
Startup connection failures expose admin-only recovery; authentication and console
password reset use the existing vault-held scrypt hashes, independently of SQL.
Wrong/missing master keys remain fatal, not recovery credentials.

Database checks use read-only inspection connections. The explicit writable probe
rolls back its transaction. Locate/Edit Connection tests are bound to the session,
exact effective parameters and current Database ID; different IDs require Switch.
The browser sends the current database namespace so requests from an old page cannot
operate on reused record IDs after switching or reconnecting. Legacy API clients
without that header retain their existing explicit-confirmation behavior.

Server-side picker purposes restrict library folders to DATA_DIR (`/data` in the
container), SQLite files and archives to STATE_DIR (`/state`). Non-admin browsing
never lists other users' folders. Every selection is confined and type-checked again;
new-file selection validates a basename and refuses an existing target. Browse/stat
operations do not read media bytes or create files. Client-side upload remains the
secondary way to bring an archive from outside the container into state.

`access.library_filter` is the shared current-source predicate for aggregates,
duplicate members, metadata/reviews and planning. Prefixes are case-sensitive on
both engines. Assigned source paths and owner IDs must agree; destination/duplicate
trees do not become analysis sources. Administrator folder analysis resolves the
assigned owner rather than creating administrator-owned orphan records.
Maintenance orphan cleanup is previewed, fingerprint-checked and exclusive. It
removes index/hash/review/plan analysis rows only, preserves valid current duplicate
groups and detaches retained undo records from deleted index references. No `/data`
file is opened or changed by cleanup. Schema remains 6, with no migration.

The admin-only System snapshot is embedded in the existing dashboard response and
available through `GET /api/admin/system`; base users receive 403 and the legacy
header endpoint returns only their job/database/disks data. CPU load/process samples,
host/container memory and uptime use proc/cgroup sources; storage uses statvfs.
No temperature, networking, update checks, privileges or external calls are added.

## Reset analysis data (admin only)

Before using this destructive **database-record** operation, stop the container and back
up the state folder (including the encrypted vault and SQLite files) and the operational
MariaDB database if used. Preserve the master key separately. Restart, then:

1. In **Settings → Database → Maintenance → Reset Analysis Data**, explicitly select
   a user or **All Users**; the initial selection is empty. Test one user's scope first.
   Optional History & Undo, Diagnostics and
   Security Log checkboxes are OFF by default.
2. **Preview Reset** shows exact counts, what is kept and **Download Export First**.
   Export opens in a modal and returns to the same wizard step, preserving choices;
   it covers all users. Download an encrypted export before confirmation.
   If any record changes, the preview must be recreated.
3. Confirm repeats the target's username and exact deleted categories. Type `RESET`
   and enter the fixed admin account's current password. Back keeps choices; every
   wizard step has Cancel. The reset runs
   exclusively as a background job with progress. Running or queued jobs anywhere
   refuse preview/confirmation; other job submissions are blocked until it finishes.
   Reset jobs cannot be resumed through generic job controls: use the wizard again.

Always removed in the selected scope: the file index and hashes, duplicate groups,
metadata analysis/review decisions, plan items (including Organize previews) and old
jobs/checkpoints. Paused/interrupted selected jobs are invalidated too, because their
checkpoints no longer have an index to resume against. Cross-user duplicate groups are
invalidated when one participant's index is reset. Other users' private records remain.
Dashboard statistics are recomputed from these records, not a separate cache.

Always kept: users/passwords/roles/groups, assigned source/destination folders, all settings
(including excluded names), user language/theme/table-row/dismissed-hint preferences,
database configuration and the encrypted vault. No file under `/data` is opened, moved,
rewritten or deleted. Only a later **Analyze library** reads the files to rebuild results.

History & Undo keeps manifests, metadata before/after records and move journals unless
explicitly selected. Retained undo records use their recorded paths without obsolete index
references. Retained metadata undo checks the recorded
file hash when its old index entry is absent and refuses changed files instead of
overwriting newer data. Reset jobs store only account ids, not account names or passwords;
the actor name is resolved from the encrypted vault for the Security Log.
Selecting History & Undo permanently removes TwinCheck's ability to undo those
old operations; files stay where they are. Diagnostics clears selected operational logs.
Security Log clears selected users' audit entries (or all entries for All users).
An `ANALYSIS_RESET` Security Log event always records actor, time, scope, options and deleted
counts; after an all-user Security Log clear it is the first retained event.
Messages resolve readable account names, never internal IDs or Python dictionaries.
HTTP audit entries include the client IP, respecting `TRUSTED_PROXIES`; console events
have no HTTP client. Incorrect password confirmations generate `ANALYSIS_RESET_DENIED`
and the corresponding `*_DENIED` event for other guarded operations, recording actor,
target, IP and reason without storing the password. Self-service password changes
also record `PASSWORD_CHANGE_DENIED`. Legacy reset audit messages are re-rendered safely
when viewed/exported, without rewriting the retained audit records.

All target previews are removed before their job/index references. Historical undo
previews retained with History are counted separately as **Kept with History**, not
as orphan saved previews. Reset cannot increase another orphan category. The regression
fixture retains 83 orphan previews when 35 historical undo previews are kept; this is
synthetic evidence, not an inspection of an owner's operational database.

To recover records, use the encrypted export with **Export & Migration → Import** into
an empty database and switch back after verification, or restore the stopped instance's
state/database backup. Reset/export/import do not undo file-system moves.
Both SQLite and MariaDB use the same transactional deletion procedure and schema 6.

## Concurrent job submission

Job submission first checks the active (`queued`/`running`) rows for the same owner, kind and exact
scope parameters. SQLite serialises the check/insert with `BEGIN IMMEDIATE`; MariaDB uses a
per-submission advisory lock. A matching active job returns its existing id and is not inserted
again. Completed/cancelled/failed jobs do not block a new run, and a different source or user remains
independent.

## Review, UI and logging

`services/review_state.py` is the shared source for Pending, skipped, Decided and needs re-check
in item badges, filters, counts, Decision labels and Organize. Re-analysis preserves item ids and
all explicit saved/kept/re-check choices. Historical duplicate metadata queue rows resolve to
one canonical active record even through old links; stored history is not deleted.
Postpone stores `skipped_at`, leaves the internal status pending, emits `REVIEW_SKIPPED` and blocks Organize both
when previewing and when confirming an older plan. Skipped and needs re-check are subsets of
pending, never decided. Explicit Save/Accept/Keep can stay on the item or use the corresponding
next action. Newly confirmed re-checks store the explicit accepted/stored choice in decision JSON;
older genuine choices are never inferred or rewritten.

Metadata labels current analysed files and review items/distinct files in the same
all-assigned-folders scope. Missing and moved-duplicate files do not appear
in current review totals. Multiple review reasons are labelled as items, not files.
The full organizing-date help is kept only in the item panel.

Every displayed date uses numeric `yyyy-mm-dd hh:mm:ss`, independent of language. Instants
are browser-local with offset/timezone on hover; timezone-free capture values remain unchanged.
Settings exposes every IANA zone available in the container in one closed searchable select
with current UTC offsets and daylight-saving help. The popup searches Suggested/All timezones;
only list values can be committed, and keyboard, pointer and touch share server validation. Tables use bounded scroll
containers with sticky headers and explained empty states; checkbox fields place checkbox
and label together with help below. Per-table rows-per-page preferences live in browser storage.

Logs uses the same searchable select for the `events.EVENTS` catalogue. Administrators retain
Only events present; when disabled, zero-count events are muted in a separate section.
Normal users see only codes actually present in their own scope, with no catalogue checkbox. Counts respect the other
applied filters and role/User scope. Clear filters and an explained no-matches state remain.
`/api/logs.csv?scope=filtered|all` shares visibility with list/counts and includes the time
columns documented above. Counted export controls explain the applied scope.
Base users see only their own current-scope job/file/review events; system/authentication
events, mismatched job/file ownership and out-of-scope paths are excluded. The admin User
filter matches the effective event user (`owner_id`, then job owner, then actor), without
applying that user's private path visibility. A note counts rows hidden from the private view.
Legacy scan jobs still ignore their unused destination for private visibility. Admin roles see
all users plus system events and get a User filter. Analyze shows only the latest three
analysis jobs with a full-history link; completion messages spell out hashed/extracted versus
reused values and unreadable/unknown counts, rather than describing reuse as zero items.

rc.12 uses schema 6 unchanged: no schema migration or `DB_MIGRATED` is needed from rc.11.
Before upgrading an older schema, stop the container and back up `/state` and MariaDB if applicable.
After upgrading an older schema, an administrator must run **Settings → Database → Migrate schema**.
Every signed-in user sees the database-required banner while unavailable/outdated; admin roles
can follow it directly to the migration action. Home uses the same explanation.

### Instance security activity (trial)

The user menu's **Security Log** page reads only the caller's sign-ins, failures,
throttling/lockouts, sign-outs, session expiry, password changes/resets and role/group
membership changes from the encrypted vault. It works while the operational database is
unavailable or switched; security events are not copied into per-database Logs.
Unknown-account failures remain admin-only, even if an account with that name is later created.
Security Log retains all instance audit events and adds a User filter.
Both pages have event search, pagination and filtered/all CSV exports. Security CSV columns:
`time_utc, time_local, event, user, source_ip, actor, message`.
No password, token or key is included. Activity is bounded by the existing 10,000-entry audit
retention; the banner reports the previous retained successful sign-in and subsequent retained
failed attempts, with a pre-filtered Review link. Session expiry is recorded once when an
expired session is next used. The page is a trial and may later be replaced by administrator guidance.

The server renders the theme preference into the initial HTML using the authenticated
account, otherwise the non-secret `tc_theme` cookie. CSS handles Auto using the system
preference before body content; no inline script or CSP relaxation is required.

rc.12 uses one Security Log UI: administrators read the existing audit endpoint with a User
filter, users read only their private endpoint. Banner dismissal is stored in the current
in-memory sign-in session, persists across bootstrap/reload and resets on the next sign-in.

Organize previews store input fingerprints in existing job JSON: assigned source/settings,
latest analysis, review decisions, indexed files and on-disk directory/file identity.
List, confirmation and first execution reject stale/discarded previews. Old previews without
a fingerprint must be recomputed. Discard retains the job and plan items; no history is deleted.
History operations are grouped from the existing manifest by execution job, action and owner.
The History page's global scope is intentionally independent of the caller's private analysis.
Per-operation undo is deferred to #110 because the existing move/metadata planners have no
cross-type dependency graph or complete metadata expected-state guard.

Unchanged polling responses do not touch DOM. Changed responses reconcile existing nodes,
preserving scroll containers and native controls; updates pause during active text selection
or menus. Navigation/pagehide aborts outstanding GET requests and stops view polling.
The server admits at most 32 active non-health HTTP requests against its existing 16-worker
pool; excess requests get explicit 503/Retry-After and a warning. Health bypasses the pool.
No original rc.11 timeout root cause was reproduced; these bounds are safeguards, not proof
that the owner's intermittent hang has been fixed.

## Operational database schema (version 6)

Column types are portable: `key` = indexable text (VARCHAR(191) utf8mb4_bin on MariaDB), `hash` =
lower-case hex (ASCII binary collation), `ts` = UTC ISO 8601 text (`2024-03-15T10:00:00.000000Z`),
`path` = unlimited text with binary (case-sensitive) collation, `text` = JSON documents. Paths are
indexed through a companion `*_path_hash` column (SHA-256 of the path), so very long paths and paths
that differ only in case work identically on SQLite and MariaDB.

| Table | Purpose | Main columns |
|-------|---------|--------------|
| `schema_meta` | key/value metadata | `schema_version`, `db_id` (unique id of this database), `created_at`, `updated_at`, `provenance` (source db, date, app version after an import/migration), `migration_state` (present while a transfer is in progress: the database is unusable) |
| `instance_lock` | who is using the database (informative; the real lock is `flock`/`GET_LOCK`) | `instance_id`, `hostname`, `heartbeat_at` |
| `jobs` | every long operation | `kind`, `owner_id`, `status` (queued, running, paused, interrupted, completed, failed, cancelled), `params`, `progress_done/total`, `phase`, `checkpoint` (JSON), `result`, `error`, `parent_job_id`, `auto_resume` |
| `run_log` | execution log, English only | `ts`, `level`, `event` (stable code, e.g. `FILE_MOVED`), `message` (English), `params` (JSON), `job_id`, `owner_id`, `actor` (user id) |
| `files` | global index, one row per file | `owner_id`, `source_id`, `orig_path`, `cur_path` (+ hashes), `size`, `mtime_ns`, `inode`, `device`, `file_changed_at`, `sha256`, `media_kind`, `status` (indexed, unique, duplicate, dup_moved, review, normalized, moved), `dup_group_id`, `dup_of`, `chosen_date` (+ source, flags), `meta_before`, `meta_after`, `meta_read`, per-phase state `phase_scan/hash/meta/org`, `present`, `duration_s` |
| `dup_groups` | groups of identical files | `scope` (`user:<id>` or `global`), `sha256`, `size`, `keeper_file_id`, `members`, `verified` (byte comparison), `status` |
| `plan_items` | dry-run plans (moves, metadata writes, undo), executed only after confirmation | `plan_job_id`, `kind`, `seq`, `file_id`, `src`, `dst`, `payload` (companions, fills), `status`, `note` |
| `move_journal` | intent/completion of every move | `op` (move, dup_move, copy_verify_delete), `src`, `dst`, `sha256`, `size`, `state` (intent, done, failed, rolled_back) |
| `manifest` | what was changed, written **before** each change; source of undo and of the CSV export | `action` (move, dup_move, metadata, restore), `orig_path`, `new_path`, `sha256_before/after`, `meta_before/after`, `undone_at` |
| `meta_changes` | original and new value of each written tag | `tag`, `before_value`, `after_value`, `source`, `undone_at` |
| `review_items` | review queue and decisions | `kind` (meta_conflict, no_date, date_utc, move_conflict, verify_mismatch, reconcile_*), `details`, `proposals`, `status` (pending, needs_recheck, saved, kept; legacy skipped), `skipped_at`, `decision`, `decision_source`, `decision_timezone`, `decision_provenance` (per-field JSON), `recheck_reason`, `group_key`, `applied` |

Every record carries `owner_id` (stable user id from the vault): index, manifest, logs, previews and
review queues are separated per user, and every API checks it server-side.

## Migrations

`backend/twincheck/db/schema.py` defines the schema as an ordered list of migrations (`MIGRATIONS`):
version 1 creates the baseline, version 2 adds `files.duration_s`, `review_items.group_key` and an
index, version 3 adds `jobs.auto_resume` and an index on `run_log.event`;
version 4 adds decision provenance and flags unapplied ambiguous historical dates without
changing stored values; version 5 adds technical file-change tracking; version 6 adds `skipped_at`
and returns only unapplied skip-only records (no chosen date, nonempty fields or re-check reason)
to pending. The old timestamp is preserved, genuine decisions are untouched, and one
`REVIEW_SKIPS_RETURNED_TO_PENDING` event reports the converted count. Confirmed upgrades log
one `DB_MIGRATED` with numeric versions; converted/flagged counts are echoed at INFO and audited.
Every structural operation is
idempotent (a table, column or index is created only if missing).

On **every** connection (first start, restart, database switch) the application:

1. takes the schema lock (`BEGIN IMMEDIATE` on SQLite, `GET_LOCK` on MariaDB), so two simultaneous
   starts never corrupt anything;
2. creates the structure if absent (and on MariaDB creates the database if the user has `CREATE`;
   otherwise it shows the privileges needed);
3. reuses an existing structure without touching data;
4. if the schema is **older**, refuses to use it until the admin confirms the migration (after a
   backup warning) in *Settings → Database*; then applies the missing steps in order;
5. if the schema is **newer** than the application, refuses to use it and explains why;
6. takes the instance lock: only one container writes to a database (`flock` on
   `<db>.instance-lock` for SQLite, `GET_LOCK` on a dedicated connection for MariaDB; both vanish
   with the process, so a killed container restarts immediately).

To add a migration: append `MIGRATIONS[n+1]`, bump `CURRENT_VERSION`, add a test building version
`n` and migrating it.

## Database switch (admin and administrator)

*Settings → Database*:

1. enter the new parameters, **Test connection**: shows whether the structure is absent (it will be
   created) or present, with `db_id`, schema version, indexed files, open jobs, last update;
2. **Switch database**, confirm the summary (what changes; the old database is neither modified nor
   deleted); choose how to compare with the disk (path/size/mtime, + sampled SHA-256, + full SHA-256);
3. running jobs are paused on a checkpoint in the current database; no job starts during the switch;
4. the new database is prepared and locked; only then the configuration in the vault is changed; if
   anything fails you stay on the previous database (`DB_SWITCH_FAILED`), and paused jobs resume;
5. a **reconciliation** job compares the stored state with the files on disk; differences (missing,
   modified, new, moved) go to the review queue and are never corrected automatically;
6. jobs restart from what is stored in the new database (read-only phases automatically, writing
   phases after your click); an empty database starts from zero and needs a scan;
7. the operation is recorded in the admin audit log and in the new database's log. Previous
   databases are listed for a quick return.

## Export, import and migration (admin only)

*Settings → Export & Migration*. Format: see [`../docker/README.md`](../docker/README.md#migration-archive-format-tcarc).

* **Export:** choose a passphrase (≥ 12 characters), *Preview* (tables, rows, estimated size and
  time, warnings), confirm. The app enters maintenance mode (no job runs, writes blocked), reads a
  consistent snapshot through a dedicated read-only connection, writes
  `/state/exports/twincheck-export-<db_id>-<time>.tcarc` (downloadable, streamed), then leaves
  maintenance. The source database is only read.
* **Import:** upload the archive from the browser (streamed to `/state/imports`) or copy it there,
  choose the destination database (must be **empty**; the structure is created automatically),
  *Preview*, confirm. The whole archive is verified first (passphrase, authenticity, checksums,
  version: archives of a newer application are refused). Rows are copied in blocks with a checkpoint
  per table stored in the destination, which stays marked "migration in progress" until the end.
* **Migrate:** direct copy from the current database to an empty destination, same checks, no file.
  Rows created during the migration (its own job and log) are excluded so checksums are exact.
* **Verification:** row counts and SHA-256 per table, referential integrity and a random sample are
  compared; a report is stored with the job. The destination records its provenance (source `db_id`,
  date, app version), receives a new `db_id`, jobs that were "running" in the source become
  "interrupted", and the schema is then upgraded to the current version (old-version archives).
* **Interruption:** paused/interrupted transfers resume from the checkpoints
  (*Resume* asks the passphrase again). A failed destination can be emptied only after explicit
  confirmation (*Empty destination*).
* At the end you can **switch** to the new database with the procedure above.

Everything is recorded in the admin audit log and in the logs of the databases involved.

## Undo

*Report & undo* builds a preview of the reversal of moves or metadata writes from the manifest of the
**current** database, then executes it after confirmation (never overwriting: an occupied original
location blocks that item). Operations done with another database can only be undone after switching
back to it (or after migrating its data).
