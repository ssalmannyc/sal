// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — background.js (MV3 service worker)
// Queue engine with per-domain concurrency 1, jittered pacing, session/daily
// caps, exponential backoff, pause-on-tab-switch, crash-safe checkpoints,
// dedupe + DNC suppression + fit scoring, snapshots for run-to-run diffing,
// and optional DNS-over-HTTPS MX/TXT verification (off by default).
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

importScripts('db.js', 'planner.js', 'adapters.js', 'social.js');

// ── Tunables ─────────────────────────────────────────────────────────────────
const PAGE_TIMEOUT_MS = 25000;        // failsafe per queue item
const SETTLE_MS = 2200;               // let JS-heavy pages paint before injecting
const BASE_INTERVAL_MS = 2500;        // per-domain minimum spacing
const JITTER_MS = [400, 1800];        // random extra delay added to every item
const BACKOFF_BASE_MS = 30000;        // 30s, doubles per strike, capped below
const BACKOFF_CAP_MS = 10 * 60 * 1000;
const DEFAULT_SESSION_CAP = 60;
const DEFAULT_DAILY_CAP = 200;
const DOH_MIN_INTERVAL_MS = 400;

// ── State ────────────────────────────────────────────────────────────────────
let plan = null;                 // active compiled Run Plan
let runId = null;
let queue = [];                  // [{url, source, tabId?}]
let queueIndex = 0;
let running = false;
let paused = false;
let stopFlag = false;
let runToken = 0;                // cancellation token for the loop
let sessionCount = 0;
let adapters = EduAdapters.DEFAULT_ADAPTERS;
let settings = {
  sessionCap: DEFAULT_SESSION_CAP,
  dailyCap: DEFAULT_DAILY_CAP,
  pauseOnTabSwitch: false,
  dohEnabled: false,
  byokEnabled: false,
  remoteAdapterUrl: ''
};
let leadCount = 0;
let lastDomainHit = {};          // domain -> ts
let backoffs = {};               // domain -> {strikes, until}
let workTabId = null;            // tab we created for the current item
let createdTabIds = new Set();
let socialScan = null;            // { tabId, own } for one user-clicked social page scan
let runFresh = 0;                // leads created during the current run
let discoveredCount = 0;         // harvested result links enqueued this run
const DISCOVERY_CAP = 24;        // max harvested pages per run
const REQUEST_PAGES_PER_HOST = 5; // request boards hold many separate posts
let keepAliveTimer = null;
let lastDohAt = 0;
const dohCache = {};             // domain -> {mx, spf, at}

// ── Boot / hydration ─────────────────────────────────────────────────────────
async function boot() {
  const stored = await EduDB.localGetMany(['eduSettings', 'eduDaily']);
  if (stored.eduSettings) settings = Object.assign(settings, stored.eduSettings);
  leadCount = await EduDB.count('leads').catch(() => 0);
  if (settings.remoteAdapterUrl) {
    const remote = await EduAdapters.loadRemote(
      settings.remoteAdapterUrl,
      (k, d) => EduDB.localGet(k, d),
      (o) => EduDB.localSet(o)
    );
    adapters = EduAdapters.mergeAdapters(EduAdapters.DEFAULT_ADAPTERS, remote);
  }
  // Surface a resumable checkpoint, but never auto-run.
  const cp = await EduDB.get('checkpoints', 'current');
  if (cp && cp.status === 'running') {
    cp.status = 'paused';
    await EduDB.put('checkpoints', cp);
  }
}
let stateReady = boot();

chrome.runtime.onInstalled.addListener(() => { stateReady = boot(); seedTemplates(); createMenu(); });
chrome.runtime.onStartup.addListener(() => { stateReady = boot(); });

// Right-click → save. Chrome hands over the selected text itself, so nothing
// is injected into the page the user is on.
function createMenu() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'edu-save-selection', title: 'Save this post to EduPulse', contexts: ['selection'] });
  });
}

function flashBadge(text, color) {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 4000);
}

async function saveSelection(info, tab) {
  await Promise.resolve(stateReady).catch(() => {});
  const url = (tab && tab.url) || info.pageUrl || '';
  const text = String(info.selectionText || '').trim();
  if (EduSocial.isMessagesUrl(url)) { log('Not saved: private messages are never saved', 'warn'); flashBadge('✕', '#b45309'); return; }
  if (text.length < 5) { flashBadge('✕', '#b45309'); return; }
  const draft = await EduDB.localGet('eduDraft', null);
  const usePlan = EduPlanner.normalizePlan(plan || (draft && draft.plan) || null);
  const r = EduSocial.leadFromText(text, url, { plan: usePlan, manual: true, context: (tab && tab.title) || '' }, EduPlanner);
  if (!r.lead) {
    log('Not saved: this looks written by a school-age student', 'warn');
    flashBadge('✕', '#b45309');
    return;
  }
  const stats = await saveLeads([r.lead], url, { plan: usePlan, runId: 'saved-by-hand' });
  log(stats.fresh ? 'Saved your selection: ' + r.lead.name
    : 'Selection not added: ' + (stats.dnc ? 'on your Do-Not-Contact list' : 'already saved or in Trash'), stats.fresh ? 'ok' : 'skip');
  flashBadge(stats.fresh ? '+1' : '=', stats.fresh ? '#0f766e' : '#64748b');
  pushState();
}
if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'edu-save-selection') return saveSelection(info, tab);
  });
}

async function seedTemplates() {
  const existing = await EduDB.count('templates').catch(() => 0);
  if (existing > 0) return;
  const now = Date.now();
  await EduDB.bulkPut('templates', [
    { id: 'trial', label: '1-on-1 Trial', body: 'Hi {{name}}, I teach {{board}} {{subject}} ({{format}}) and noticed {{hook}}. I offer a free 30-minute trial lesson tailored to {{region}} students — would this week or next suit you?', updatedAt: now },
    { id: 'group', label: 'Group Class', body: 'Hello {{name}}! Enrolment is open for my small-group {{board}} {{subject}} cohort ({{format}}). Since {{hook}}, the next batch is timed for your exam window. Seats are limited — shall I share the schedule for {{region}}?', updatedAt: now },
    { id: 'video', label: 'Video Course', body: 'Hi {{name}}, my complete {{board}} {{subject}} video course covers every syllabus point with worked examples. Given {{hook}}, it could be a strong fit — happy to send a free sample chapter.', updatedAt: now },
    { id: 'papers', label: 'Past Papers', body: 'Hi {{name}}, I maintain a solved {{board}} {{subject}} past-paper and marking-guide bundle (latest sessions included). Noticed {{hook}} — want the topic-wise index to check coverage?', updatedAt: now },
    { id: 'notes', label: 'Notes', body: 'Hello {{name}}! My concise {{board}} {{subject}} notes are exam-board aligned and updated for the current syllabus. Since {{hook}}, I think they would help — may I send a free unit so you can judge the quality?', updatedAt: now }
  ]);
}

// Keep the worker alive during a run (MV3 workers idle out in ~30s).
function keepAlive(on) {
  if (on && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => { EduDB.localSet({ eduPing: Date.now() }); }, 20000);
  } else if (!on && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// ── Logging / popup notification ─────────────────────────────────────────────
function log(msg, kind) {
  const line = { msg: String(msg).slice(0, 400), kind: kind || 'info', ts: Date.now() };
  EduDB.addLog(line).catch(() => {});
  notify({ type: 'EDU_LOG', line });
}

function notify(msg) {
  try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch (e) {}
}

function pushState() {
  notify({ type: 'EDU_STATE', state: publicState() });
}

function publicState() {
  return {
    running, paused,
    queueTotal: queue.length,
    queueIndex,
    sessionCount,
    sessionCap: settings.sessionCap,
    dailyCap: settings.dailyCap,
    leadCount,
    planSummary: plan ? EduPlanner.planSummary(plan) : '',
    planHash: plan ? plan.planHash : '',
    backoffs: Object.fromEntries(Object.entries(backoffs).filter(([, b]) => b.until > Date.now()).map(([d, b]) => [d, b.until]))
  };
}

// ── Daily cap bookkeeping ────────────────────────────────────────────────────
async function dailyUsed() {
  const d = await EduDB.localGet('eduDaily', null);
  const today = new Date().toISOString().slice(0, 10);
  return d && d.date === today ? d.count : 0;
}

async function bumpDaily() {
  const today = new Date().toISOString().slice(0, 10);
  const d = await EduDB.localGet('eduDaily', null);
  const count = (d && d.date === today ? d.count : 0) + 1;
  await EduDB.localSet({ eduDaily: { date: today, count } });
  return count;
}

// ── Checkpoints ──────────────────────────────────────────────────────────────
async function saveCheckpoint(status) {
  await EduDB.put('checkpoints', {
    id: 'current',
    status,
    plan, runId,
    queue, queueIndex,
    sessionCount,
    savedAt: Date.now()
  }).catch(() => {});
  notify({ type: 'EDU_CHECKPOINT', at: Date.now(), status });
}

// ── Scoring ──────────────────────────────────────────────────────────────────
function scoreLead(lead, activePlan) {
  const s = lead.signals || {};
  const p = activePlan || { boards: [], subjects: [], codes: [], formats: [] };
  const parts = [];
  if (lead.leadType === 'request') return scoreRequest(lead, p);
  const add = (label, pts, max) => parts.push({ label, pts: Math.round(pts), max });

  const boardPts = p.boards.length ? (s.boards || []).some(b => p.boards.includes(b)) ? 25 : 0 : ((s.boards || []).length ? 15 : 0);
  add('Board match', boardPts, 25);
  const subjPts = p.subjects.length ? (s.subjects || []).some(x => p.subjects.includes(x)) ? 25 : 0 : ((s.subjects || []).length ? 15 : 0);
  add('Subject match', subjPts, 25);
  const codePts = (s.codes || []).length ? 10 : 0;
  add('Syllabus code', codePts, 10);
  const fmtPts = p.formats.length ? (s.formats || []).some(f => p.formats.includes(f)) ? 15 : 0 : ((s.formats || []).length ? 8 : 0);
  add('Format match', fmtPts, 15);
  const touchPts = (lead.email ? 6 : 0) + (lead.whatsapp ? 6 : 0) + (lead.phone ? 2 : 0) + (lead.social ? 1 : 0);
  add('Touchpoints', Math.min(15, touchPts), 15);
  const urgPts = (s.urgency || []).includes('exam-window') ? 6 : 0;
  const urg2 = (s.urgency || []).includes('urgent-words') ? 4 : 0;
  add('Urgency', urgPts + urg2, 10);
  const gapPts = Math.min(5, (s.gaps || []).length * 3);
  add('Content gaps', gapPts, 5);
  const demandPts = s.demand ? 5 : 0;
  add('Demand phrasing', demandPts, 5);

  const total = parts.reduce((a, x) => a + x.pts, 0);
  return { score: Math.min(100, total), breakdown: parts };
}

// A person asking for a tutor is worth more than any page that mentions one,
// so requests are scored mostly on who asked, how recently, and the topic.
function scoreRequest(lead, p) {
  const s = lead.signals || {};
  const hit = (list, wanted, pts) => (list || []).length && (!wanted.length || list.some(x => wanted.includes(x))) ? pts : 0;
  const age = lead.ageDays;
  const parts = [
    { label: 'Direct request', pts: lead.who === 'unclear' ? 20 : 30, max: 30 },
    { label: 'Subject match', pts: hit(s.subjects, p.subjects, 20), max: 20 },
    { label: 'Board match', pts: hit(s.boards, p.boards, 10), max: 10 },
    { label: 'Region match', pts: lead.region && (p.regions || []).includes(lead.region) ? 10 : 0, max: 10 },
    { label: 'Recent post', pts: age === null || age === undefined ? 0 : age <= 7 ? 10 : age <= 30 ? 6 : 2, max: 10 },
    { label: 'Contact in post', pts: lead.email || lead.whatsapp || lead.phone ? 10 : 0, max: 10 },
    { label: 'Format match', pts: hit(s.formats, p.formats, 5), max: 5 },
    { label: 'Urgency', pts: (s.urgency || []).length ? 5 : 0, max: 5 }
  ];
  return { score: parts.reduce((a, x) => a + x.pts, 0), breakdown: parts };
}

// ── Lead persistence pipeline ────────────────────────────────────────────────
function leadKey(lead) {
  // Several requests can share one page, so they are keyed by the post itself.
  if (lead.leadType === 'request') return EduPlanner.djb2(lead.domain + '|post|' + lead.postId);
  const contact = lead.email || lead.whatsapp || lead.phone || lead.social || lead.url;
  return EduPlanner.djb2(lead.domain + '|' + contact);
}

async function dncMatch(lead) {
  const checks = [lead.email, lead.whatsapp, lead.phone, lead.social, lead.domain].filter(Boolean);
  for (const v of checks) {
    const hit = await EduDB.get('dnc_list', EduPlanner.djb2('dnc|' + String(v).toLowerCase()));
    if (hit) return hit;
  }
  return null;
}

async function saveLeads(rawLeads, pageUrl, origin) {
  const usePlan = origin ? origin.plan : plan;
  let fresh = 0, dupes = 0, dnc = 0, excluded = 0;
  for (const raw of rawLeads || []) {
    if (raw.excluded) { excluded++; log('Skipped (exclusion "' + raw.excluded + '"): ' + raw.name, 'skip'); continue; }
    const key = leadKey(raw);
    const existing = await EduDB.get('leads', key);
    if (existing) { dupes++; continue; }
    const inTrash = await EduDB.get('trash', key);
    if (inTrash) { dupes++; continue; }
    const hit = await dncMatch(raw);
    if (hit) { dnc++; log('Skipped (DNC: ' + (hit.reason || 'listed') + '): ' + raw.name, 'skip'); continue; }

    const { score, breakdown } = scoreLead(raw, usePlan);
    const lead = Object.assign({}, raw, {
      key, runId: origin ? origin.runId : runId,
      planHash: usePlan ? usePlan.planHash : '',
      board: (raw.signals && raw.signals.boards[0]) || '',
      format: (raw.signals && raw.signals.formats[0]) || '',
      subject: (raw.signals && raw.signals.subjects[0]) || '',
      score, scoreBreakdown: breakdown,
      stage: 'new',
      followUpAt: '',
      notes: '',
      verify: null
    });
    await EduDB.put('leads', lead);
    leadCount++;
    fresh++;
  }
  if (fresh) notify({ type: 'EDU_LEADS_CHANGED' });
  return { fresh, dupes, dnc, excluded, pageUrl };
}

// ── Queue engine ─────────────────────────────────────────────────────────────
function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function jitter() { return JITTER_MS[0] + Math.random() * (JITTER_MS[1] - JITTER_MS[0]); }

async function rateGate(domain) {
  const bo = backoffs[domain];
  if (bo && bo.until > Date.now()) {
    const wait = bo.until - Date.now();
    log('Backoff on ' + domain + ' — waiting ' + Math.ceil(wait / 1000) + 's', 'warn');
    await sleep(wait);
  }
  const last = lastDomainHit[domain] || 0;
  const due = last + BASE_INTERVAL_MS - Date.now();
  await sleep(Math.max(0, due) + jitter());
  lastDomainHit[domain] = Date.now();
}

function strike(domain) {
  const bo = backoffs[domain] || { strikes: 0, until: 0 };
  bo.strikes++;
  bo.until = Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, bo.strikes - 1));
  backoffs[domain] = bo;
  log(domain + ' flagged — exponential backoff x' + bo.strikes, 'warn');
}

function clearStrikes(domain) { delete backoffs[domain]; }

// Open (or reuse) a tab for a queue item and inject the extraction scripts.
// Mirrors the hardened Leads Sniper pattern: settled flag + failsafe timer +
// onRemoved handling, and the result is ignored if the run moved on.
function processUrl(url, token) {
  return new Promise((resolve) => {
    let settled = false;
    let createdTab = null;
    let failsafe = null;
    let removedListener = null;
    let resultListener = null;

    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(failsafe);
      if (removedListener) chrome.tabs.onRemoved.removeListener(removedListener);
      if (resultListener) chrome.runtime.onMessage.removeListener(resultListener);
      if (createdTab !== null) {
        createdTabIds.delete(createdTab);
        chrome.tabs.remove(createdTab).catch(() => {});
      }
      workTabId = null;
      resolve(out);
    };

    failsafe = setTimeout(() => finish({ skipped: true, reason: 'timeout' }), PAGE_TIMEOUT_MS);

    resultListener = (msg, sender) => {
      if (msg && msg.type === 'EDU_PAGE_RESULT' && sender.tab && sender.tab.id === workTabId) {
        finish(msg);
      }
    };
    chrome.runtime.onMessage.addListener(resultListener);

    removedListener = (tabId) => {
      if (tabId === workTabId) finish({ skipped: true, reason: 'tab-closed' });
    };
    chrome.tabs.onRemoved.addListener(removedListener);

    chrome.tabs.create({ url, active: false }).then(tab => {
      if (token !== runToken) { chrome.tabs.remove(tab.id).catch(() => {}); finish({ skipped: true, reason: 'cancelled' }); return; }
      createdTab = tab.id;
      createdTabIds.add(tab.id);
      workTabId = tab.id;
      const onUpdated = (tabId, info) => {
        if (tabId === tab.id && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(onUpdated);
          setTimeout(async () => {
            if (settled || token !== runToken) return;
            try {
              await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                files: ['planner.js', 'adapters.js', 'social.js', 'content.js']
              });
            } catch (e) {
              finish({ skipped: true, reason: 'inject-failed: ' + (e && e.message) });
            }
          }, SETTLE_MS);
        }
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      // Pages that never reach 'complete' are caught by the failsafe.
    }).catch(e => finish({ skipped: true, reason: 'tab-create-failed: ' + (e && e.message) }));
  });
}

// Extract from an already-open tab (sources: open tabs / active tab).
function processTab(tabId, token) {
  return new Promise((resolve) => {
    let settled = false;
    let failsafe = null;
    let resultListener = null;
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(failsafe);
      if (resultListener) chrome.runtime.onMessage.removeListener(resultListener);
      workTabId = null;
      resolve(out);
    };
    failsafe = setTimeout(() => finish({ skipped: true, reason: 'timeout' }), PAGE_TIMEOUT_MS);
    workTabId = tabId;
    resultListener = (msg, sender) => {
      if (msg && msg.type === 'EDU_PAGE_RESULT' && sender.tab && sender.tab.id === tabId) finish(msg);
    };
    chrome.runtime.onMessage.addListener(resultListener);
    chrome.scripting.executeScript({ target: { tabId }, files: ['planner.js', 'adapters.js', 'social.js', 'content.js'] })
      .catch(e => finish({ skipped: true, reason: 'inject-failed: ' + (e && e.message) }));
    if (token !== runToken) finish({ skipped: true, reason: 'cancelled' });
  });
}

function describeSkipped(sk) {
  if (!sk) return '';
  const bits = [];
  if (sk.supply) bits.push(sk.supply + ' advert(s)');
  if (sk.jobs) bits.push(sk.jobs + ' school vacancy(ies)');
  if (sk.old) bits.push(sk.old + ' older than 6 months');
  if (sk.offtopic) bits.push(sk.offtopic + ' other subject/region');
  if (sk.minors) bits.push(sk.minors + ' written by a school-age student (not saved)');
  return bits.length ? ' · ignored ' + bits.join(', ') : '';
}

async function runLoop(token) {
  keepAlive(true);
  while (queueIndex < queue.length) {
    if (token !== runToken || stopFlag) break;
    while (paused && token === runToken && !stopFlag) await sleep(500);
    if (token !== runToken || stopFlag) break;

    if (sessionCount >= settings.sessionCap) { log('Session cap reached (' + settings.sessionCap + ')', 'warn'); break; }
    const used = await dailyUsed();
    if (used >= settings.dailyCap) { log('Daily cap reached (' + settings.dailyCap + ')', 'warn'); break; }
    if (plan && leadCount >= 0 && plan.targetCount) {
      const planLeads = await EduDB.getAllByIndex('leads', 'runId', runId).catch(() => []);
      if (planLeads.length >= plan.targetCount) { log('Target count reached (' + plan.targetCount + ')', 'ok'); break; }
    }

    const item = queue[queueIndex];
    const domain = item.url ? domainOf(item.url) : 'tab';
    // A search engine that keeps refusing is dropped for this run instead of
    // waiting out ever longer backoffs for each remaining query.
    if (item.discovery && backoffs[domain] && backoffs[domain].strikes >= 2) {
      log(domain + ' is refusing searches — skipping its remaining queries', 'warn');
      queueIndex++;
      continue;
    }
    if (item.url) await rateGate(domain);
    if (token !== runToken || stopFlag) break;

    log('Scanning ' + (item.url || ('open tab #' + item.tabId)), 'info');
    pushState();

    const result = item.url
      ? await processUrl(item.url, token)
      : await processTab(item.tabId, token);

    if (token !== runToken) break;

    if (result.blocked) {
      strike(domain);
      // Requeue once at the end so one block does not lose the item.
      if (!item.retried) { item.retried = true; queue.push(item); }
      log('Blocked page on ' + domain + (item.retried ? ' — requeued' : ''), 'warn');
    } else if (result.skipped) {
      log('Skipped ' + (item.url || 'tab') + ' (' + (result.reason || 'unknown') + ')', 'skip');
    } else if (result.harvested) {
      clearStrikes(domain);
      // A search page handed us organic result links: queue the real pages.
      const perHost = EduPlanner.isRequestMode(plan) ? REQUEST_PAGES_PER_HOST : 1;
      const queuedUrls = new Set(queue.map(it => it.url));
      const hostCounts = {};
      queue.forEach(it => { if (it.url) { const d = domainOf(it.url); hostCounts[d] = (hostCounts[d] || 0) + 1; } });
      let added = 0;
      for (const u of result.harvested) {
        if (discoveredCount >= DISCOVERY_CAP) break;
        const d = domainOf(u);
        if (!d || queuedUrls.has(u) || (hostCounts[d] || 0) >= perHost) continue;
        queuedUrls.add(u);
        hostCounts[d] = (hostCounts[d] || 0) + 1;
        queue.push({ url: u, harvested: true });
        discoveredCount++;
        added++;
      }
      log('Search results: queued ' + added + ' page(s)' +
        (result.dropped ? ', ignored ' + result.dropped + ' tutoring business(es)' : ''), added ? 'ok' : 'info');
    } else {
      clearStrikes(domain);
      const stats = await saveLeads(result.leads, result.url);
      runFresh += stats.fresh;
      log('Found ' + stats.fresh + ' new lead(s)' +
        (stats.dupes ? ', ' + stats.dupes + ' duplicate' : '') +
        (stats.dnc ? ', ' + stats.dnc + ' DNC' : '') +
        (stats.excluded ? ', ' + stats.excluded + ' excluded' : '') + describeSkipped(result.skippedPosts), stats.fresh ? 'ok' : 'info');
    }

    sessionCount++;
    await bumpDaily();
    queueIndex++;
    await saveCheckpoint(paused ? 'paused' : 'running');
    pushState();
  }

  if (token !== runToken) return;
  running = false;
  paused = false;
  keepAlive(false);
  const finished = queueIndex >= queue.length;
  await saveCheckpoint(finished ? 'done' : (stopFlag ? 'stopped' : 'paused'));
  if (finished) await writeSnapshot();
  log(finished ? 'Run complete — queue exhausted, ' + runFresh + ' new lead(s) this run' : (stopFlag ? 'Run stopped' : 'Run halted (cap reached)'), finished ? 'ok' : 'warn');
  if (finished && runFresh === 0) {
    log(EduPlanner.isRequestMode(plan)
      ? '0 parent requests found. Try fewer chips (one subject, one country), or open a page where parents post and use "Scan current tab only"'
      : '0 new leads: enable "Auto-discover" on the Plan view, or queue specific public directory/community URLs', 'warn');
  }
  notify({ type: 'EDU_RUN_DONE', finished, fresh: runFresh });
  pushState();
}

// ── Snapshots & diffing ──────────────────────────────────────────────────────
async function writeSnapshot() {
  if (!plan) return;
  const leads = await EduDB.getAllByIndex('leads', 'runId', runId).catch(() => []);
  const keys = leads.map(l => l.key);
  const prev = (await EduDB.getAllByIndex('snapshots', 'planHash', plan.planHash).catch(() => []))
    .sort((a, b) => b.at - a.at)[0];
  const prevKeys = new Set(prev ? prev.keys : []);
  const added = keys.filter(k => !prevKeys.has(k)).length;
  const removed = prev ? prev.keys.filter(k => !keys.includes(k)).length : 0;
  await EduDB.put('snapshots', {
    id: runId,
    planHash: plan.planHash,
    at: Date.now(),
    keys,
    count: keys.length,
    diff: { added, removed, vsRunId: prev ? prev.id : null }
  });
}

// ── Pause-on-tab-switch ──────────────────────────────────────────────────────
chrome.tabs.onActivated.addListener((info) => {
  if (!running || paused || !settings.pauseOnTabSwitch) return;
  if (createdTabIds.has(info.tabId)) return; // our own work tab
  paused = true;
  log('Paused — you switched tabs (pause-on-tab-switch is on)', 'warn');
  saveCheckpoint('paused');
  pushState();
});

// ── DNS-over-HTTPS verification (opt-in) ─────────────────────────────────────
async function dohVerify(domain) {
  if (!settings.dohEnabled) return { error: 'DoH verification is disabled in Settings' };
  const clean = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,24}$/.test(clean)) return { error: 'Invalid domain' };
  const cached = dohCache[clean];
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached;

  const gap = lastDohAt + DOH_MIN_INTERVAL_MS - Date.now();
  if (gap > 0) await sleep(gap);
  lastDohAt = Date.now();

  const q = async (type) => {
    const res = await fetch('https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(clean) + '&type=' + type,
      { headers: { accept: 'application/dns-json' } });
    if (res.status === 429 || res.status === 503) throw new Error('rate-limited');
    if (!res.ok) throw new Error('doh-' + res.status);
    return res.json();
  };
  try {
    const [mxRes, txtRes] = [await q('MX'), await q('TXT')];
    const out = {
      domain: clean,
      mx: (mxRes.Answer || []).filter(a => a.type === 15).map(a => a.data).slice(0, 5),
      spf: (txtRes.Answer || []).some(a => /v=spf1/i.test(a.data || '')),
      at: Date.now()
    };
    dohCache[clean] = out;
    return out;
  } catch (e) {
    return { domain: clean, error: e.message, at: Date.now() };
  }
}

// ── Message router (gated on hydration) ──────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  Promise.resolve(stateReady).catch(() => {}).then(() => handleMessage(msg, sender, sendResponse));
  return true;
});

function handleMessage(msg, sender, sendResponse) {
  const t = msg && msg.type;

  if (t === 'EDU_GET_CONTEXT') {
    // Content script asking for the plan + adapter selectors.
    sendResponse({ plan: plan || { boards: [], subjects: [], codes: [], formats: [], exclusions: [] }, adapters,
      social: socialScan && sender.tab && sender.tab.id === socialScan.tabId ? socialScan : null });
    return;
  }

  if (t === 'EDU_PAGE_RESULT') {
    // Handled by the per-item listener inside processUrl/processTab; also
    // accept results from a manual "scan active tab" without a run.
    if (!running && sender.tab && msg.leads) {
      saveLeads(msg.leads, msg.url).then(stats => {
        log('Active-tab scan: ' + stats.fresh + ' new lead(s)' + describeSkipped(msg.skippedPosts), stats.fresh ? 'ok' : 'info');
        pushState();
        notify({ type: 'EDU_SCAN_DONE', fresh: stats.fresh, dupes: stats.dupes, detail: describeSkipped(msg.skippedPosts) });
      });
    } else if (!running && sender.tab && (msg.skipped || msg.blocked)) {
      log('Page not scanned (' + (msg.reason || 'unknown') + ')', 'warn');
      notify({ type: 'EDU_SCAN_DONE', reason: msg.reason || 'unknown' });
    }
    if (sender.tab && socialScan && sender.tab.id === socialScan.tabId) socialScan = null;
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_START') {
    (async () => {
      if (running) { sendResponse({ ok: false, error: 'already-running' }); return; }
      plan = EduPlanner.normalizePlan(msg.plan);
      runId = 'run-' + Date.now().toString(36);
      queue = [];
      runFresh = 0;
      discoveredCount = 0;
      if (msg.sources.discover) {
        const disc = EduPlanner.buildDiscoveryQueries(plan);
        disc.urls.forEach(u => queue.push({ url: u, discovery: true }));
        if (disc.urls.length) log('Auto-discover: ' + disc.queries.length + ' search quer' + (disc.queries.length === 1 ? 'y' : 'ies') + ' → ' + disc.urls.length + ' search page(s): ' + disc.queries.join(' | '), 'info');
      }
      if (msg.sources.includeTabs) {
        const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
        tabs.forEach(tb => { if (!tb.url.startsWith('chrome') && !EduSocial.platformOf(tb.url) && !EduSocial.isMessagesUrl(tb.url)) queue.push({ tabId: tb.id, url: '', label: tb.title }); });
      }
      (msg.sources.urls || []).forEach(u => {
        const v = String(u).trim();
        if (!/^https?:\/\//i.test(v)) return;
        // Runs never open social sites with the user's account.
        if (EduSocial.platformOf(v)) { log('Skipped ' + v + ' — use the Social page for this site', 'skip'); return; }
        queue.push({ url: v });
      });
      if (msg.sources.activeTab) {
        const [tb] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tb && /^https?:/.test(tb.url || '') && !EduSocial.platformOf(tb.url)) queue.unshift({ tabId: tb.id, url: '' });
      }
      if (!queue.length) { sendResponse({ ok: false, error: 'empty-queue' }); return; }
      queueIndex = 0;
      sessionCount = 0;
      stopFlag = false;
      paused = false;
      running = true;
      runToken++;
      await EduDB.put('runs', { id: runId, plan, status: 'running', createdAt: Date.now(), queueSize: queue.length });
      await saveCheckpoint('running');
      log('Run started — ' + queue.length + ' item(s), plan: ' + EduPlanner.planSummary(plan), 'ok');
      pushState();
      sendResponse({ ok: true, runId, queueSize: queue.length });
      runLoop(runToken);
    })();
    return;
  }

  if (t === 'EDU_PAUSE') {
    if (running && !paused) { paused = true; saveCheckpoint('paused'); log('Run paused', 'warn'); pushState(); }
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_RESUME_LIVE') {
    if (running && paused) { paused = false; log('Run resumed', 'ok'); pushState(); }
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_STOP') {
    if (running) {
      stopFlag = true;
      paused = false;
      runToken++;           // cancel in-flight item
      running = false;
      keepAlive(false);
      createdTabIds.forEach(id => chrome.tabs.remove(id).catch(() => {}));
      createdTabIds.clear();
      saveCheckpoint('stopped');
      log('Run stopped by user', 'warn');
      pushState();
    }
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_RESUME_CHECKPOINT') {
    (async () => {
      const cp = await EduDB.get('checkpoints', 'current');
      if (!cp || !cp.queue || cp.queueIndex >= cp.queue.length || cp.status === 'done') {
        sendResponse({ ok: false, error: 'no-checkpoint' });
        notify({ type: 'EDU_STATE', state: publicState() });
        return;
      }
      if (running) { sendResponse({ ok: false, error: 'already-running' }); return; }
      plan = EduPlanner.normalizePlan(cp.plan);
      runId = cp.runId;
      queue = cp.queue;
      queueIndex = cp.queueIndex;
      sessionCount = cp.sessionCount || 0;
      stopFlag = false;
      paused = false;
      running = true;
      runToken++;
      log('Resumed from checkpoint at item ' + (queueIndex + 1) + '/' + queue.length, 'ok');
      pushState();
      sendResponse({ ok: true });
      runLoop(runToken);
    })();
    return;
  }

  if (t === 'EDU_GET_STATE') {
    (async () => {
      const cp = await EduDB.get('checkpoints', 'current');
      sendResponse({
        state: publicState(),
        resumable: !!(cp && cp.queue && cp.queueIndex < cp.queue.length && cp.status !== 'done' && !running),
        checkpointAt: cp ? cp.savedAt : null,
        dailyUsed: await dailyUsed(),
        settings
      });
    })();
    return;
  }

  if (t === 'EDU_SETTINGS') {
    settings = Object.assign(settings, msg.settings || {});
    EduDB.localSet({ eduSettings: settings }).then(async () => {
      if (settings.remoteAdapterUrl) {
        const remote = await EduAdapters.loadRemote(settings.remoteAdapterUrl,
          (k, d) => EduDB.localGet(k, d), (o) => EduDB.localSet(o));
        adapters = EduAdapters.mergeAdapters(EduAdapters.DEFAULT_ADAPTERS, remote);
      } else {
        adapters = EduAdapters.DEFAULT_ADAPTERS;
      }
      sendResponse({ ok: true });
    });
    return;
  }

  if (t === 'EDU_SCAN_ACTIVE') {
    (async () => {
      const [tb] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tb || !/^https?:/.test(tb.url || '')) { sendResponse({ ok: false, error: 'not-a-webpage' }); return; }
      const platform = EduSocial.platformOf(tb.url);
      if (platform) {
        if (running) { sendResponse({ ok: false, error: 'run-active' }); return; }
        if (!platform.scan) { sendResponse({ ok: false, error: 'linkedin' }); return; }
        if (!settings.socialScan) { sendResponse({ ok: false, error: 'social-not-allowed' }); return; }
        socialScan = { tabId: tb.id, own: !!msg.own };
      }
      if (msg.plan && !running) plan = EduPlanner.normalizePlan(msg.plan);
      try {
        await chrome.scripting.executeScript({ target: { tabId: tb.id }, files: ['planner.js', 'adapters.js', 'social.js', 'content.js'] });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message });
      }
    })();
    return;
  }

  if (t === 'EDU_DOH_VERIFY') {
    dohVerify(msg.domain).then(out => {
      if (msg.leadKey && !out.error) {
        EduDB.get('leads', msg.leadKey).then(lead => {
          if (lead) { lead.verify = out; EduDB.put('leads', lead); }
        });
      }
      sendResponse(out);
    });
    return;
  }

  if (t === 'EDU_LEAD_UPDATE') {
    EduDB.get('leads', msg.key).then(lead => {
      if (!lead) { sendResponse({ ok: false }); return; }
      Object.assign(lead, msg.patch || {});
      EduDB.put('leads', lead).then(() => sendResponse({ ok: true }));
    });
    return;
  }

  if (t === 'EDU_LEAD_TRASH') {
    EduDB.get('leads', msg.key).then(async lead => {
      if (lead) {
        await EduDB.put('trash', Object.assign({}, lead, { deletedAt: Date.now() }));
        await EduDB.del('leads', msg.key);
        leadCount = Math.max(0, leadCount - 1);
      }
      sendResponse({ ok: true });
      pushState();
    });
    return;
  }

  if (t === 'EDU_TRASH_RESTORE') {
    EduDB.get('trash', msg.key).then(async item => {
      if (item) {
        const lead = Object.assign({}, item);
        delete lead.deletedAt;
        await EduDB.put('leads', lead);
        await EduDB.del('trash', msg.key);
        leadCount++;
      }
      sendResponse({ ok: true });
      pushState();
    });
    return;
  }

  if (t === 'EDU_TRASH_PURGE') {
    (msg.key ? EduDB.del('trash', msg.key) : EduDB.clear('trash')).then(() => sendResponse({ ok: true }));
    return;
  }

  if (t === 'EDU_DNC_ADD') {
    const value = String(msg.value || '').trim().toLowerCase();
    if (!value) { sendResponse({ ok: false }); return; }
    EduDB.put('dnc_list', {
      key: EduPlanner.djb2('dnc|' + value),
      value,
      reason: String(msg.reason || 'manual').slice(0, 120),
      addedAt: Date.now()
    }).then(() => sendResponse({ ok: true }));
    return;
  }

  if (t === 'EDU_DNC_REMOVE') {
    EduDB.del('dnc_list', msg.key).then(() => sendResponse({ ok: true }));
    return;
  }

  sendResponse({ ok: false, error: 'unknown-message' });
}
