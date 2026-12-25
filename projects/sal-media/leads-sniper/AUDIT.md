# Leads Sniper v5.0.0 — Full Audit (→ v5.1.0)

Audited 25 Dec 2026. Every file was read end to end: `manifest.json`,
`background.js` (1249 lines), `popup.js` (1720), `popup.html` (671),
`content.js`, `content-bing.js`, `lsdb.js`, `i18n.js`, `CHANGELOG.txt`.
All findings below are **fixed in v5.1.0** unless marked otherwise.

## Critical bugs

### 1. Keyword queue could stall forever on one tab load — `background.js`
`openSourceTab()` resolved its promise only from a `tabs.onUpdated` listener
waiting for `status === 'complete'`. If the page hung, the tab was closed, or
the event fired before the listener attached, the promise never settled — the
run froze silently with the Start button stuck on "Stop".
**Fix:** settled flag + 25-second failsafe timeout; the listener is always
removed and the job proceeds.

### 2. Closing the scrape tab stalled the run — `background.js`
There was no `tabs.onRemoved` handler. With the Google/Bing tab gone, the
content script could never send `SCRAPING_STOPPED`, which is the only thing
that calls `advanceJob()` for tab sources.
**Fix:** `tabs.onRemoved` clears the stale tab id and advances to the next
job, with a note in the activity log.

### 3. Worker-restart race could wipe stored leads — `background.js`
MV3 kills the service worker after ~30s idle. On restart, `boot()` reads the
lead list from IndexedDB *asynchronously*, but the message handler ran
immediately. A `NEW_LEADS` or `POPUP_DELETE_LEAD` arriving in that window was
applied to the empty in-memory array and then **saved**, replacing the stored
list with near-nothing.
**Fix:** every incoming message now awaits the `boot()` promise
(`stateReady`) before being handled.

### 4. CSV formula injection regression — `popup.js`
`csvCell()` quoted values but no longer neutralised leading `=`, `+`, `-`,
`@`. Excel executes `"=cmd|' /C ...'!A0"` even when the cell is quoted, and
cell values here are scraped from the open web (business names, categories),
so this is a real injection path into the user's spreadsheet. The 4.x guard
was lost in the 5.0 popup rebuild.
**Fix:** values matching `/^[=+\-@\t\r]/` get a leading apostrophe before
quoting. (`csvPhoneCell`'s `="..."` wrapper is intentional and safe.)

### 5. Content scripts could refuse to start — `content.js`, `content-bing.js`
`startScraping()` began with `if (scraping) return;`. Google Maps navigates
softly (no page reload), so a previous keyword's `scraping = true` could
survive into the next keyword; the script bailed out, no `SCRAPING_STOPPED`
ever came, and the queue stalled.
**Fix:** a stale flag now triggers a clean restart (stop timer, reset, go).

## High-priority bugs

### 6. The RESUME RUN button could never appear — `popup.js` / `popup.html`
`#resume-sec` carries the `hidden` class (`display:none !important`), but the
JS tried to reveal it with `style.display = ''`, which cannot beat
`!important`. The whole resume-a-blocked-run feature was unreachable from the
UI. The related `#resume-hint` element was *also* permanently hidden.
**Fix:** show/hide via `classList`; the hint text goes to the button's
tooltip and the activity log; the dead element was removed.

### 7. Orphaned content scripts threw mid-timer — both content scripts
After an extension reload, old injected scripts keep running but every
`chrome.runtime.sendMessage` throws "Extension context invalidated". Calls
inside the scroll `setInterval` were unwrapped, killing the tick with an
uncaught exception. **Fix:** a `safeSend()` wrapper everywhere.

### 8. Run timer restarted at 0:00 on popup reopen — `popup.js`
The popup is killed whenever it closes; `elapsed` lived only in memory.
**Fix:** `scrapeStart` is persisted on start, removed on stop, and the timer
resumes from the real elapsed time on reopen.

## Minor issues
- **Manifest over-permissioning:** `downloads` (export uses an anchor
  download, not `chrome.downloads`) and `activeTab` (never used) — removed.
  `tabs`, `scripting`, `clipboardWrite`, `storage`, `unlimitedStorage` and the
  broad host permissions are all genuinely used (enrichment fetches arbitrary
  lead websites, incl. `http://`).
- **"Save queue" saved only line 1** of a multi-line queue — now saves the
  whole queue and lists it as "first line (+N more)".
- **Clear had no confirmation** even though cleared leads bypass the trash —
  now needs a second press within 3 seconds.
- **Generated `target="_blank"` links lacked `rel="noopener noreferrer"`.**
- **Toast system was dead code** — now wired to copy/export/save/clear.
- **Theme button icon** never changed — now swaps sun/moon.
- **Hardcoded 9px `#6f7a99` inline hints** ignored the light theme — replaced
  with a themed `.mutetext` class.

## UI/UX — the readability pass (user request)
The v5.0.0 type scale ran 8–11px, well under comfortable reading size for a
desktop popup. v5.1.0 raises the whole scale while keeping the 780×600 layout:

| Element | was | now |
|---|---|---|
| Body text | 12px | 13px |
| Lead name | 13px | 14.5px |
| Card contact lines | 10.5px | 12px |
| Badges | 8.5px | 10px |
| Section labels | 8.5px | 10px |
| Rail buttons | 8.5px | 10.5px |
| Inputs / search | 10.5px (28–30px tall) | 12px (32–34px tall) |
| Filter segments/chips | 9.5px | 11px |
| Activity log | 9px | 10.5px |
| Hints/notes | 9.5px | 11px |
| Toast | 10.5px | 12px + shadow |

Hit targets grew with the text (action buttons 24→27px, checkboxes 12→14px,
rail 66→72px wide), line-height was raised to 1.5–1.6 for the multi-line
hints, and cursor/feedback affordances (pointer on chips/log strip, toasts on
every copy/export/save) were added. Both themes were kept, palette untouched.

## Verified sound (no action needed)
- `lsdb.js`: IndexedDB routing, graceful fallback, verified migration with
  pre-migration backups — solid.
- `i18n.js`: contact-word tables, obfuscated-email regexes, E.164 logic — solid.
- XSS: all lead-derived strings pass through `esc()` before `innerHTML`;
  attribute values are double-quoted. Inspector, cards, log and trash all use
  `textContent` or escaped interpolation.
- Rate gating, block detection and backoff in the enrichment engine.
- Remote selector config is data-only (shape-validated JSON, https-only,
  6-hour cache) — MV3-compliant.

## Second-pass review (post-v5.1.0)
A second full pass over the rebuilt extension, including rendering the popup
in headless Chromium (stubbed `chrome.*` APIs, 780×600, sample leads, both
themes, all four panels, inspector open). Found and fixed:

1. **Bottom bar overflow (introduced by the readability pass):** the larger
   fonts pushed the bar to 798px and clipped the primary CSV button
   off-screen. Paddings/gaps tightened; re-measured at 770/780 with zero
   overflow anywhere in the layout.
2. **Stale-job race (introduced by the failsafe fix):** a tab-load promise
   resolving late (25s failsafe after a closed tab) could send
   START_SCRAPING for a job that had already advanced. The start is now
   guarded by `currentJob() === job`.
3. **Phantom-run UI (pre-existing):** if the worker dies mid-run, storage
   keeps `scraping: true` and the reopened popup showed a running scrape
   forever, timer and all. The popup now runs `loadStorage()` then
   `syncBackgroundState()` in sequence and reconciles with the worker's live
   answer; during a genuine live run it also adopts the worker's lead list,
   which is fresher than the debounced storage copy.
4. **Mission Setup height:** slimmed (textarea 78px, tighter chips/padding)
   so the feed keeps ~100px+ even with setup expanded.

## Third-pass review (executed tests, not just reading)
The code was exercised, not only read:

- **27 engine tests in Node** against the real `background.js` + `i18n.js`
  (chrome APIs stubbed): keyword splitting, job building/order, selector
  merge shape-validation, entity/obfuscation decoding, email extraction
  ranking and vendor filtering, Bing redirect decoding, aggregator
  rejection, block detection, locality extraction, OSM mapping, and
  `toE164` across PK/US/international inputs. **All pass.**
- **31-step click-through of the popup** in headless Chromium with a
  message-bus stub: start/stop flow, live lead batches, job ring, dupes
  counter, an XSS-payload business name (stays inert), block banner +
  resume, star/contacted/delete, website filter, search, CSV content
  (formula neutralised, columns aligned, BOM present), inspector notes
  persisting to IndexedDB, whole-queue save, buyer-queue build, custom
  regions, clear double-press, theme toggle. **All pass, zero page errors.**

Found and fixed in this pass:

1. **The feed filter bars were dead — shipped broken in v5.0.0.** The six
   Has Site / No Site / Any / Starred / New buttons lack the `seg` class the
   delegated click handler requires (`e.target.closest('.seg')`), so
   clicking any of them did nothing whatsoever. Restored the class on all
   six; the click-through test now proves filtering works.
2. **POPUP_RESUME with a missing checkpoint** (noted in pass 2) is now
   fixed: the worker answers with a stopped STATUS_UPDATE instead of
   returning silently, so the popup can never hang on "RESUMING…".

## Verification run
- `node --check` passes on all 6 JS files.
- `manifest.json` parses; MV3 shape intact.
- Every `getElementById` in popup.js resolves to an id in popup.html
  (cross-checked by script); no orphan ids, no dead handlers.
