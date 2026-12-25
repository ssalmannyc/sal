# EduPulse — Tutoring & Course Demand Finder (Chrome MV3)

Zero-backend, client-side extension for teachers, academies and education
marketers. One plain-English requirement becomes a structured, editable
**Run Plan**; EduPulse then organizes publicly visible demand signals,
tutoring inquiries and course/resource opportunities from pages **you choose
to open** — across boards (O-Level, A-Level, IGCSE, GCSE, IB MYP/DP, AP,
custom), formats (1-on-1, online, group, academy, video course, notes,
past papers) and regions/timezones/currencies.

## Architecture

```
extension/
├── manifest.json      MV3 manifest (worker + on-demand injection, no content_scripts)
├── background.js      Service worker: queue engine (1/host, jitter, caps,
│                      429/503-style backoff, pause-on-tab-switch), checkpoints,
│                      dedupe + DNC + fit scoring, snapshots/diffing, DoH verify
├── content.js         On-demand extraction: shadow DOM + same-origin frames,
│                      mailto:/tel:/wa.me, regex contacts, board/format tagging,
│                      login-wall & block detection (never bypassed — skipped)
├── planner.js         Local rule-based Run Plan compiler + optional BYOK expander
├── adapters.js        Adapter registry: bundled selector defaults + remote JSON
│                      config (https-only, shape-validated, 6h cache)
├── db.js              Versioned IndexedDB repo: runs, leads, dnc_list, templates,
│                      checkpoints, snapshots, logs, trash (+ backup/restore)
├── popup.html/.css/.js  780×600 Dark Split-Workbench UI (light mode included):
│                      sticky top bar, slim rail, 5 views, docked pitch panel,
│                      bottom telemetry strip, settings drawer
└── icons/             16/48/128 px
```

Data flow: popup compiles plan → worker runs queue → worker injects
`planner.js + adapters.js + content.js` into each page → content extracts once,
reports once → worker dedupes, checks DNC, scores, stores in IndexedDB →
popup renders. Nothing ever leaves the machine except (a) optional BYOK plan
expansion with **your** key and (b) optional DoH MX lookups — both off by default.

## v1.1.0 — Auto-discover

The Plan view's **Auto-discover** source (on by default) turns the Run Plan
into live web searches (DuckDuckGo HTML + Bing), harvests the organic result
links (ads, search engines and walled platforms dropped, one page per
domain), queues those public pages, and scans them for contacts — so a run
produces leads from nothing but a prompt. Capped at 24 harvested pages per
run, one level deep, same pacing/caps as every other source.

## Build / load (no build step)

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select this `extension/` folder.
3. Pin EduPulse. Open the popup, type a requirement, **Compile Run Plan**,
   pick sources, **Start Run**.

## QA checklist

- [ ] Run with only Auto-discover checked -> Logs show the search queries, harvested links, then scanned pages.
- [ ] Compile the A-Level Chemistry preset → chips for board/subject/formats/exclusions appear and are editable (×, +add).
- [ ] Start a run over 2–3 public directory URLs → Logs view shows pacing, per-domain gaps, and skip reasons; Leads fill in with scores.
- [ ] Pause → Resume mid-run; close the popup mid-run and reopen → state reattaches.
- [ ] Kill the worker (chrome://serviceworker-internals) mid-run → reopen popup → checkpoint pill shows; Resume continues from the same index.
- [ ] Stage changes, follow-up dates and trash/restore survive popup reopen.
- [ ] A lead with WhatsApp shows the wa.me action; Copy Pitch merges {{tokens}}.
- [ ] CSV opens aligned in Excel (UTF-8, phones keep +, a name like `=cmd|x` stays text).
- [ ] Full backup → wipe → restore returns every store.
- [ ] DNC an email → re-run the same page → lead is skipped with a logged reason.
- [ ] Light/dark toggle persists across reopen; RTL text in names/snippets renders sanely (dir=auto).

## Global outreach hygiene (read me)

- Contact **only** publicly listed touchpoints, through the channel the person
  chose to publish. Source badges (`on-page`, `public-link`, `role`) tell you
  where each contact came from — EduPulse never infers personal emails.
- Honor every opt-out instantly: add the contact to **DNC** and it is
  suppressed from all future runs.
- Identify yourself and why you're writing in the first message; one polite
  follow-up max. Respect local time zones (each lead carries a TZ tag).
- Never collect, store or message data about minors. If a page is clearly a
  student's personal account, skip it — target parents, schools, academies
  and self-directed adult learners.
- This tool reads only what is publicly visible on pages you open. It skips
  login walls and CAPTCHA/block pages by design and does not automate
  messaging anywhere.
