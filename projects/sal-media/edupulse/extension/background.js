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
const SLOW_PAGE_MS = 15000;           // stop waiting for 'complete' and read what is there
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
let createdTabIds = new Set();
const manualScans = new Map();   // tabId -> { plan, own, social } for user-clicked page scans
let starting = false;            // guards against a double click on Start or Resume
let runSeen = new Set();         // every lead key met this run, new or already known
let dailyCount = 0;
const MAX_AUTO_RESUMES = 5;      // per run, after the browser stops this worker
const PAGE_FILES = ['planner.js', 'adapters.js', 'social.js', 'content.js'];
let runFresh = 0;                // leads created during the current run
let discoveredCount = 0;         // harvested result links enqueued this run
const DISCOVERY_CAP = 24;        // max harvested pages per run
const REQUEST_PAGES_PER_HOST = 5; // request boards hold many separate posts
let keepAliveTimer = null;
let lastDohAt = 0;
const dohCache = {};             // domain -> {mx, spf, at}

// ── Boot / hydration ─────────────────────────────────────────────────────────
// Chrome can stop a worker at any time. chrome.storage.session outlives the
// worker but not the browser, so its note tells a crash from a restart: after a
// crash the run carries on by itself, after a restart it waits for Resume.
function sessionStore(method, arg) {
  return new Promise(resolve => {
    try {
      if (!chrome.storage.session) { resolve({}); return; }
      Promise.resolve(chrome.storage.session[method](arg)).then(r => resolve(r || {}), () => resolve({}));
    } catch (e) { resolve({}); }
  });
}
let liveRestarts = 0;
function noteLive() {
  return sessionStore('set', { eduRun: { runId, restarts: liveRestarts, tabs: [...createdTabIds] } });
}
function clearLive() {
  liveRestarts = 0;
  try { if (chrome.alarms) chrome.alarms.clear('edu-watchdog'); } catch (e) {}
  return sessionStore('remove', 'eduRun');
}
function armWatchdog() {
  try { if (chrome.alarms) chrome.alarms.create('edu-watchdog', { periodInMinutes: 1 }); } catch (e) {}
}
// The alarm's only job is to wake the worker; boot() does the recovery.
if (chrome.alarms && chrome.alarms.onAlarm) chrome.alarms.onAlarm.addListener(() => {});

function cleanSettings(raw) {
  const r = raw || {}, num = (v, d, max) => Math.max(1, Math.min(max, parseInt(v, 10) || d));
  return {
    sessionCap: num(r.sessionCap, DEFAULT_SESSION_CAP, 2000),
    dailyCap: num(r.dailyCap, DEFAULT_DAILY_CAP, 5000),
    pauseOnTabSwitch: r.pauseOnTabSwitch === true,
    dohEnabled: r.dohEnabled === true,
    byokEnabled: r.byokEnabled === true,
    socialScan: r.socialScan === true,
    remoteAdapterUrl: /^https:\/\//i.test(r.remoteAdapterUrl || '') ? String(r.remoteAdapterUrl) : ''
  };
}

async function loadAdapters() {
  if (!settings.remoteAdapterUrl) { adapters = EduAdapters.DEFAULT_ADAPTERS; return; }
  const remote = await EduAdapters.loadRemote(settings.remoteAdapterUrl,
    (k, d) => EduDB.localGet(k, d), (o) => EduDB.localSet(o));
  adapters = EduAdapters.mergeAdapters(EduAdapters.DEFAULT_ADAPTERS, remote);
}

async function boot() {
  const stored = await EduDB.localGetMany(['eduSettings', 'eduDaily']);
  if (stored.eduSettings) settings = cleanSettings(stored.eduSettings);
  leadCount = await EduDB.count('leads').catch(() => 0);
  dailyCount = await dailyUsed();
  // Never awaited: a slow or dead config host must not hold up the extension.
  loadAdapters().catch(() => {});

  const live = (await sessionStore('get', 'eduRun')).eduRun;
  if (live) {
    for (const id of live.tabs || []) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (tab && !tab.active) await chrome.tabs.remove(id).catch(() => {});
    }
  }
  const cp = await EduDB.get('checkpoints', 'current').catch(() => null);
  if (!cp || cp.status !== 'running') return;
  if (live && live.runId === cp.runId && (live.restarts || 0) < MAX_AUTO_RESUMES) {
    liveRestarts = (live.restarts || 0) + 1;
    loadCheckpoint(cp);
    log('Carrying on after Chrome paused the extension — item ' + (queueIndex + 1) + '/' + queue.length, 'info');
    launch();
  } else {
    cp.status = 'paused';
    await EduDB.put('checkpoints', cp);
  }
}
let stateReady = boot();

chrome.runtime.onInstalled.addListener(() => { seedTemplates().catch(() => {}); createMenu(); });
chrome.runtime.onStartup.addListener(() => {});   // wakes the worker so boot() runs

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
  const usePlan = EduPlanner.normalizePlan((draft && draft.plan) || plan || null);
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
    if (info.menuItemId === 'edu-save-selection') {
      return saveSelection(info, tab).catch(e => { log('Could not save the selection: ' + (e && e.message), 'err'); flashBadge('✕', '#b45309'); });
    }
  });
}

async function seedTemplates() {
  const rows = await EduDB.getAll('templates');
  await EduDB.bulkPut('templates', EduPlanner.refreshTemplates(rows));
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
    dailyUsed: dailyCount,
    planSummary: plan ? EduPlanner.planSummary(plan) : '',
    planHash: plan ? plan.planHash : '',
    backoffs: Object.fromEntries(Object.entries(backoffs).filter(([, b]) => b.until > Date.now()).map(([d, b]) => [d, b.until]))
  };
}

// ── Daily cap bookkeeping ────────────────────────────────────────────────────
function today() {              // the user's own day, not UTC
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
async function dailyUsed() {
  const d = await EduDB.localGet('eduDaily', null);
  return d && d.date === today() ? d.count : 0;
}

async function bumpDaily() {
  dailyCount = (await dailyUsed()) + 1;
  await EduDB.localSet({ eduDaily: { date: today(), count: dailyCount } });
}

// ── Checkpoints ──────────────────────────────────────────────────────────────
async function saveCheckpoint(status) {
  await EduDB.put('checkpoints', {
    id: 'current',
    status,
    plan, runId,
    queue, queueIndex,
    sessionCount, runFresh, discoveredCount,
    seen: [...runSeen].slice(0, 5000),
    savedAt: Date.now()
  }).catch(e => log('Could not save the checkpoint: ' + (e && e.message), 'err'));
  notify({ type: 'EDU_CHECKPOINT', at: Date.now(), status });
}

function loadCheckpoint(cp) {
  plan = EduPlanner.normalizePlan(cp.plan);
  runId = cp.runId;
  queue = cp.queue;
  queueIndex = cp.queueIndex || 0;
  sessionCount = cp.sessionCount || 0;
  runFresh = cp.runFresh || 0;
  discoveredCount = cp.discoveredCount || 0;
  runSeen = new Set(cp.seen || []);
}

// Start the loop on whatever is loaded in the queue.
function launch() {
  stopFlag = false;
  paused = false;
  running = true;
  runToken++;
  noteLive();
  armWatchdog();
  const token = runToken;
  runLoop(token).catch(e => {
    log('The run hit an error: ' + (e && e.message), 'err');
    if (token === runToken) finishRun('error').catch(() => {});
  });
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
  const touchPts = preferredContact(lead, p) ? 15 : (lead.email ? 6 : 0) + (lead.whatsapp ? 6 : 0) + (lead.phone ? 2 : 0) + (lead.social ? 1 : 0);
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

// Does the lead offer a contact type the user asked for in the plan?
function preferredContact(lead, p) {
  return (p.touchpoints || []).some(t => t === 'phone' ? lead.phone || lead.whatsapp : t !== 'website' && lead[t]);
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
    { label: 'Contact in post', pts: preferredContact(lead, p) ? 10 : lead.email || lead.whatsapp || lead.phone ? ((p.touchpoints || []).length ? 5 : 10) : 0, max: 10 },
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

// One comparable form for anything a person might paste into the DNC list.
function dncForm(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return '';
  if (/^[^\s@/]+@[^\s@/]+\.[a-z]{2,24}$/.test(v)) return v;
  if (/^[+\d][\d\s().-]{6,}$/.test(v)) return 'tel:' + v.replace(/\D/g, '').replace(/^00/, '').slice(-9);
  if (v[0] === '@') return v;
  return v.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/#.*$/, '').replace(/\/+$/, '');
}

async function dncIndex() {
  return new Map((await EduDB.getAll('dnc_list')).map(e => [dncForm(e.value), e]));
}

function dncMatch(lead, index) {
  const values = [lead.email, lead.whatsapp, lead.phone, lead.social, lead.domain, lead.url,
    lead.email ? lead.email.split('@')[1] : ''];
  for (const v of values) {
    const hit = v && index.get(dncForm(v));
    if (hit) return hit;
  }
  return null;
}

async function trashLead(lead) {
  await EduDB.put('trash', Object.assign({}, lead, { deletedAt: Date.now() }));
  await EduDB.del('leads', lead.key);
  leadCount = Math.max(0, leadCount - 1);
}

async function saveLeads(rawLeads, pageUrl, origin) {
  const usePlan = origin ? origin.plan : plan;
  let fresh = 0, dupes = 0, dnc = 0, excluded = 0;
  const dncList = await dncIndex();
  for (const raw of rawLeads || []) {
    if (raw.excluded) { excluded++; log('Skipped (exclusion "' + raw.excluded + '"): ' + raw.name, 'skip'); continue; }
    const key = leadKey(raw);
    if (!origin) runSeen.add(key);
    const hit = dncMatch(raw, dncList);
    if (hit) { dnc++; log('Skipped (DNC: ' + (hit.reason || 'listed') + '): ' + raw.name, 'skip'); continue; }
    const existing = await EduDB.get('leads', key);
    if (existing) { dupes++; continue; }
    const inTrash = await EduDB.get('trash', key);
    if (inTrash) { dupes++; continue; }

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
    let settled = false, tabId = null, injected = false, slowTimer = null, failsafe = null;

    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(failsafe);
      clearTimeout(slowTimer);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.runtime.onMessage.removeListener(onResult);
      if (tabId !== null) {
        createdTabIds.delete(tabId);
        chrome.tabs.remove(tabId).catch(() => {});
        if (running) noteLive();
      }
      resolve(out);
    };
    const inject = async (delay) => {
      if (injected) return;
      injected = true;
      await sleep(delay);
      if (settled || token !== runToken) return;
      try {
        await chrome.scripting.executeScript({ target: { tabId }, files: PAGE_FILES });
      } catch (e) {
        finish({ skipped: true, reason: 'could not read page: ' + (e && e.message) });
      }
    };
    const onResult = (msg, sender) => {
      if (msg && msg.type === 'EDU_PAGE_RESULT' && sender.tab && sender.tab.id === tabId) finish(msg);
    };
    const onRemoved = (id) => { if (id === tabId) finish({ skipped: true, reason: 'tab-closed' }); };
    const onUpdated = (id, info) => { if (id === tabId && info.status === 'complete') inject(SETTLE_MS); };

    failsafe = setTimeout(() => finish({ skipped: true, reason: 'timeout' }), PAGE_TIMEOUT_MS);
    chrome.runtime.onMessage.addListener(onResult);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.onUpdated.addListener(onUpdated);

    chrome.tabs.create({ url, active: false }).then(async tab => {
      if (settled || token !== runToken) {
        chrome.tabs.remove(tab.id).catch(() => {});
        finish({ skipped: true, reason: 'cancelled' });
        return;
      }
      tabId = tab.id;
      createdTabIds.add(tabId);
      noteLive();
      // Some pages never finish loading (ads, chat widgets): read them anyway.
      slowTimer = setTimeout(() => inject(0), SLOW_PAGE_MS);
      // The page may have finished before we knew its tab id.
      const now = await chrome.tabs.get(tabId).catch(() => null);
      if (now && now.status === 'complete' && /^https?:/.test(now.url || '')) inject(SETTLE_MS);
    }).catch(e => finish({ skipped: true, reason: 'could not open tab: ' + (e && e.message) }));
  });
}

// Extract from an already-open tab (sources: open tabs / active tab).
async function processTab(item, token) {
  const { tabId } = item;
  // Tab ids are reused after a browser restart, so make sure it is still the
  // page the user chose before reading it.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { skipped: true, reason: 'tab-closed' };
  if (item.pageUrl && domainOf(tab.url || '') !== domainOf(item.pageUrl)) return { skipped: true, reason: 'tab now shows another site' };
  if (token !== runToken) return { skipped: true, reason: 'cancelled' };
  return new Promise((resolve) => {
    let settled = false, failsafe = null;
    const onResult = (msg, sender) => {
      if (msg && msg.type === 'EDU_PAGE_RESULT' && sender.tab && sender.tab.id === tabId) finish(msg);
    };
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(failsafe);
      chrome.runtime.onMessage.removeListener(onResult);
      resolve(out);
    };
    failsafe = setTimeout(() => finish({ skipped: true, reason: 'timeout' }), PAGE_TIMEOUT_MS);
    chrome.runtime.onMessage.addListener(onResult);
    chrome.scripting.executeScript({ target: { tabId }, files: PAGE_FILES })
      .catch(e => finish({ skipped: true, reason: 'could not read page: ' + (e && e.message) }));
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
  let reason = 'done';
  while (queueIndex < queue.length) {
    if (token !== runToken || stopFlag) break;
    while (paused && token === runToken && !stopFlag) await sleep(500);
    if (token !== runToken || stopFlag) break;

    if (sessionCount >= settings.sessionCap) { log('Session cap reached (' + settings.sessionCap + ')', 'warn'); reason = 'session-cap'; break; }
    if (await dailyUsed() >= settings.dailyCap) { reason = 'daily-cap'; log('Daily cap reached (' + settings.dailyCap + ')', 'warn'); break; }
    if (plan && plan.targetCount) {
      const planLeads = await EduDB.getAllByIndex('leads', 'runId', runId).catch(() => []);
      if (planLeads.length >= plan.targetCount) { log('Target count reached (' + plan.targetCount + ')', 'ok'); reason = 'target'; break; }
    }

    const item = queue[queueIndex];
    const domain = domainOf(item.url || item.pageUrl || '') || 'tab';
    // A search engine that keeps refusing is dropped for this run instead of
    // waiting out ever longer backoffs for each remaining query.
    if (item.discovery && backoffs[domain] && backoffs[domain].strikes >= 2) {
      log(domain + ' is refusing searches — skipping its remaining queries', 'warn');
      queueIndex++;
      continue;
    }
    if (item.url) await rateGate(domain);
    if (token !== runToken || stopFlag) break;

    log('Scanning ' + (item.url || 'your open tab: ' + (item.label || domain)), 'info');
    pushState();

    const result = item.url
      ? await processUrl(item.url, token)
      : await processTab(item, token);

    if (token !== runToken) break;

    if (result.blocked) {
      const again = !!item.url && !item.retried;
      if (item.url) strike(domain);
      // Requeue once at the end so one block does not lose the item.
      if (again) { item.retried = true; queue.push(Object.assign({}, item)); }
      log('Blocked by ' + domain + ' (' + (result.reason || 'block-page') + ')' + (again ? ' — will try once more later' : ''), 'warn');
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
  await finishRun(reason);
}

// Every way a run can end goes through here, so nothing is left half-running.
async function finishRun(reason) {
  running = false;
  paused = false;
  keepAlive(false);
  clearLive();
  const finished = reason === 'done' || reason === 'target';
  await saveCheckpoint(finished ? 'done' : reason === 'stopped' ? 'stopped' : 'paused');
  if (reason === 'done') await writeSnapshot().catch(() => {});
  await closeRunRecord(reason).catch(() => {});
  const count = runFresh + ' new lead(s) this run';
  log(finished ? 'Run complete — ' + count : reason === 'stopped' ? 'Run stopped by you — ' + count
    : reason === 'error' ? 'Run paused after an error. Press Resume to continue.'
      : 'Run paused at your ' + (reason === 'daily-cap' ? 'daily' : 'session') + ' cap. Press Resume to continue.', finished ? 'ok' : 'warn');
  if (reason === 'done' && runFresh === 0) {
    log(EduPlanner.isRequestMode(plan)
      ? '0 new parent requests. Try fewer chips (one subject, one country), or use the Social page'
      : '0 new leads: enable "Auto-discover" on the Plan view, or queue specific public directory/community URLs', 'warn');
  }
  notify({ type: 'EDU_RUN_DONE', finished, reason, fresh: runFresh });
  pushState();
}

async function closeRunRecord(status) {
  const rec = await EduDB.get('runs', runId);
  if (rec) await EduDB.put('runs', Object.assign(rec, { status, fresh: runFresh, finishedAt: Date.now() }));
  await EduDB.prune('runs', 'createdAt', 50);
  await EduDB.prune('snapshots', 'at', 50);
}

// ── Snapshots & diffing ──────────────────────────────────────────────────────
async function writeSnapshot() {
  if (!plan) return;
  // Leads met this run, including ones already saved by an earlier run.
  const keys = [...runSeen];
  const prev = (await EduDB.getAllByIndex('snapshots', 'planHash', plan.planHash).catch(() => []))
    .sort((a, b) => b.at - a.at)[0];
  const prevKeys = new Set(prev ? prev.keys : []);
  const added = keys.filter(k => !prevKeys.has(k)).length;
  const removed = prev ? prev.keys.filter(k => !runSeen.has(k)).length : 0;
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
  Promise.resolve(stateReady).catch(() => {})
    .then(() => handleMessage(msg, sender, sendResponse))
    .catch(e => {
      starting = false;
      log('Something went wrong (' + (msg && msg.type) + '): ' + (e && e.message), 'err');
      sendResponse({ ok: false, error: (e && e.message) || 'error' });
    });
  return true;
});

async function handleMessage(msg, sender, sendResponse) {
  const t = msg && msg.type;

  // Scripts running inside web pages may only ask for the plan and report back;
  // everything else must come from EduPulse's own pages.
  const fromPage = sender && sender.tab && !String(sender.url || '').startsWith('chrome-extension://');
  if (fromPage && t !== 'EDU_GET_CONTEXT' && t !== 'EDU_PAGE_RESULT') { sendResponse({ ok: false, error: 'not-allowed' }); return; }

  if (t === 'EDU_GET_CONTEXT') {
    // Content script asking for the plan + adapter selectors.
    const scan = sender.tab ? manualScans.get(sender.tab.id) : null;
    sendResponse({
      plan: (scan && scan.plan) || plan || EduPlanner.normalizePlan({}), adapters,
      social: scan && scan.social ? { own: scan.own } : null
    });
    return;
  }

  if (t === 'EDU_PAGE_RESULT') {
    // Run items are picked up by the listener inside processUrl/processTab.
    // Here we only take results for pages the user asked to scan by hand.
    const tabId = sender.tab ? sender.tab.id : null;
    const scan = manualScans.get(tabId);
    sendResponse({ ok: true });
    if (!scan) return;
    manualScans.delete(tabId);
    if (msg.skipped || msg.blocked || msg.harvested) {
      const reason = msg.harvested ? 'search-page' : msg.reason || 'unknown';
      log('Page not scanned (' + reason + ')', 'warn');
      notify({ type: 'EDU_SCAN_DONE', reason });
      return;
    }
    const stats = await saveLeads(msg.leads, msg.url, { plan: scan.plan, runId: 'scanned-by-hand' });
    const detail = describeSkipped(msg.skippedPosts);
    log('Page scan: ' + stats.fresh + ' new lead(s)' + (stats.dupes ? ', ' + stats.dupes + ' already saved' : '') +
      (stats.dnc ? ', ' + stats.dnc + ' on your DNC list' : '') + (stats.excluded ? ', ' + stats.excluded + ' excluded' : '') + detail, stats.fresh ? 'ok' : 'info');
    pushState();
    notify({ type: 'EDU_SCAN_DONE', fresh: stats.fresh, dupes: stats.dupes, detail });
    return;
  }

  if (t === 'EDU_START') {
    if (running || starting) { sendResponse({ ok: false, error: 'already-running' }); return; }
    const nextPlan = EduPlanner.normalizePlan(msg.plan);
    const sources = msg.sources || {};
    if (!nextPlan) { sendResponse({ ok: false, error: 'no-plan' }); return; }
    starting = true;      // before anything is awaited, or a double click gets through
    if (await dailyUsed() >= settings.dailyCap) { starting = false; sendResponse({ ok: false, error: 'daily-cap' }); return; }
    // Built separately, so a start with nothing to scan keeps the old checkpoint.
    const next = [];
    if (sources.discover) {
      const disc = EduPlanner.buildDiscoveryQueries(nextPlan);
      disc.urls.forEach(u => next.push({ url: u, discovery: true }));
      if (disc.urls.length) log('Auto-discover: ' + disc.queries.length + ' search quer' + (disc.queries.length === 1 ? 'y' : 'ies') + ' → ' + disc.urls.length + ' search page(s): ' + disc.queries.join(' | '), 'info');
    }
    const usableTab = tb => tb && /^https?:/.test(tb.url || '') && !EduSocial.platformOf(tb.url) && !EduSocial.isMessagesUrl(tb.url);
    const asItem = tb => ({ tabId: tb.id, url: '', pageUrl: tb.url, label: tb.title });
    if (sources.includeTabs) {
      (await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })).filter(usableTab).forEach(tb => next.push(asItem(tb)));
    }
    const listed = new Set();
    (sources.urls || []).forEach(u => {
      const v = String(u).trim();
      if (!/^https?:\/\//i.test(v) || listed.has(v)) return;
      listed.add(v);
      // Runs never open social sites with the user's account.
      if (EduSocial.platformOf(v)) { log('Skipped ' + v + ' — use the Social page for this site', 'skip'); return; }
      next.push({ url: v });
    });
    if (sources.activeTab) {
      const [tb] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (usableTab(tb) && !next.some(i => i.tabId === tb.id)) next.unshift(asItem(tb));
    }
    if (!next.length) { starting = false; sendResponse({ ok: false, error: 'empty-queue' }); return; }

    plan = nextPlan;
    runId = 'run-' + Date.now().toString(36);
    queue = next;
    queueIndex = 0;
    sessionCount = 0;
    runFresh = 0;
    discoveredCount = 0;
    runSeen = new Set();
    liveRestarts = 0;
    await EduDB.put('runs', { id: runId, plan, status: 'running', createdAt: Date.now(), queueSize: queue.length });
    await saveCheckpoint('running');
    log('Run started — ' + queue.length + ' item(s), plan: ' + EduPlanner.planSummary(plan), 'ok');
    starting = false;
    launch();
    pushState();
    sendResponse({ ok: true, runId, queueSize: queue.length });
    return;
  }

  if (t === 'EDU_PAUSE') {
    if (running && !paused) { paused = true; saveCheckpoint('paused'); log('Run paused', 'warn'); pushState(); }
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_RESUME_LIVE') {
    if (running && paused) { paused = false; saveCheckpoint('running'); log('Run resumed', 'ok'); pushState(); }
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_STOP') {
    if (running) {
      stopFlag = true;
      runToken++;           // cancel the in-flight item
      createdTabIds.forEach(id => chrome.tabs.remove(id).catch(() => {}));
      createdTabIds.clear();
      await finishRun('stopped');
    }
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_RESUME_CHECKPOINT') {
    if (running || starting) { sendResponse({ ok: false, error: 'already-running' }); return; }
    starting = true;
    const cp = await EduDB.get('checkpoints', 'current');
    if (!cp || !cp.queue || cp.queueIndex >= cp.queue.length || cp.status === 'done') {
      starting = false;
      sendResponse({ ok: false, error: 'no-checkpoint' });
      pushState();
      return;
    }
    if (await dailyUsed() >= settings.dailyCap) { starting = false; sendResponse({ ok: false, error: 'daily-cap' }); return; }
    loadCheckpoint(cp);
    // Pressing Resume after the session cap starts a fresh session.
    if (sessionCount >= settings.sessionCap) sessionCount = 0;
    liveRestarts = 0;
    log('Resumed from checkpoint at item ' + (queueIndex + 1) + '/' + queue.length, 'ok');
    starting = false;
    launch();
    await saveCheckpoint('running');
    pushState();
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_RELOAD') {          // a backup was just restored
    leadCount = await EduDB.count('leads');
    pushState();
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_GET_STATE') {
    const cp = await EduDB.get('checkpoints', 'current');
    dailyCount = await dailyUsed();
    sendResponse({
      state: publicState(),
      resumable: !!(cp && cp.queue && cp.queueIndex < cp.queue.length && cp.status !== 'done' && !running),
      checkpointAt: cp ? cp.savedAt : null,
      dailyUsed: dailyCount,
      settings
    });
    return;
  }

  if (t === 'EDU_SETTINGS') {
    const before = settings.remoteAdapterUrl;
    settings = cleanSettings(Object.assign({}, settings, msg.settings));
    await EduDB.localSet({ eduSettings: settings });
    if (settings.remoteAdapterUrl !== before) loadAdapters().catch(() => {});
    pushState();
    sendResponse({ ok: true, settings });
    return;
  }

  if (t === 'EDU_SCAN_ACTIVE') {
    const [tb] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tb || !/^https?:/.test(tb.url || '')) { sendResponse({ ok: false, error: 'not-a-webpage' }); return; }
    const platform = EduSocial.platformOf(tb.url);
    if (platform && !platform.scan) { sendResponse({ ok: false, error: 'linkedin' }); return; }
    if (platform && !settings.socialScan) { sendResponse({ ok: false, error: 'social-not-allowed' }); return; }
    manualScans.set(tb.id, { plan: EduPlanner.normalizePlan(msg.plan) || plan || EduPlanner.normalizePlan({}), own: !!msg.own, social: !!platform });
    try {
      await chrome.scripting.executeScript({ target: { tabId: tb.id }, files: PAGE_FILES });
      sendResponse({ ok: true });
    } catch (e) {
      manualScans.delete(tb.id);
      sendResponse({ ok: false, error: (e && e.message) || 'unknown' });
    }
    return;
  }

  if (t === 'EDU_DOH_VERIFY') {
    const out = await dohVerify(msg.domain);
    const lead = msg.leadKey && !out.error ? await EduDB.get('leads', msg.leadKey) : null;
    if (lead) await EduDB.put('leads', Object.assign(lead, { verify: out }));
    sendResponse(out);
    return;
  }

  if (t === 'EDU_LEAD_UPDATE') {
    const lead = await EduDB.get('leads', msg.key);
    if (!lead) { sendResponse({ ok: false, error: 'gone' }); return; }
    const patch = {};
    ['stage', 'followUpAt', 'notes'].forEach(k => { if (msg.patch && k in msg.patch) patch[k] = String(msg.patch[k]); });
    await EduDB.put('leads', Object.assign(lead, patch));
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_LEAD_TRASH') {
    const lead = await EduDB.get('leads', msg.key);
    if (lead) await trashLead(lead);
    sendResponse({ ok: true });
    pushState();
    return;
  }

  if (t === 'EDU_TRASH_RESTORE') {
    const item = await EduDB.get('trash', msg.key);
    if (item && dncMatch(item, await dncIndex())) { sendResponse({ ok: false, error: 'dnc' }); return; }
    if (item) {
      const lead = Object.assign({}, item);
      delete lead.deletedAt;
      await EduDB.put('leads', lead);
      await EduDB.del('trash', msg.key);
      leadCount++;
    }
    sendResponse({ ok: true });
    pushState();
    return;
  }

  if (t === 'EDU_TRASH_PURGE') {
    await (msg.key ? EduDB.del('trash', msg.key) : EduDB.clear('trash'));
    sendResponse({ ok: true });
    return;
  }

  if (t === 'EDU_DNC_ADD') {
    const value = String(msg.value || '').trim().toLowerCase().slice(0, 500);
    if (!dncForm(value)) { sendResponse({ ok: false, error: 'empty' }); return; }
    await EduDB.put('dnc_list', {
      key: EduPlanner.djb2('dnc|' + dncForm(value)),
      value,
      reason: String(msg.reason || 'manual').slice(0, 120),
      addedAt: Date.now()
    });
    // Take the person out of the working list straight away as well.
    const index = await dncIndex();
    const hits = (await EduDB.getAll('leads')).filter(l => dncMatch(l, index));
    for (const l of hits) await trashLead(l);
    if (hits.length) notify({ type: 'EDU_LEADS_CHANGED' });
    log('Added to Do-Not-Contact' + (hits.length ? ' — moved ' + hits.length + ' saved lead(s) to Trash' : ''), 'ok');
    pushState();
    sendResponse({ ok: true, moved: hits.length });
    return;
  }

  if (t === 'EDU_DNC_REMOVE') {
    await EduDB.del('dnc_list', msg.key);
    sendResponse({ ok: true });
    return;
  }

  sendResponse({ ok: false, error: 'unknown-message' });
}
