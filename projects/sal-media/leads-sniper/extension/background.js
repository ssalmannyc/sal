'use strict';

// Leads Sniper - Background Service Worker (v4.9.0)
// Orchestrates multi-source scraping (Google Maps, Bing Maps, OpenStreetMap,
// Yelp API), persists leads, and runs the ENRICH pass (website emails +
// social profile URLs via public search results).
//
// v4.9.0 is the robustness release. New in this file:
//   - IndexedDB storage via lsdb.js, no more silent 10 MB wall
//   - per domain rate gate and exponential backoff, Nominatim held to 1 req/sec
//   - block and captcha detection that pauses the run instead of ending it
//   - remote selector config as data, with a staleness health monitor
//   - hardened email harvesting: mailto priority, obfuscation decoding,
//     wider path set, one internal hop, ranking, MX and disposable checks
//   - website discovery for leads that have none
//   - trash with restore, append across runs, checkpoint resume

importScripts('lsdb.js', 'i18n.js');

let leads = [];
let scraping = false;
let runBlocked = false;
let blockReason = '';
let skippedTotal = 0;
let jobs = [];          // [{ keyword, source }] flattened keywords x sources
let jobIndex = 0;
let runSpeed = 'fast';
let appendMode = false;
let tabIds = { google: null, bing: null };
let enriching = false;
let enrichAbort = false;
let keepAliveTimer = null;
let saveTimer = null;
let zeroYield = { google: 0, bing: 0 };
let jobStartCount = 0;
let defaultCountry = '';   // [4.10.0] ISO2 fallback for phone normalisation

const TRASH_MAX = 200;

const TAB_SOURCES = {
  google: {
    url: kw => 'https://www.google.com/maps/search/' + encodeURIComponent(kw) + '?hl=en',
    match: 'https://www.google.com/maps/*',
    file: 'content.js'
  },
  bing: {
    url: kw => 'https://www.bing.com/maps?q=' + encodeURIComponent(kw),
    match: 'https://www.bing.com/maps*',
    file: 'content-bing.js'
  }
};

// ── SELECTOR CONFIG ───────────────────────────────────────────────────────────
// Google and Bing change their markup without warning, which is the single
// most common way this extension breaks. Selectors are data, not code, so they
// can be refreshed from a hosted JSON file without shipping a new version.
// MV3 forbids remote code; remote data is explicitly allowed.
const DEFAULT_SELECTORS = {
  version: 'bundled-4.9.0',
  google: {
    feed: ['div[role="feed"]', '.m6QErb.DxyBCb.kA9KIf', '.m6QErb[aria-label]', '.section-result-content'],
    cards: ['div[role="feed"] > div > div > a', 'div.Nv2PK', 'div[jsaction*="placeCard"]'],
    cardRoot: 'div.Nv2PK',
    name: ['.qBF1Pd', '.fontHeadlineSmall', '[class*="fontHeadline"]'],
    rating: ['span.MW4etd'],
    reviews: ['span.UY7F9'],
    infoRow: ['.W4Efsd'],
    website: ['a[data-value="Website"]', 'a[aria-label*="website" i]'],
    placeLink: ['a.hfpxzc', 'a[href*="/maps/place/"]'],
    endMarker: ['p.fontBodyMedium > span', '[class*="noMore"]']
  },
  bing: {
    cards: ['a[data-entity]', '[data-entity]'],
    cardsFallback: ['.listings-item', '.taskItem', '.b_scard'],
    name: ['h2', '.lc_content h2', '[class*="title" i] b', '.b_dataList b', 'b'],
    scrollable: ['.taskView', '.overlay-taskpane', '.slideContainer']
  }
};
let selectorConfig = DEFAULT_SELECTORS;

function mergeSelectors(base, override) {
  const out = JSON.parse(JSON.stringify(base));
  if (!override || typeof override !== 'object') return out;
  ['google', 'bing'].forEach(src => {
    if (!override[src] || typeof override[src] !== 'object') return;
    Object.keys(override[src]).forEach(k => {
      const v = override[src][k];
      // Only accept the shapes we expect. A malformed or hostile config can
      // make selectors useless but can never introduce executable content.
      if (typeof v === 'string' || (Array.isArray(v) && v.every(x => typeof x === 'string'))) {
        out[src][k] = v;
      }
    });
  });
  if (typeof override.version === 'string') out.version = override.version;
  return out;
}

async function loadSelectorConfig() {
  const url = String(await LSDB.localGet('selectorUrl', '') || '').trim();
  if (!url || !/^https:\/\//i.test(url)) { selectorConfig = DEFAULT_SELECTORS; return; }

  const cached = await LSDB.localGet('selectorCache', null);
  if (cached && cached.at && (Date.now() - cached.at) < 6 * 3600 * 1000) {
    selectorConfig = mergeSelectors(DEFAULT_SELECTORS, cached.data);
    return;
  }
  try {
    const txt = await fetchText(url, 8000);
    const data = JSON.parse(txt);
    if (data && (data.google || data.bing)) {
      selectorConfig = mergeSelectors(DEFAULT_SELECTORS, data);
      await LSDB.localSet('selectorCache', { at: Date.now(), data });
      notifyPopup({ type: 'SOURCE_NOTE', note: 'Selector config loaded: ' + (selectorConfig.version || 'remote') });
    }
  } catch (e) {
    notifyPopup({ type: 'SOURCE_NOTE', note: 'Selector config fetch failed, using bundled defaults' });
    selectorConfig = DEFAULT_SELECTORS;
  }
}

// ── STORAGE ───────────────────────────────────────────────────────────────────
// Writes are debounced: a fast Google scroll can deliver several batches a
// second and each one used to trigger a full serialise of the whole array.
function saveLeads(immediate) {
  if (immediate) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    return flushSave();
  }
  if (saveTimer) return Promise.resolve();
  saveTimer = setTimeout(() => { saveTimer = null; flushSave(); }, 1200);
  return Promise.resolve();
}

async function flushSave() {
  try {
    await LSDB.set('leads', leads);
    await LSDB.localSet('scraping', scraping);
  } catch (e) { /* storage layer already falls back internally */ }
}

async function saveRunState() {
  await LSDB.localSet('runState', {
    jobs, jobIndex, runSpeed, appendMode,
    scraping, blocked: runBlocked, blockReason,
    at: Date.now()
  });
}

function notifyPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function leadKey(l) {
  return (l.name || '').toLowerCase() + '|' + (l.address || '').toLowerCase();
}

// "dentist in Lahore" -> { term: "dentist", location: "Lahore" }
function splitKeyword(kw) {
  const parts = String(kw || '').split(/\s+in\s+/i);
  if (parts.length >= 2) {
    return { term: parts[0].trim(), location: parts.slice(1).join(' in ').trim() };
  }
  return { term: String(kw || '').trim(), location: '' };
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ── RATE GATE AND BACKOFF ─────────────────────────────────────────────────────
// Nominatim's usage policy caps absolute maximum one request per second and
// bans clients that ignore it. Overpass asks for similar restraint. Everything
// else gets a modest floor so a long run does not look like a flood.
const MIN_INTERVAL = {
  'nominatim.openstreetmap.org': 1100,
  'overpass-api.de': 2000,
  'www.bing.com': 1200,
  'api.yelp.com': 400,
  'cloudflare-dns.com': 60,
  default: 300
};
const gateState = new Map(); // host -> { last, fails, until }

function hostOf(url) {
  try { return new URL(url).hostname; } catch (e) { return 'default'; }
}

function gateFor(host) {
  let g = gateState.get(host);
  if (!g) { g = { last: 0, fails: 0, until: 0 }; gateState.set(host, g); }
  return g;
}

async function gate(url) {
  const host = hostOf(url);
  const g = gateFor(host);
  const min = MIN_INTERVAL[host] !== undefined ? MIN_INTERVAL[host] : MIN_INTERVAL.default;
  const now = Date.now();
  const waitForBackoff = Math.max(0, g.until - now);
  const waitForRate = Math.max(0, (g.last + min) - now);
  const wait = Math.max(waitForBackoff, waitForRate);
  if (wait > 0) await sleep(wait);
  g.last = Date.now();
}

// Exponential, capped at five minutes. Successive failures against the same
// host back off hard rather than hammering a service that is already unhappy.
function noteFailure(url) {
  const g = gateFor(hostOf(url));
  g.fails = Math.min(g.fails + 1, 8);
  const delay = Math.min(1000 * Math.pow(2, g.fails), 300000);
  g.until = Date.now() + delay;
  return delay;
}

function noteSuccess(url) {
  const g = gateFor(hostOf(url));
  g.fails = 0;
  g.until = 0;
}

// ── BLOCK DETECTION ───────────────────────────────────────────────────────────
const BLOCK_MARKERS = /unusual traffic|detected unusual|are you a robot|not a robot|recaptcha|hcaptcha|verify you are (?:a )?human|access denied|temporarily blocked|too many requests|rate limit exceeded/i;

function looksBlocked(status, html) {
  if (status === 429 || status === 503 || status === 403) return true;
  if (!html) return false;
  return BLOCK_MARKERS.test(String(html).slice(0, 6000));
}

function pauseForBlock(reason) {
  if (runBlocked) return;
  runBlocked = true;
  blockReason = reason;
  scraping = false;
  setKeepAlive(enriching);
  saveLeads(true);
  saveRunState();
  Object.values(tabIds).forEach(id => {
    if (id) chrome.tabs.sendMessage(id, { type: 'STOP_SCRAPING' }).catch(() => {});
  });
  notifyPopup({
    type: 'RUN_BLOCKED',
    reason,
    jobIndex,
    jobTotal: jobs.length,
    leads: leads.length
  });
}

async function fetchText(url, ms, opts) {
  await gate(url);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 12000);
  try {
    const res = await fetch(url, Object.assign({ signal: ctrl.signal, redirect: 'follow' }, opts || {}));
    const body = await res.text();
    if (looksBlocked(res.status, body)) {
      noteFailure(url);
      const err = new Error('blocked:' + res.status);
      err.blocked = true;
      err.host = hostOf(url);
      throw err;
    }
    noteSuccess(url);
    return body;
  } catch (e) {
    if (!e.blocked) noteFailure(url);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

// MV3 service workers idle out after ~30s without events; while a run or an
// enrich pass is active, a periodic storage touch keeps the worker alive.
function setKeepAlive(on) {
  if (on && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => chrome.storage.local.get('scraping', () => {}), 20000);
  } else if (!on && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// Dedupe incoming leads against the master list, tag them, store, notify.
function ingestLeads(incoming, job) {
  if (!incoming || !incoming.length) return 0;
  incoming.forEach(l => {
    l.keyword = job ? job.keyword : (l.keyword || '');
    if (!l.source) l.source = job ? job.source : 'google';
  });
  const existing = new Set(leads.map(leadKey));
  const fresh = [];
  incoming.forEach(l => {
    const k = leadKey(l);
    if (existing.has(k)) return;
    existing.add(k);
    fresh.push(l);
  });
  skippedTotal += incoming.length - fresh.length;
  if (fresh.length > 0) {
    leads.push(...fresh);
    saveLeads();
  }
  notifyPopup({ type: 'LEADS_UPDATE', leads, fresh, skipped: skippedTotal });
  return fresh.length;
}

// ── TAB-BASED SOURCES (Google Maps, Bing Maps) ────────────────────────────────
async function openSourceTab(source, keyword) {
  const cfg = TAB_SOURCES[source];
  const url = cfg.url(keyword);
  const tabs = await chrome.tabs.query({ url: cfg.match });

  if (tabs.length > 0) {
    tabIds[source] = tabs[0].id;
    await chrome.tabs.update(tabIds[source], { url, active: false });
  } else {
    const tab = await chrome.tabs.create({ url, active: false });
    tabIds[source] = tab.id;
  }

  return new Promise((resolve) => {
    // Settled flag + failsafe: if 'complete' never fires (hung page, tab
    // closed, event raced past us) the keyword queue must not stall forever.
    let settled = false;
    let failsafe = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(failsafe);
      setTimeout(async () => {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tabIds[source] },
            files: [cfg.file]
          });
        } catch (e) { /* tab gone or already injected */ }
        resolve(tabIds[source]);
      }, 2500);
    };
    const listener = (tabId, info) => {
      if (tabId === tabIds[source] && info.status === 'complete') finish();
    };
    failsafe = setTimeout(finish, 25000);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// If the user closes the scrape tab mid-run, its content script can never
// report SCRAPING_STOPPED, so without this the run stalls silently with a
// stale tab id. Advance to the next job instead.
chrome.tabs.onRemoved.addListener((closedId) => {
  const source = Object.keys(tabIds).find(s => tabIds[s] === closedId);
  if (!source) return;
  tabIds[source] = null;
  const job = currentJob();
  if (scraping && job && job.source === source) {
    notifyPopup({ type: 'SOURCE_NOTE', note: 'The ' + source + ' tab was closed, moving to the next job.' });
    advanceJob();
  }
});

async function sendStartToContent(source, speed) {
  const tabId = tabIds[source];
  if (!tabId) return;
  const cfg = TAB_SOURCES[source];
  const payload = { type: 'START_SCRAPING', speed, selectors: selectorConfig[source] || null };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch (e) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [cfg.file] });
      setTimeout(() => {
        chrome.tabs.sendMessage(tabId, payload).catch(() => {});
      }, 1000);
    } catch (e2) {}
  }
}

// ── OPENSTREETMAP SOURCE (Nominatim geocode + Overpass query) ─────────────────
function mapOsmElement(el) {
  const t = (el && el.tags) || {};
  const name = t.name;
  if (!name) return null;
  const address = [t['addr:housenumber'], t['addr:street'], t['addr:city'], t['addr:postcode']]
    .filter(Boolean).join(', ');
  const category = t.shop || t.amenity || t.craft || t.office || t.cuisine || '';
  const lat = el.lat !== undefined ? el.lat : (el.center && el.center.lat);
  const lon = el.lon !== undefined ? el.lon : (el.center && el.center.lon);
  return {
    name: String(name).trim(),
    rating: null,
    reviews: 0,
    category: String(category).replace(/_/g, ' '),
    address,
    phone: t.phone || t['contact:phone'] || '',
    status: t.opening_hours || '',
    open: undefined,
    website: t.website || t['contact:website'] || '',
    lat: lat !== undefined ? lat : null,
    lon: lon !== undefined ? lon : null,
    mapsUrl: (lat !== undefined && lon !== undefined)
      ? 'https://www.openstreetmap.org/?mlat=' + lat + '&mlon=' + lon + '#map=18/' + lat + '/' + lon
      : '',
    source: 'osm'
  };
}

async function runOsmJob(job) {
  const { term, location } = splitKeyword(job.keyword);
  if (!location) {
    notifyPopup({ type: 'SOURCE_NOTE', note: 'OSM needs "keyword in city" format, skipped: ' + job.keyword });
    return;
  }
  try {
    const geoTxt = await fetchText(
      'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(location),
      15000
    );
    const geo = JSON.parse(geoTxt);
    if (!geo.length || !geo[0].boundingbox) {
      notifyPopup({ type: 'SOURCE_NOTE', note: 'OSM could not locate: ' + location });
      return;
    }
    // Nominatim boundingbox order: [south, north, west, east]
    const bb = geo[0].boundingbox.map(Number);
    const bbox = bb[0] + ',' + bb[2] + ',' + bb[1] + ',' + bb[3]; // s,w,n,e
    const safeTerm = term.replace(/["\\]/g, '').replace(/[.*+?^${}()|[\]]/g, '\\$&');
    const q =
      '[out:json][timeout:30];(' +
      'node[~"^(name|shop|amenity|craft|office|cuisine)$"~"' + safeTerm + '",i](' + bbox + ');' +
      'way[~"^(name|shop|amenity|craft|office|cuisine)$"~"' + safeTerm + '",i](' + bbox + ');' +
      ');out center tags 200;';
    const dataTxt = await fetchText('https://overpass-api.de/api/interpreter', 40000, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(q)
    });
    const data = JSON.parse(dataTxt);
    const mapped = (data.elements || []).map(mapOsmElement).filter(Boolean);
    ingestLeads(mapped, job);
    notifyPopup({ type: 'SOURCE_NOTE', note: 'OSM: ' + mapped.length + ' places for "' + job.keyword + '"' });
  } catch (e) {
    if (e && e.blocked) {
      pauseForBlock('OpenStreetMap rate limited the request. Paused so the backoff can clear.');
      return;
    }
    notifyPopup({ type: 'SOURCE_NOTE', note: 'OSM error: ' + (e && e.message ? e.message : 'request failed') });
  }
}

// ── YELP FUSION API SOURCE (user-supplied key) ────────────────────────────────
function mapYelpBiz(b) {
  if (!b || !b.name) return null;
  return {
    name: String(b.name).trim(),
    rating: (b.rating !== undefined && b.rating !== null) ? b.rating : null,
    reviews: b.review_count || 0,
    category: (b.categories && b.categories[0] && b.categories[0].title) || '',
    address: ((b.location && b.location.display_address) || []).join(', '),
    phone: b.display_phone || b.phone || '',
    status: b.is_closed ? 'Permanently closed' : '',
    open: b.is_closed ? false : undefined,
    website: '',
    lat: (b.coordinates && b.coordinates.latitude) || null,
    lon: (b.coordinates && b.coordinates.longitude) || null,
    mapsUrl: b.url || '',
    source: 'yelp'
  };
}

async function runYelpJob(job) {
  const key = String(await LSDB.localGet('yelpKey', '') || '').trim();
  if (!key) {
    notifyPopup({ type: 'SOURCE_NOTE', note: 'Yelp skipped: no API key saved in settings' });
    return;
  }
  const { term, location } = splitKeyword(job.keyword);
  if (!location) {
    notifyPopup({ type: 'SOURCE_NOTE', note: 'Yelp needs "keyword in city" format, skipped: ' + job.keyword });
    return;
  }
  const collected = [];
  try {
    for (let offset = 0; offset < 150; offset += 50) {
      const url = 'https://api.yelp.com/v3/businesses/search?term=' + encodeURIComponent(term) +
        '&location=' + encodeURIComponent(location) + '&limit=50&offset=' + offset;
      await gate(url);
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + key } });
      if (res.status === 429) {
        noteFailure(url);
        notifyPopup({ type: 'SOURCE_NOTE', note: 'Yelp rate limit hit, daily quota may be exhausted' });
        break;
      }
      if (!res.ok) {
        if (offset === 0) notifyPopup({ type: 'SOURCE_NOTE', note: 'Yelp API error HTTP ' + res.status });
        break;
      }
      noteSuccess(url);
      const d = await res.json();
      const biz = d.businesses || [];
      collected.push(...biz.map(mapYelpBiz).filter(Boolean));
      if (biz.length < 50) break;
    }
    ingestLeads(collected, job);
    notifyPopup({ type: 'SOURCE_NOTE', note: 'Yelp: ' + collected.length + ' businesses for "' + job.keyword + '"' });
  } catch (e) {
    notifyPopup({ type: 'SOURCE_NOTE', note: 'Yelp error: ' + (e && e.message ? e.message : 'request failed') });
  }
}

// ── JOB RUNNER ────────────────────────────────────────────────────────────────
const SOURCE_ORDER = ['google', 'bing', 'osm', 'yelp'];

function buildJobs(keywords, sources) {
  const active = SOURCE_ORDER.filter(s => sources.includes(s));
  const out = [];
  keywords.forEach(kw => active.forEach(s => out.push({ keyword: kw, source: s })));
  return out;
}

function currentJob() {
  return jobs[jobIndex] || null;
}

function finishRun() {
  scraping = false;
  setKeepAlive(enriching);
  saveLeads(true);
  saveRunState();
  notifyPopup({ type: 'STATUS_UPDATE', scraping: false, total: leads.length });
}

// Selector health: two consecutive empty jobs from a DOM-scraped source is the
// signature of a markup change, not of genuinely empty search results.
function checkSelectorHealth(source) {
  if (source !== 'google' && source !== 'bing') return;
  const yielded = leads.length - jobStartCount;
  if (yielded > 0) { zeroYield[source] = 0; return; }
  zeroYield[source]++;
  if (zeroYield[source] === 2) {
    notifyPopup({
      type: 'SOURCE_NOTE',
      note: source.toUpperCase() + ' returned nothing twice in a row. Selectors may be stale, check the selector config URL in settings.'
    });
  }
}

function advanceJob() {
  if (!scraping) return;
  const job = jobs[jobIndex];
  if (job) checkSelectorHealth(job.source);
  jobIndex++;
  saveRunState();
  setTimeout(runNextJob, 1200);
}

function runNextJob() {
  if (!scraping || jobIndex >= jobs.length) {
    finishRun();
    return;
  }
  const job = jobs[jobIndex];
  jobStartCount = leads.length;
  notifyPopup({
    type: 'KEYWORD_UPDATE',
    keyword: job.keyword,
    source: job.source,
    index: jobIndex,
    total: jobs.length
  });
  if (job.source === 'google' || job.source === 'bing') {
    openSourceTab(job.source, job.keyword).then(() => {
      // The failsafe can resolve this promise long after the job has already
      // advanced (e.g. the tab was closed); don't start a scrape for a job
      // that is no longer current.
      if (scraping && currentJob() === job) sendStartToContent(job.source, runSpeed);
    });
  } else if (job.source === 'osm') {
    runOsmJob(job).then(advanceJob);
  } else if (job.source === 'yelp') {
    runYelpJob(job).then(advanceJob);
  } else {
    advanceJob();
  }
}

// ── EMAIL HARVESTING ──────────────────────────────────────────────────────────
// [4.10.0] Unicode aware so internationalised domains and non-Latin local
// parts are matched. v4.9.0 was ASCII only and missed .рф, .中国 and Arabic
// script domains entirely.
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const MAILTO_RE = /mailto:\s*([\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,})/gu;

// Small businesses routinely write addresses as "sales [at] firm [dot] com" or
// with HTML entities to defeat naive scrapers. [4.10.0] the at and dot words
// are now a data table in i18n.js covering ten languages, not just English.
const OBFUS_RE = LSI18N.OBFUS_RE;

const ASSET_RE = /\.(png|jpe?g|gif|svg|webp|css|js|woff2?|ttf|eot|ico|mp4|webm|pdf)$/i;
const VENDOR_RE = /(example\.|sentry|wixpress|schema\.org|@2x|@3x|\.min\.|yourdomain|domain\.com|email\.com|sentry\.io|w3\.org|googleapis|gstatic|cloudflare|jquery)/i;

const ROLE_GOOD = /^(info|contact|hello|hi|sales|enquir|inquir|admin|office|support|team|mail|booking|reservations?|orders?|help|service)/i;
const ROLE_BAD = /^(noreply|no-reply|donotreply|do-not-reply|mailer|postmaster|abuse|webmaster|privacy|legal|unsubscribe|bounce|notifications?)/i;

const DISPOSABLE = new Set([
  'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'tempmail.com',
  'throwawaymail.com', 'yopmail.com', 'trashmail.com', 'getnada.com',
  'sharklasers.com', 'maildrop.cc', 'temp-mail.org', 'dispostable.com',
  'fakeinbox.com', 'mintemail.com', 'spamgourmet.com', 'mohmal.com'
]);

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#(?:x40|64);|&commat;/gi, '@')
    .replace(/&#(?:x2e|46);|&period;/gi, '.')
    .replace(/&#(\d+);/g, (m, d) => {
      const n = parseInt(d, 10);
      return (n > 31 && n < 127) ? String.fromCharCode(n) : m;
    })
    .replace(/&amp;/gi, '&');
}

function normalizeObfuscated(user, domainPart) {
  LSI18N.DOT_SPLIT_RE.lastIndex = 0;
  const dom = String(domainPart)
    .replace(LSI18N.DOT_SPLIT_RE, '.')
    .replace(/\.+/g, '.')
    .replace(/^\.|\.$/g, '');
  if (!/^[A-Z0-9-]+(?:\.[A-Z0-9-]+)+$/i.test(dom)) return '';
  if (!/\.[A-Z]{2,}$/i.test(dom)) return '';
  return String(user).trim() + '@' + dom.toLowerCase();
}

function plausibleEmail(e) {
  const low = String(e).toLowerCase();
  if (ASSET_RE.test(low)) return false;
  if (VENDOR_RE.test(low)) return false;
  if (low.length > 100 || low.length < 6) return false;
  if (/\.\./.test(low)) return false;
  // A long hex-looking local part is almost always a tracking token
  if (/^[0-9a-f]{24,}@/i.test(low)) return false;
  return true;
}

// Returns ranked candidates: mailto links first, then role addresses, then
// anything on the site's own domain, with automated senders pushed to the back.
function extractEmails(html, siteDomain) {
  const text = decodeEntities(html);
  const scored = new Map();

  const add = (raw, bonus) => {
    if (!raw) return;
    const e = String(raw).trim().replace(/^[<"']+|[>"',.;]+$/g, '');
    // [4.10.0] Unicode aware. v4.9.0 widened the finder but left this validator
    // ASCII only, so an internationalised address was found and then discarded.
    if (!/^[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}$/u.test(e)) return;
    if (!plausibleEmail(e)) return;
    const low = e.toLowerCase();
    const local = low.split('@')[0];
    const dom = low.split('@')[1];
    let score = bonus;
    if (ROLE_GOOD.test(local)) score += 30;
    if (ROLE_BAD.test(local)) score -= 120;
    if (siteDomain && dom && dom.indexOf(siteDomain.replace(/^www\./, '')) !== -1) score += 40;
    if (DISPOSABLE.has(dom)) score -= 200;
    const prev = scored.get(low);
    if (prev === undefined || score > prev) scored.set(low, score);
  };

  let m;
  MAILTO_RE.lastIndex = 0;
  while ((m = MAILTO_RE.exec(text)) !== null) add(m[1], 100);

  EMAIL_RE.lastIndex = 0;
  while ((m = EMAIL_RE.exec(text)) !== null) add(m[0], 0);

  OBFUS_RE.lastIndex = 0;
  while ((m = OBFUS_RE.exec(text)) !== null) {
    const built = normalizeObfuscated(m[1], m[2]);
    if (built) add(built, 55);
  }

  return [...scored.entries()]
    .filter(e => e[1] > -50)
    .sort((a, b) => b[1] - a[1])
    .map(e => e[0])
    .slice(0, 3);
}

// Free MX check over DNS-over-HTTPS. Confirms the domain can actually receive
// mail before the address reaches an outreach tool.
const mxCache = new Map();
async function domainAcceptsMail(domain) {
  const d = String(domain || '').toLowerCase();
  if (!d) return null;
  if (DISPOSABLE.has(d)) return false;
  if (mxCache.has(d)) return mxCache.get(d);
  try {
    const txt = await fetchText(
      'https://cloudflare-dns.com/dns-query?name=' + encodeURIComponent(d) + '&type=MX',
      8000,
      { headers: { accept: 'application/dns-json' } }
    );
    const j = JSON.parse(txt);
    const ok = !!(j && Array.isArray(j.Answer) && j.Answer.some(a => a.type === 15));
    mxCache.set(d, ok);
    return ok;
  } catch (e) {
    mxCache.set(d, null); // unknown, not a failure
    return null;
  }
}

function normalizeUrl(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s;
}

function cleanFoundUrl(u) {
  return String(u || '')
    .replace(/&amp;/g, '&')
    .replace(/[",')\]>]+$/, '')
    .replace(/[?&](utm_[^=&]+|msclkid)=[^&]*/gi, '')
    .replace(/[?&]$/, '');
}

// Bing SERP results sometimes wrap targets in /ck/a?...&u=a1<base64url>
function decodeBingRedirect(b64url) {
  try {
    let s = String(b64url).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return atob(s);
  } catch (e) {
    return '';
  }
}

function findSiteUrl(html, platform) {
  const domainRe = platform === 'linkedin'
    ? 'linkedin\\.com\\/(?:company|in)\\/'
    : platform + '\\.com\\/';
  const direct = String(html || '').match(
    new RegExp('https?:\\/\\/(?:[a-z]{2,3}\\.)?(?:www\\.)?' + domainRe + '[A-Za-z0-9._%\\/-]+', 'i')
  );
  if (direct) return cleanFoundUrl(direct[0]);
  const redirects = [...String(html || '').matchAll(/[?&]u=a1([A-Za-z0-9_-]+)/g)];
  for (const r of redirects) {
    const dec = decodeBingRedirect(r[1]);
    if (new RegExp(domainRe, 'i').test(dec)) {
      const m = dec.match(/https?:\/\/\S+/);
      if (m) return cleanFoundUrl(m[0]);
    }
  }
  return '';
}

// Aggregators and directories are not the business's own site, so a discovered
// website must not be one of these.
const AGGREGATOR_RE = /(facebook|instagram|linkedin|twitter|x\.com|yelp|tripadvisor|yellowpages|yell\.com|foursquare|mapquest|bing|google|apple|pinterest|tiktok|youtube|wikipedia|indeed|glassdoor|bbb\.org|manta|chamberofcommerce|zomato|opentable|doordash|ubereats|grubhub|booking|expedia|trustpilot|crunchbase|bloomberg|zoominfo|apollo\.io)\./i;

function pickOwnWebsite(html) {
  const urls = [...String(html || '').matchAll(/https?:\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}[A-Za-z0-9._%\/-]*/g)]
    .map(m => cleanFoundUrl(m[0]));
  for (const u of urls) {
    let host = '';
    try { host = new URL(u).hostname; } catch (e) { continue; }
    if (AGGREGATOR_RE.test(host + '.')) continue;
    if (/^(cdn|static|assets|img|images|fonts)\./i.test(host)) continue;
    if (ASSET_RE.test(u)) continue;
    return 'https://' + host;
  }
  return '';
}

// [4.10.0] The keyword already names the city ("bin store in Lahore"), so it
// is used first. v4.9.0 took the last comma segment of the address, which is
// the building in Japan or Hungary and the country wherever the address ends
// with one. Every social lookup inherited that error.
function firstLocality(addressOrLead) {
  if (addressOrLead && typeof addressOrLead === 'object') return LSI18N.localityFor(addressOrLead);
  return LSI18N.localityFromAddress(addressOrLead);
}

const CONTACT_PATHS = LSI18N.CONTACT_PATHS;
const CONTACT_LINK_RE = /<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]{0,160}?)<\/a>/gi;

// [4.10.0] Matching the link that actually exists, in any of ten languages,
// beats guessing URLs. This is what makes the crawler locale independent.
function contactWordHit(s) {
  const t = LSI18N.fold(s);
  for (const w of LSI18N.CONTACT_WORDS_FOLDED) {
    if (t.indexOf(w) !== -1) return true;
  }
  return false;
}

// Returns up to `limit` same-origin links that look like contact or about
// pages, ordered as they appear in the markup.
function findContactLinks(html, origin, limit) {
  const out = [];
  const seen = new Set();
  let m;
  CONTACT_LINK_RE.lastIndex = 0;
  while ((m = CONTACT_LINK_RE.exec(String(html || ''))) !== null && out.length < (limit || 2)) {
    const href = m[1];
    const label = m[2].replace(/<[^>]*>/g, ' ');
    if (!contactWordHit(href) && !contactWordHit(label)) continue;
    let abs = '';
    try { abs = new URL(href, origin).href; } catch (e) { continue; }
    try { if (new URL(abs).origin !== origin) continue; } catch (e) { continue; }
    if (ASSET_RE.test(abs)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

// Kept for the harness and for callers expecting a single link
function findContactLink(html, origin) {
  const l = findContactLinks(html, origin, 1);
  return l.length ? l[0] : '';
}

// ── [4.10.0] SOCIAL LINKS STRAIGHT FROM THE SITE ──────────────────────────────
// A business's own website lists its own channels. Reading them out of markup
// already downloaded for the email pass costs nothing, is more accurate than a
// search engine guess, and removes three Bing requests per lead. The Bing
// lookups now only run for channels still empty afterwards.
const SOCIAL_PATTERNS = [
  { key: 'facebook',  re: /https?:\/\/(?:[a-z-]+\.)?facebook\.com\/(?!sharer|share\.php|plugins|tr\?)[A-Za-z0-9._%\/-]+/i },
  { key: 'instagram', re: /https?:\/\/(?:www\.)?instagram\.com\/(?!p\/|reel\/|explore)[A-Za-z0-9._%\/-]+/i },
  { key: 'linkedin',  re: /https?:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/(?:company|in)\/[A-Za-z0-9._%\/-]+/i },
  { key: 'youtube',   re: /https?:\/\/(?:www\.)?youtube\.com\/(?:@|c\/|channel\/|user\/)[A-Za-z0-9._%\/-]+/i },
  { key: 'telegram',  re: /https?:\/\/(?:www\.)?t\.me\/(?!share)[A-Za-z0-9._%\/-]+/i },
  { key: 'tiktok',    re: /https?:\/\/(?:www\.)?tiktok\.com\/@[A-Za-z0-9._%\/-]+/i }
];

// WhatsApp is the primary business contact channel across South Asia, the Gulf
// and Latin America, and it is almost always a wa.me link in the page markup.
const WA_PATTERNS = [
  /https?:\/\/(?:api\.|web\.)?wa\.me\/(\d{7,15})/i,
  /https?:\/\/(?:api|web)\.whatsapp\.com\/send\?[^"'<>\s]*phone=(\d{7,15})/i,
  /whatsapp:\/\/send\?[^"'<>\s]*phone=(\d{7,15})/i
];

function extractSocials(html) {
  const text = String(html || '');
  const out = {};
  SOCIAL_PATTERNS.forEach(p => {
    const m = text.match(p.re);
    if (m) out[p.key] = cleanFoundUrl(m[0]);
  });
  for (const re of WA_PATTERNS) {
    const m = text.match(re);
    if (m && m[1]) { out.whatsapp = '+' + m[1]; break; }
  }
  return out;
}

// [4.10.0] One crawl, bounded at MAX_PAGES requests, collecting emails and
// social links together. v4.9.0 could issue up to eleven requests per lead
// hunting for an email and then three more to a search engine for socials;
// this does both in at most five, and the link-following step replaces most of
// the blind path guessing.
const MAX_PAGES_PER_LEAD = 5;

async function crawlSite(lead, opts) {
  const base = normalizeUrl(lead.website);
  if (!base) return;
  let origin = base;
  let siteDomain = '';
  try {
    const u = new URL(base);
    origin = u.origin;
    siteDomain = u.hostname;
  } catch (e) {}

  let emails = [];
  const socials = {};
  let pages = 0;

  const absorb = (html) => {
    if (!html) return;
    if (!emails.length) emails = extractEmails(html, siteDomain);
    const s = extractSocials(html);
    Object.keys(s).forEach(k => { if (!socials[k]) socials[k] = s[k]; });
  };

  // A role address plus at least one channel is a good enough result to stop
  const satisfied = () => emails.length > 0 && Object.keys(socials).length > 0;

  let homeHtml = '';
  try {
    homeHtml = await fetchText(base, 12000);
    pages++;
    absorb(homeHtml);
  } catch (e) {
    if (e && e.blocked) return;
  }

  // Follow real contact links before guessing paths: language independent
  if (!satisfied() && homeHtml) {
    for (const link of findContactLinks(homeHtml, origin, 2)) {
      if (pages >= MAX_PAGES_PER_LEAD || satisfied()) break;
      try { absorb(await fetchText(link, 9000)); pages++; } catch (e) {}
    }
  }

  // Only then fall back to blind guesses
  if (!emails.length) {
    for (const path of CONTACT_PATHS) {
      if (pages >= MAX_PAGES_PER_LEAD) break;
      try {
        absorb(await fetchText(origin + path, 9000));
        pages++;
        if (emails.length) break;
      } catch (e) { /* 404s are expected across this list */ }
    }
  }

  // Channels found on the site itself beat anything a search engine guesses
  ['facebook', 'instagram', 'linkedin', 'youtube', 'telegram', 'tiktok'].forEach(k => {
    if (socials[k] && !lead[k]) { lead[k] = socials[k]; lead[k + 'Source'] = 'site'; }
  });
  if (socials.whatsapp && !lead.whatsapp) lead.whatsapp = socials.whatsapp;

  if (!emails.length) return;

  // Validate the winner's domain before committing it
  if (opts.verify !== false) {
    const dom = emails[0].split('@')[1];
    const mx = await domainAcceptsMail(dom);
    lead.emailVerified = mx === true ? 'yes' : (mx === false ? 'no' : 'unknown');
    if (mx === false && emails.length > 1) {
      const alt = emails.find(e => e.split('@')[1] !== dom);
      if (alt) {
        const altMx = await domainAcceptsMail(alt.split('@')[1]);
        if (altMx === true) {
          emails = [alt].concat(emails.filter(e => e !== alt));
          lead.emailVerified = 'yes';
        }
      }
    }
  }

  lead.email = emails[0];
  lead.emails = emails.join('; ');
}

// Leads with no website have nowhere to harvest from, and roughly a third of
// Google Maps results carry none. Finding the real site through Bing and then
// crawling it yields far more than scraping addresses off a results page.
async function discoverWebsite(lead) {
  if (!lead.name) return '';
  const q = '"' + lead.name + '" ' + firstLocality(lead) + ' official website';
  try {
    const html = await fetchText('https://www.bing.com/search?q=' + encodeURIComponent(q), 12000);
    return pickOwnWebsite(html);
  } catch (e) {
    return '';
  }
}

async function enrichOneLead(lead, opts) {
  // 0. [4.10.0] Normalise the phone to E.164 so the column is dialable and a
  //    WhatsApp link can be built from it. Country comes from the address, then
  //    the keyword, then the user's default market. Unresolvable is left empty
  //    rather than guessed.
  if (lead.phone && !lead.phoneE164) {
    const iso = LSI18N.countryForLead(lead, opts.defaultCountry || '');
    const e164 = LSI18N.toE164(lead.phone, iso);
    if (e164) { lead.phoneE164 = e164; lead.phoneCountry = iso; }
  }

  // 1. If there is no website, try to find one first, then crawl it
  if (opts.emails && !lead.website && opts.discover !== false) {
    const found = await discoverWebsite(lead);
    if (found) {
      lead.website = found;
      lead.websiteDiscovered = true;
    }
  }

  // 2. One crawl of the lead's own site for emails AND channels
  if (lead.website && (opts.emails || opts.linkedin || opts.facebook || opts.instagram)) {
    try { await crawlSite(lead, opts); } catch (e) {}
  }

  // 3. [4.10.0] A WhatsApp number was not on the site, but the phone we have
  //    is already in E.164, and across South Asia and the Gulf the landline
  //    and the WhatsApp number are usually the same line.
  if (opts.whatsapp && !lead.whatsapp && lead.phoneE164) {
    lead.whatsapp = lead.phoneE164;
    lead.whatsappInferred = true;
  }

  // 4. Only now fall back to public Bing search, and only for channels the
  //    site itself did not already list. No platform login, no platform
  //    scraping; only the result URL is taken.
  for (const platform of ['linkedin', 'facebook', 'instagram']) {
    if (!opts[platform] || lead[platform] || !lead.name) continue;
    const site = platform === 'linkedin' ? 'linkedin.com/company' : platform + '.com';
    const q = '"' + lead.name + '" ' + firstLocality(lead) + ' site:' + site;
    try {
      const html = await fetchText('https://www.bing.com/search?q=' + encodeURIComponent(q), 12000);
      const url = findSiteUrl(html, platform);
      if (url) { lead[platform] = url; lead[platform + 'Source'] = 'search'; }
    } catch (e) {
      if (e && e.blocked) {
        notifyPopup({ type: 'SOURCE_NOTE', note: 'Bing is rate limiting, social lookups backing off' });
        return;
      }
    }
  }
}

async function runEnrich(opts, targetKeys) {
  if (enriching) return;
  enriching = true;
  enrichAbort = false;
  setKeepAlive(true);

  let targets = leads;
  if (Array.isArray(targetKeys) && targetKeys.length) {
    const want = new Set(targetKeys);
    targets = leads.filter(l => want.has(leadKey(l)));
  }

  const total = targets.length;
  let done = 0;
  for (const lead of targets) {
    if (enrichAbort) break;
    await enrichOneLead(lead, opts);
    done++;
    if (done % 5 === 0) saveLeads();
    notifyPopup({ type: 'ENRICH_PROGRESS', done, total, leads });
  }
  await saveLeads(true);
  enriching = false;
  setKeepAlive(scraping);
  notifyPopup({ type: 'ENRICH_DONE', total: done, aborted: enrichAbort, leads });
}

// ── TRASH ─────────────────────────────────────────────────────────────────────
// Deleting a lead used to be unrecoverable. Removed leads now go to a capped
// trash in IndexedDB and can be restored from the SAVED tab.
async function trashPush(lead) {
  const trash = await LSDB.get('trash', []);
  trash.unshift({ lead, at: Date.now() });
  await LSDB.set('trash', trash.slice(0, TRASH_MAX));
  return trash.length;
}

async function trashRestore(key) {
  const trash = await LSDB.get('trash', []);
  const i = trash.findIndex(t => leadKey(t.lead) === key);
  if (i === -1) return null;
  const entry = trash.splice(i, 1)[0];
  await LSDB.set('trash', trash);
  if (!leads.find(l => leadKey(l) === key)) {
    leads.push(entry.lead);
    await saveLeads(true);
  }
  return entry.lead;
}

// ── MESSAGE HANDLER ───────────────────────────────────────────────────────────
// A message can arrive while boot() is still reading leads out of IndexedDB
// after a worker restart. Handling it against the empty in-memory state would
// overwrite stored leads with nothing, so every message waits for hydration.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  Promise.resolve(stateReady).catch(() => {}).then(() => handleMessage(msg, sender, sendResponse));
  return true;
});

function handleMessage(msg, sender, sendResponse) {

  if (msg.type === 'POPUP_START') {
    (async () => {
      await loadSelectorConfig();
      appendMode = !!msg.appendMode;
      if (!appendMode) {
        leads = [];
        skippedTotal = 0;
      } else {
        leads = await LSDB.get('leads', []);
      }
      scraping = true;
      runBlocked = false;
      blockReason = '';
      zeroYield = { google: 0, bing: 0 };
      const keywords = (msg.keywords && msg.keywords.length) ? msg.keywords : [msg.keyword].filter(Boolean);
      const sources = (msg.sources && msg.sources.length) ? msg.sources : ['google'];
      jobs = buildJobs(keywords, sources);
      jobIndex = 0;
      runSpeed = msg.speed || 'fast';
      setKeepAlive(true);
      await saveLeads(true);
      await saveRunState();
      runNextJob();
    })();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'POPUP_RESUME') {
    (async () => {
      const st = await LSDB.localGet('runState', null);
      if (!st || !st.jobs || !st.jobs.length) {
        // The popup has already flipped into the running UI; without this it
        // would show RESUMING… forever when the checkpoint is gone.
        notifyPopup({ type: 'STATUS_UPDATE', scraping: false, total: leads.length });
        return;
      }
      await loadSelectorConfig();
      leads = await LSDB.get('leads', []);
      jobs = st.jobs;
      jobIndex = Math.max(0, Math.min(st.jobIndex || 0, jobs.length));
      runSpeed = st.runSpeed || 'fast';
      appendMode = !!st.appendMode;
      scraping = true;
      runBlocked = false;
      blockReason = '';
      setKeepAlive(true);
      await saveRunState();
      notifyPopup({ type: 'SOURCE_NOTE', note: 'Resumed at job ' + (jobIndex + 1) + ' of ' + jobs.length });
      runNextJob();
    })();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'POPUP_STOP') {
    scraping = false;
    runBlocked = false;
    setKeepAlive(enriching);
    saveLeads(true);
    saveRunState();
    Object.values(tabIds).forEach(id => {
      if (id) chrome.tabs.sendMessage(id, { type: 'STOP_SCRAPING' }).catch(() => {});
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'POPUP_GET_STATE') {
    (async () => {
      const st = await LSDB.localGet('runState', null);
      const est = await LSDB.estimate();
      sendResponse({
        leads, scraping, enriching, jobIndex, jobTotal: jobs.length,
        blocked: runBlocked, blockReason,
        resumable: !!(st && st.jobs && st.jobs.length && st.jobIndex < st.jobs.length && !scraping),
        resumeAt: st ? st.jobIndex : 0,
        resumeTotal: st && st.jobs ? st.jobs.length : 0,
        storage: est
      });
    })();
    return true;
  }

  if (msg.type === 'POPUP_CLEAR') {
    (async () => {
      leads = [];
      scraping = false;
      runBlocked = false;
      skippedTotal = 0;
      jobs = [];
      jobIndex = 0;
      setKeepAlive(enriching);
      await saveLeads(true);
      await LSDB.localSet('runState', null);
    })();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'POPUP_ENRICH') {
    const opts = msg.options || { emails: true };
    // [4.10.0] phone normalisation needs a fallback market when the address
    // names no country
    if (!opts.defaultCountry) opts.defaultCountry = defaultCountry;
    const keys = Array.isArray(msg.targetKeys) ? msg.targetKeys : null;
    runEnrich(opts, keys);
    sendResponse({ ok: true, total: keys ? keys.length : leads.length });
    return true;
  }

  if (msg.type === 'POPUP_DELETE_LEAD') {
    (async () => {
      const victim = leads.find(l => leadKey(l) === msg.key);
      leads = leads.filter(l => leadKey(l) !== msg.key);
      if (victim) await trashPush(victim);
      await saveLeads(true);
      sendResponse({ ok: true, trashed: !!victim, total: leads.length });
    })();
    return true;
  }

  if (msg.type === 'POPUP_TRASH_LIST') {
    (async () => {
      const trash = await LSDB.get('trash', []);
      sendResponse({ ok: true, trash });
    })();
    return true;
  }

  if (msg.type === 'POPUP_TRASH_RESTORE') {
    (async () => {
      const lead = await trashRestore(msg.key);
      sendResponse({ ok: !!lead, lead, leads });
    })();
    return true;
  }

  if (msg.type === 'POPUP_TRASH_CLEAR') {
    (async () => {
      await LSDB.set('trash', []);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'POPUP_ENRICH_STOP') {
    enrichAbort = true;
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'NEW_LEADS') {
    ingestLeads(msg.leads || [], currentJob());
    sendResponse({ ok: true });
    return true;
  }

  // Content scripts report a captcha or interstitial on the page itself
  if (msg.type === 'BLOCK_DETECTED') {
    pauseForBlock((msg.source || 'The source').toUpperCase() + ' served a verification page. Run paused at job ' + (jobIndex + 1) + ' of ' + jobs.length + '.');
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'SCRAPING_STARTED') {
    notifyPopup({ type: 'STATUS_UPDATE', scraping: true });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'SCRAPING_STOPPED') {
    saveLeads();
    advanceJob(); // runNextJob calls finishRun when the queue is exhausted
    sendResponse({ ok: true });
    return true;
  }

}

// ── STARTUP ───────────────────────────────────────────────────────────────────
async function boot() {
  const report = await LSDB.migrate();
  if (report.ran && (report.moved.length || report.failed.length)) {
    await LSDB.localSet('migrationReport', report);
  }
  leads = await LSDB.get('leads', []);
  defaultCountry = String(await LSDB.localGet('defaultCountry', '') || '');
  await loadSelectorConfig();
}
let stateReady = boot();

chrome.runtime.onInstalled.addListener(() => { stateReady = boot(); });
chrome.runtime.onStartup.addListener(() => { stateReady = boot(); });

// Test hook: lets the regression harness exercise pure helpers.
globalThis.__lsBgTest = {
  splitKeyword, mapOsmElement, mapYelpBiz,
  extractEmails, findSiteUrl, decodeBingRedirect, firstLocality, buildJobs,
  decodeEntities, normalizeObfuscated, plausibleEmail, pickOwnWebsite,
  looksBlocked, mergeSelectors, findContactLink, findContactLinks, hostOf, MIN_INTERVAL,
  extractSocials, contactWordHit, crawlSite, MAX_PAGES_PER_LEAD
};
