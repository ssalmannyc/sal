'use strict';

// Leads Sniper popup - v5.2.0
// Changes from 5.0.0 are listed in CHANGELOG.txt.

// ── STATE ──────────────────────────────────────────────────────────────────────
let leads = [];
let scraping = false;
let enriching = false;
let elapsed = 0;
let timerInterval = null;
let currentSpeed = 'fast';
let showContacts = true;          // [4.8.0] honest, persisted, actually gates export
let appendMode = false;           // [4.9.0] keep previous leads across runs
let customRegions = [];           // [4.10.0] user defined regions, any country
let defaultCountry = '';          // [4.10.0] ISO2 fallback for phone normalisation
let theme = 'dark';               // [5.0.0]
let missionOpen = true;           // [5.0.0]
let inspectedKey = '';            // [5.0.0] lead open in the detail panel
let savedSearches = [];
let webFilter = 'all';            // [4.8.0] replaces the two-checkbox dead state
let statusFilter = 'all';         // [4.8.0] any | star | new
let searchTerm = '';              // [4.8.0]
let sortMode = 'found';           // [4.8.0]
let leadMeta = {};                // [4.8.0] { leadKey: { star, contacted } }
let jobIndex = 0;                 // [4.8.0] ring now tracks real run progress
let jobTotal = 0;
let runFinished = false;
let sources = { google: true, bing: false, osm: false, yelp: false };
const RING_C = 63;  // 2*PI*10, matches the header ring radius in popup.html
const SOURCE_LABELS = { google: 'Google Maps', bing: 'Bing Maps', osm: 'OpenStreetMap', yelp: 'Yelp' };
const LOG_MAX = 200;

// ── BUYER HUNTER DATA ──────────────────────────────────────────────────────────
const BUYER_TYPES = [
  { id: 'bin',     label: 'Bin Store',         kw: 'bin store' },
  { id: 'liq',     label: 'Liquidation Store', kw: 'liquidation store' },
  { id: 'disc',    label: 'Discount Store',    kw: 'discount store' },
  { id: 'pallet',  label: 'Pallet Store',      kw: 'pallet store' },
  { id: 'surplus', label: 'Surplus Store',     kw: 'surplus store' },
  { id: 'flea',    label: 'Flea Market',       kw: 'flea market' },
  { id: 'export',  label: 'Export Company',    kw: 'export company' },
  { id: 'fba',     label: 'FBA Prep Center',   kw: 'FBA prep center' }
];
const BUYER_REGIONS = [
  { id: 'la',   label: 'Los Angeles',   cities: ['Los Angeles CA', 'Long Beach CA'] },
  { id: 'ie',   label: 'Inland Empire', cities: ['Riverside CA', 'San Bernardino CA', 'Ontario CA'] },
  { id: 'bay',  label: 'Bay Area',      cities: ['San Jose CA', 'Oakland CA', 'San Francisco CA'] },
  { id: 'sac',  label: 'Sacramento',    cities: ['Sacramento CA'] },
  { id: 'sd',   label: 'San Diego',     cities: ['San Diego CA'] },
  { id: 'nyc',  label: 'NYC',           cities: ['Brooklyn NY', 'Queens NY', 'Bronx NY'] },
  { id: 'li',   label: 'Long Island',   cities: ['Nassau County NY', 'Suffolk County NY'] },
  { id: 'upny', label: 'Upstate NY',    cities: ['Albany NY', 'Buffalo NY', 'Rochester NY'] },
  { id: 'nnj',  label: 'North NJ',      cities: ['Newark NJ', 'Jersey City NJ', 'Paterson NJ'] }
];
let buyerTypeSel = ['bin', 'liq', 'pallet'];   // sensible defaults
let buyerRegionSel = [];
let typeFilter = 'all';

// Pure helpers (also exercised by the test harness)
function buildBuyerLines(typeKws, cities) {
  const out = [];
  typeKws.forEach(t => cities.forEach(c => out.push(t + ' in ' + c)));
  return out;
}
function buyerTypeOf(keyword) {
  const kw = String(keyword || '').toLowerCase();
  const t = BUYER_TYPES.find(x => kw.startsWith(x.kw.toLowerCase() + ' in '));
  return t ? t.label : '';
}
function cityOf(keyword) {
  const parts = String(keyword || '').split(/\s+in\s+/i);
  return parts.length >= 2 ? parts.slice(1).join(' in ').trim() : '';
}
function parseCustomCities(raw) {
  return String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
}
function allRegions() {
  // [4.10.0] built-in US presets plus whatever the user defined themselves
  return BUYER_REGIONS.concat(customRegions);
}

function selectedBuyerCities() {
  const cities = [];
  allRegions().forEach(r => { if (buyerRegionSel.includes(r.id)) cities.push(...r.cities); });
  cities.push(...parseCustomCities((document.getElementById('buy-custom') || {}).value));
  return [...new Set(cities)];
}
function selectedBuyerTypeKws() {
  return BUYER_TYPES.filter(t => buyerTypeSel.includes(t.id)).map(t => t.kw);
}

// ── PLATFORM ACCOUNTS (Phase 1 tracker) ───────────────────────────────────────
const PLATFORMS = [
  { id: 'liq',   label: 'Liquidation.com' },
  { id: 'ebay',  label: 'eBay Seller' },
  { id: 'hibid', label: 'HiBid / Affiliate Auctioneer' }
];
const PLAT_STATUSES = ['Not Started', 'Signed Up', 'Listing Live'];
let platAccounts = {}; // { id: { user, notes, status } }

function renderPlatforms() {
  const wrap = document.getElementById('plat-list');
  if (!wrap) return;
  wrap.innerHTML = '';
  PLATFORMS.forEach(p => {
    const acc = platAccounts[p.id] || { user: '', notes: '', status: 'Not Started' };

    const box = document.createElement('div');
    box.className = 'plat';

    const head = document.createElement('div');
    head.className = 'plathead';
    const name = document.createElement('div');
    name.className = 'platname';
    name.textContent = p.label;
    const status = document.createElement('select');
    status.className = 'platsel';
    PLAT_STATUSES.forEach(s => {
      const o = document.createElement('option');
      o.value = s;
      o.textContent = s;
      if (s === acc.status) o.selected = true;
      status.appendChild(o);
    });
    const paintStatus = () => {
      status.classList.toggle('live', status.value === 'Listing Live');
      status.classList.toggle('signed', status.value === 'Signed Up');
    };
    paintStatus();
    head.appendChild(name);
    head.appendChild(status);

    const user = document.createElement('input');
    user.type = 'text'; user.className = 'inp';
    user.placeholder = 'Account email / username';
    user.value = acc.user;

    const notes = document.createElement('input');
    notes.type = 'text'; notes.className = 'inp';
    notes.placeholder = 'Notes (seller ID, rep name, phone)';
    notes.value = acc.notes;

    const save = () => {
      platAccounts[p.id] = { user: user.value.trim(), notes: notes.value.trim(), status: status.value };
      chrome.storage.local.set({ platAccounts });
      paintStatus();
    };
    status.addEventListener('change', save);
    user.addEventListener('input', save);
    notes.addEventListener('input', save);

    box.appendChild(head);
    box.appendChild(user);
    box.appendChild(notes);
    wrap.appendChild(box);
  });
}

// ── BOOT ───────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  renderBuyerChips();
  populateTypeFilter();
  bindAllEvents();
  listenToBackground();
  // Storage first, then the worker: syncBackgroundState reconciles the UI
  // against the worker's live state, so it must run after loadStorage has
  // painted the stored state, not race it.
  loadStorage().then(syncBackgroundState);
});

// ── [4.8.0] ACTIVITY LOG ───────────────────────────────────────────────────────
// The status line shows only what is happening right now. Anything worth keeping
// (source notes, errors, run boundaries) is appended here and stays put.
let logCount = 0;
let logErrCount = 0;

function toggleLog() {
  const box = document.getElementById('log-box');
  const caret = document.getElementById('log-caret');
  const open = box.classList.toggle('hidden') === false;
  caret.classList.toggle('open', open);
  if (open) box.scrollTop = box.scrollHeight;
}

function logLine(msg, kind) {
  const box = document.getElementById('log-box');
  if (!box) return;

  const now = new Date();
  const stamp = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0');

  const row = document.createElement('div');
  row.className = 'logline' + (kind ? ' ' + kind : '');
  const t = document.createElement('span');
  t.className = 'lt';
  t.textContent = stamp;
  const m = document.createElement('span');
  m.className = 'lm';
  m.textContent = msg;
  row.appendChild(t);
  row.appendChild(m);

  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  box.appendChild(row);
  while (box.children.length > LOG_MAX) box.removeChild(box.firstChild);
  if (stick) box.scrollTop = box.scrollHeight;

  // The collapsed strip always carries the newest line, so an error can never
  // scroll away unseen the way it did when it shared the status element.
  logCount++;
  if (kind === 'err') logErrCount++;
  const latest = document.getElementById('log-latest');
  const count = document.getElementById('log-count');
  const strip = document.getElementById('log-strip');
  if (latest) latest.textContent = msg;
  if (count) count.textContent = logErrCount ? (logErrCount + ' err · ' + logCount) : String(logCount);
  if (strip) strip.classList.toggle('has-err', kind === 'err');
}

// A note is an error if it reads like one. Keeps red text meaningful.
function noteKind(note) {
  return /error|could not|failed|skipped|no api key/i.test(String(note || '')) ? 'err' : '';
}

// ── BIND ALL EVENTS (no inline handlers) ──────────────────────────────────────
function bindAllEvents() {
  // Tabs
  document.getElementById('tab-kw').addEventListener('click', () => switchTab('kw'));
  document.getElementById('tab-buy').addEventListener('click', () => switchTab('buy'));
  document.getElementById('tab-sv').addEventListener('click', () => switchTab('sv'));
  document.getElementById('tab-set').addEventListener('click', () => switchTab('set'));

  // Buyer Hunter
  document.getElementById('build-queue-btn').addEventListener('click', buildBuyerQueue);
  document.getElementById('buy-custom').addEventListener('input', updateBuyerCount);
  document.getElementById('flt-type').addEventListener('change', onTypeFilterChange);

  // Source chips
  ['google', 'bing', 'osm', 'yelp'].forEach(s => {
    document.getElementById('src-' + s).addEventListener('click', () => toggleSource(s));
  });

  // [4.8.0] Contact links toggle, persisted and honoured by export
  document.getElementById('extract-toggle').addEventListener('click', toggleContacts);

  // [4.8.0] Three-way website filter, replaces the two checkboxes
  document.getElementById('seg-web').addEventListener('click', (e) => {
    const b = e.target.closest('.seg');
    if (!b) return;
    webFilter = b.dataset.web;
    paintSeg('seg-web', 'web', webFilter);
    chrome.storage.local.set({ webFilter });
    renderFeed();
    updateExportBar();
  });

  // [4.8.0] Lead status filter
  document.getElementById('seg-status').addEventListener('click', (e) => {
    const b = e.target.closest('.seg');
    if (!b) return;
    statusFilter = b.dataset.st;
    paintSeg('seg-status', 'st', statusFilter);
    chrome.storage.local.set({ statusFilter });
    renderFeed();
    updateExportBar();
  });

  // [4.8.0] Feed search and sort
  document.getElementById('feed-search').addEventListener('input', (e) => {
    searchTerm = e.target.value.trim().toLowerCase();
    renderFeed();
    updateExportBar();
  });
  document.getElementById('feed-sort').addEventListener('change', (e) => {
    sortMode = e.target.value;
    chrome.storage.local.set({ sortMode });
    renderFeed();
  });

  // [4.8.0] Per-lead actions, delegated so appended cards work without rebinding
  document.getElementById('feed').addEventListener('click', onFeedClick);

  // [4.8.0] Collapsible activity log
  document.getElementById('log-strip').addEventListener('click', toggleLog);

  // [4.9.0] Append mode, resume, block banner, trash, selector config
  document.getElementById('append-toggle').addEventListener('click', toggleAppend);
  document.getElementById('resume-btn').addEventListener('click', resumeRun);
  document.getElementById('block-resume').addEventListener('click', resumeRun);
  document.getElementById('block-dismiss').addEventListener('click', hideBlockBar);
  document.getElementById('trash-clear-btn').addEventListener('click', clearTrash);
  document.getElementById('selector-url-save').addEventListener('click', saveSelectorUrl);

  // [4.10.0] user regions, default market, WhatsApp channel
  document.getElementById('newregion-add').addEventListener('click', addCustomRegion);
  document.getElementById('default-country').addEventListener('change', (e) => {
    defaultCountry = e.target.value;
    LSDB.localSet('defaultCountry', defaultCountry);
    logLine(defaultCountry ? 'Default market set to ' + defaultCountry : 'Default market cleared');
  });


  // Speed buttons
  ['slow', 'fast', 'ultra'].forEach(k => {
    document.getElementById('spd-' + k).addEventListener('click', () => setSpeed(k));
  });

  // [5.0.0] theme, mission collapse, inspector
  document.getElementById('theme-btn').addEventListener('click', toggleTheme);
  document.getElementById('mission-toggle').addEventListener('click', toggleMission);
  document.getElementById('inspector-close').addEventListener('click', closeInspector);
  document.getElementById('kw-input').addEventListener('input', updateMissionSummary);

  // [5.0.0] enrich channels are buttons now, so they toggle a class
  document.querySelectorAll('.enr').forEach(b => {
    b.addEventListener('click', () => {
      b.classList.toggle('on');
      b.querySelector('.chkbox').textContent = b.classList.contains('on') ? '✓' : '';
      updateEnrichEta();
    });
  });

  // Main start/stop button
  document.getElementById('start-btn').addEventListener('click', handleStartStop);

  // Open Maps from the logo
  document.getElementById('logo-btn').addEventListener('click', openMapsNow);

  // Clear needs two presses: cleared leads do NOT pass through the trash, so a
  // single misclick on the rail would destroy a whole run with no undo.
  let clearArmed = null;
  document.getElementById('clear-btn').addEventListener('click', () => {
    if (!leads.length) { clearAll(); return; }
    if (clearArmed) {
      clearTimeout(clearArmed);
      clearArmed = null;
      clearAll();
      return;
    }
    toast('Press Clear again to delete ' + leads.length + ' leads');
    clearArmed = setTimeout(() => { clearArmed = null; }, 3000);
  });

  // Save keyword
  document.getElementById('save-kw-btn').addEventListener('click', saveCurrentKeyword);

  // Settings
  document.getElementById('yelp-key-save').addEventListener('click', saveYelpKey);

  // Enrich
  document.getElementById('enrich-btn').addEventListener('click', handleEnrich);


  // Export menu (Excel / CSV / JSON)
  const expMenu = document.getElementById('export-menu');
  document.getElementById('export-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    expMenu.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.expwrap')) expMenu.classList.add('hidden');
  });
  [['export-xlsx-btn', exportXLSX], ['export-csv-btn', exportCSV], ['export-json-btn', exportJSON]].forEach(([id, fn]) => {
    document.getElementById(id).addEventListener('click', () => {
      expMenu.classList.add('hidden');
      fn();
    });
  });

  // Quick copy
  document.getElementById('copy-phones-btn').addEventListener('click', () => copyList('phone', 'copy-phones-btn'));
  document.getElementById('copy-emails-btn').addEventListener('click', () => copyList('email', 'copy-emails-btn'));
  document.getElementById('copy-sites-btn').addEventListener('click', () => copyList('website', 'copy-sites-btn'));
  document.getElementById('copy-wa-btn').addEventListener('click', () => copyList('whatsapp', 'copy-wa-btn'));
}

function paintSeg(barId, attr, value) {
  document.querySelectorAll('#' + barId + ' .seg').forEach(b => {
    b.classList.toggle('on', b.dataset[attr] === value);
  });
}

// ── TABS ───────────────────────────────────────────────────────────────────────
function switchTab(tab) {
  ['kw', 'buy', 'sv', 'set'].forEach(t => {
    document.getElementById('tab-' + t).classList.toggle('on', t === tab);
    document.getElementById('panel-' + t).classList.toggle('hidden', t !== tab);
  });
  if (tab === 'sv') { renderSavedList(); refreshTrash(); }
  if (tab === 'set') refreshStorageNote();
}

// ── [5.0.0] THEME ─────────────────────────────────────────────────────────────
function applyTheme(t) {
  theme = (t === 'light') ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  const lbl = document.getElementById('theme-label');
  if (lbl) lbl.textContent = theme === 'dark' ? 'Light' : 'Dark';
  // Sun when the button switches to light, moon when it switches to dark
  const icon = document.getElementById('theme-icon');
  if (icon) {
    icon.innerHTML = theme === 'dark'
      ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'
      : '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>';
  }
}
function toggleTheme() {
  applyTheme(theme === 'dark' ? 'light' : 'dark');
  LSDB.localSet('theme', theme);
}

// ── [5.0.0] MISSION SETUP COLLAPSE ────────────────────────────────────────────
// Expanded by default on a fresh session, collapsed automatically once a run
// starts, which hands the vertical space back to the feed.
function setMission(open) {
  missionOpen = !!open;
  document.getElementById('mission-body').classList.toggle('hidden', !missionOpen);
  document.getElementById('mission-caret').classList.toggle('open', missionOpen);
  LSDB.localSet('missionOpen', missionOpen);
}
function toggleMission() { setMission(!missionOpen); }

function updateMissionSummary() {
  const el = document.getElementById('mission-summary');
  if (!el) return;
  const kws = document.getElementById('kw-input').value.split('\n').map(x => x.trim()).filter(Boolean);
  const srcs = activeSources();
  const speedMs = { slow: '2000ms Relaxed', fast: '1200ms Balanced', ultra: '700ms Turbo' }[currentSpeed];
  if (!kws.length) { el.textContent = 'No keywords yet'; return; }
  el.innerHTML = '<b>' + kws.length + '</b> keyword' + (kws.length > 1 ? 's' : '') +
    ' x <b>' + srcs.length + '</b> source' + (srcs.length > 1 ? 's' : '') +
    ' = <b>' + (kws.length * srcs.length) + '</b> jobs &nbsp;·&nbsp; ' + speedMs;
}

// ── [5.0.0] TOAST ─────────────────────────────────────────────────────────────
let toastTimer = null;
function toast(msg) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 1900);
}

// ── BUYER HUNTER UI ────────────────────────────────────────────────────────────
function renderBuyerChips() {
  const regWrap = document.getElementById('buy-regions');
  const typeWrap = document.getElementById('buy-types');
  if (!regWrap || !typeWrap) return;
  regWrap.innerHTML = '';
  typeWrap.innerHTML = '';
  BUYER_REGIONS.forEach(r => {
    const c = document.createElement('div');
    c.className = 'chip' + (buyerRegionSel.includes(r.id) ? ' on' : '');
    c.textContent = r.label;
    c.addEventListener('click', () => {
      buyerRegionSel = buyerRegionSel.includes(r.id)
        ? buyerRegionSel.filter(x => x !== r.id)
        : [...buyerRegionSel, r.id];
      c.classList.toggle('on');
      chrome.storage.local.set({ buyerRegionSel });
      updateBuyerCount();
    });
    regWrap.appendChild(c);
  });
  BUYER_TYPES.forEach(t => {
    const c = document.createElement('div');
    c.className = 'chip' + (buyerTypeSel.includes(t.id) ? ' on' : '');
    c.textContent = t.label;
    c.addEventListener('click', () => {
      buyerTypeSel = buyerTypeSel.includes(t.id)
        ? buyerTypeSel.filter(x => x !== t.id)
        : [...buyerTypeSel, t.id];
      c.classList.toggle('on');
      chrome.storage.local.set({ buyerTypeSel });
      updateBuyerCount();
    });
    typeWrap.appendChild(c);
  });
  renderCustomRegions();
  updateBuyerCount();
}

function renderCustomRegions() {
  const wrap = document.getElementById('buy-custom-regions');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (!customRegions.length) {
    const hint = document.createElement('div');
    hint.className = 'mutetext';
    hint.textContent = 'None yet. Add one below.';
    wrap.appendChild(hint);
    return;
  }
  customRegions.forEach(r => {
    const c = document.createElement('div');
    c.className = 'chip own' + (buyerRegionSel.includes(r.id) ? ' on' : '');
    const label = document.createElement('span');
    label.textContent = r.label + ' (' + r.cities.length + ')';
    label.title = r.cities.join(', ');
    label.addEventListener('click', () => {
      buyerRegionSel = buyerRegionSel.includes(r.id)
        ? buyerRegionSel.filter(x => x !== r.id)
        : [...buyerRegionSel, r.id];
      c.classList.toggle('on');
      LSDB.localSet('buyerRegionSel', buyerRegionSel);
      updateBuyerCount();
    });
    const x = document.createElement('button');
    x.className = 'chipx';
    x.textContent = '✕';
    x.title = 'Delete this region';
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      customRegions = customRegions.filter(z => z.id !== r.id);
      buyerRegionSel = buyerRegionSel.filter(z => z !== r.id);
      LSDB.localSet('customRegions', customRegions);
      LSDB.localSet('buyerRegionSel', buyerRegionSel);
      renderCustomRegions();
      updateBuyerCount();
      logLine('Region deleted: ' + r.label);
    });
    c.appendChild(label);
    c.appendChild(x);
    wrap.appendChild(c);
  });
}

function addCustomRegion() {
  const nameEl = document.getElementById('newregion-name');
  const cityEl = document.getElementById('newregion-cities');
  const label = nameEl.value.trim();
  const cities = parseCustomCities(cityEl.value);
  const btn = document.getElementById('newregion-add');
  if (!label || !cities.length) {
    btn.textContent = 'NAME + CITIES NEEDED';
    setTimeout(() => { btn.textContent = 'ADD REGION'; }, 1800);
    return;
  }
  const id = 'own-' + Date.now().toString(36);
  customRegions.push({ id, label, cities });
  buyerRegionSel.push(id);
  LSDB.localSet('customRegions', customRegions);
  LSDB.localSet('buyerRegionSel', buyerRegionSel);
  nameEl.value = '';
  cityEl.value = '';
  renderCustomRegions();
  updateBuyerCount();
  logLine('Region added: ' + label + ' (' + cities.length + ' cities)', 'ok');
}

// [4.10.0] Default market dropdown, built from the locale pack
function populateCountrySelect() {
  const sel = document.getElementById('default-country');
  if (!sel) return;
  sel.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = 'Not set, leave local numbers alone';
  sel.appendChild(none);
  LSI18N.COUNTRIES.slice().sort((a, b) => a.names[0].localeCompare(b.names[0])).forEach(c => {
    const o = document.createElement('option');
    o.value = c.iso;
    o.textContent = c.names[0].replace(/\b\w/g, m => m.toUpperCase()) + '  (+' + c.dial + ')';
    sel.appendChild(o);
  });
}

function updateBuyerCount() {
  const el = document.getElementById('buy-count');
  if (!el) return;
  const n = selectedBuyerTypeKws().length * selectedBuyerCities().length;
  el.textContent = n + ' SEARCHES' + (n > 60 ? ' · BIG RUN, CONSIDER FEWER REGIONS' : '');
}

function buildBuyerQueue() {
  const kws = selectedBuyerTypeKws();
  const cities = selectedBuyerCities();
  if (!kws.length || !cities.length) {
    setStatus('PICK AT LEAST ONE TYPE AND ONE REGION OR CITY', false);
    return;
  }
  const lines = buildBuyerLines(kws, cities);
  document.getElementById('kw-input').value = lines.join('\n');
  switchTab('kw');
  setStatus('QUEUE BUILT · ' + lines.length + ' SEARCHES READY, PRESS START', false);
  logLine('Queue built: ' + lines.length + ' searches from ' + kws.length + ' types x ' + cities.length + ' cities');
}

function populateTypeFilter() {
  const sel = document.getElementById('flt-type');
  if (!sel) return;
  BUYER_TYPES.forEach(t => {
    const o = document.createElement('option');
    o.value = t.label;
    o.textContent = t.label;
    sel.appendChild(o);
  });
}

function onTypeFilterChange() {
  typeFilter = document.getElementById('flt-type').value;
  renderFeed();
  updateExportBar();
}

// ── SOURCES ────────────────────────────────────────────────────────────────────
function toggleSource(s) {
  sources[s] = !sources[s];
  document.getElementById('src-' + s).classList.toggle('on', sources[s]);
  LSDB.localSet('sources', sources);
  updateMissionSummary();
}

function applySourceChips() {
  Object.keys(sources).forEach(s => {
    const el = document.getElementById('src-' + s);
    if (el) el.classList.toggle('on', !!sources[s]);
  });
}

function activeSources() {
  return Object.keys(sources).filter(s => sources[s]);
}

// ── [4.8.0] CONTACT LINKS TOGGLE ───────────────────────────────────────────────
// Off means website, email and social columns are left out of the cards, the
// copy buttons and the exported files. The label now matches the behaviour.
function toggleContacts() {
  showContacts = !showContacts;
  applyContactsToggle();
  chrome.storage.local.set({ showContacts });
  renderFeed();
  updateExportBar();
}

function applyContactsToggle() {
  document.getElementById('extract-toggle').classList.toggle('on', showContacts);
  document.getElementById('sw-extract').textContent = showContacts ? '✓' : '';
  document.getElementById('copy-emails-btn').disabled = !showContacts;
  document.getElementById('copy-sites-btn').disabled = !showContacts;
  const wa = document.getElementById('copy-wa-btn');
  if (wa) wa.disabled = !showContacts;
}

// ── [4.9.0] APPEND MODE ────────────────────────────────────────────────────────
// Before this, every run silently destroyed the previous one's results. With it
// on, a new run merges into the existing list and the worker dedupes across
// both, so a buyer queue can be built up over several sessions.
function toggleAppend() {
  appendMode = !appendMode;
  applyAppendToggle();
  LSDB.localSet('appendMode', appendMode);
}

function applyAppendToggle() {
  document.getElementById('append-toggle').classList.toggle('on', appendMode);
  document.getElementById('sw-append').textContent = appendMode ? '✓' : '';
}

// ── [4.9.0] TRASH ──────────────────────────────────────────────────────────────
function refreshTrash() {
  chrome.runtime.sendMessage({ type: 'POPUP_TRASH_LIST' }, (res) => {
    if (chrome.runtime.lastError || !res) { renderTrash([]); return; }
    renderTrash(res.trash || []);
  });
}

function renderTrash(trash) {
  const countEl = document.getElementById('trash-count');
  if (countEl) countEl.textContent = trash.length;
  const badge = document.getElementById('rail-trash-badge');
  if (badge) { badge.textContent = trash.length; badge.classList.toggle('zero', trash.length === 0); }
  const el = document.getElementById('trash-list');
  if (!el) return;

  if (!trash.length) {
    el.innerHTML = '<div class="mutetext" style="padding:0 0 8px">Nothing deleted yet.</div>';
    return;
  }

  el.innerHTML = '';
  trash.forEach(entry => {
    const lead = entry.lead || {};
    const item = document.createElement('div');
    item.className = 'listitem trash';

    const dot = document.createElement('div');
    dot.className = 'litdot';

    const name = document.createElement('div');
    name.className = 'litname';
    name.textContent = lead.name || '(unnamed)';
    name.title = (lead.address || '') + (entry.at ? '  ·  deleted ' + new Date(entry.at).toLocaleString() : '');

    const restore = document.createElement('button');
    restore.className = 'restore';
    restore.textContent = 'RESTORE';
    restore.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = (lead.name || '').toLowerCase() + '|' + (lead.address || '').toLowerCase();
      chrome.runtime.sendMessage({ type: 'POPUP_TRASH_RESTORE', key }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) return;
        leads = res.leads || leads;
        renderFeed();
        updateCounters();
        updateExportBar();
        refreshTrash();
        logLine('Restored: ' + (lead.name || 'lead'), 'ok');
      });
    });

    item.appendChild(dot);
    item.appendChild(name);
    item.appendChild(restore);
    el.appendChild(item);
  });
}

function clearTrash() {
  chrome.runtime.sendMessage({ type: 'POPUP_TRASH_CLEAR' }, () => {
    refreshTrash();
    logLine('Trash emptied');
  });
}

// ── [4.9.0] BLOCK BANNER ───────────────────────────────────────────────────────
function showBlockBar(reason) {
  const bar = document.getElementById('block-bar');
  document.getElementById('block-text').textContent = reason;
  bar.classList.add('on');
}

function hideBlockBar() {
  document.getElementById('block-bar').classList.remove('on');
}

function resumeRun() {
  hideBlockBar();
  scraping = true;
  runFinished = false;
  setScrapingUI(true);
  startTimer();
  setStatus('RESUMING…', true);
  chrome.runtime.sendMessage({ type: 'POPUP_RESUME' }, () => {});
  document.getElementById('resume-sec').classList.add('hidden');
}

// ── FILTERING ──────────────────────────────────────────────────────────────────
function hasWebsite(lead) {
  const w = (lead && lead.website != null) ? String(lead.website) : '';
  return w.trim() !== '';
}

function metaOf(lead) {
  return leadMeta[leadKey(lead)] || { star: false, contacted: false };
}

function matchesSearch(lead) {
  if (!searchTerm) return true;
  const hay = [lead.name, lead.address, lead.category, lead.phone, lead.email, lead.emails, lead.website, lead.keyword]
    .filter(Boolean).join(' ').toLowerCase();
  return hay.indexOf(searchTerm) !== -1;
}

function passesFilter(lead) {
  if (typeFilter !== 'all' && buyerTypeOf(lead.keyword) !== typeFilter) return false;
  if (webFilter === 'has' && !hasWebsite(lead)) return false;
  if (webFilter === 'no' && hasWebsite(lead)) return false;
  const m = metaOf(lead);
  if (statusFilter === 'star' && !m.star) return false;
  if (statusFilter === 'new' && m.contacted) return false;
  if (!matchesSearch(lead)) return false;
  return true;
}

function sortLeads(arr) {
  if (sortMode === 'found') return arr;
  const out = arr.slice();
  if (sortMode === 'name') {
    out.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  } else if (sortMode === 'rating') {
    out.sort((a, b) => (b.rating || 0) - (a.rating || 0));
  } else if (sortMode === 'reviews') {
    out.sort((a, b) => (b.reviews || 0) - (a.reviews || 0));
  }
  return out;
}

function getVisibleLeads() {
  return sortLeads(leads.filter(passesFilter));
}

function leadKey(l) {
  // Lowercased so it matches the background worker's key exactly. Enrich now
  // targets specific leads by key, so the two sides must agree.
  return (l.name || '').toLowerCase() + '|' + (l.address || '').toLowerCase();
}

// ── FEED RENDER ────────────────────────────────────────────────────────────────
function feedEl() { return document.getElementById('feed'); }

function isNearBottom() {
  const f = feedEl();
  return f.scrollHeight - f.scrollTop - f.clientHeight < 48;
}

function showEmptyState() {
  const msg = leads.length === 0
    ? 'Open Mission Setup, enter a keyword, pick your sources,<br>then press Start Sniping.'
    : 'No leads match the current filters or search.';
  feedEl().innerHTML =
    '<div class="empty" id="empty-state">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">' +
      '<circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 5 5"/></svg>' +
      '<div>' + msg + '</div>' +
    '</div>';
}

// Full rebuild. Used on filter, sort, search and delete, never on every batch.
function renderFeed(freshKeys) {
  const feed = feedEl();
  const visible = getVisibleLeads();
  feed.innerHTML = '';

  if (visible.length === 0) {
    showEmptyState();
    return;
  }

  const frag = document.createDocumentFragment();
  visible.forEach((lead, i) => {
    const fresh = freshKeys ? freshKeys.has(leadKey(lead)) : false;
    frag.appendChild(buildCard(lead, fresh, i + 1));
  });
  feed.appendChild(frag);
}

// [4.8.0] Incremental append during a run. The feed no longer rebuilds every
// card on every batch, and the scroll position is only forced to the bottom if
// the user was already there.
function appendFresh(freshLeads) {
  if (sortMode !== 'found') { renderFeed(); return; }

  const passing = (freshLeads || []).filter(passesFilter);
  if (!passing.length) return;

  const feed = feedEl();
  const stick = isNearBottom();
  const empty = document.getElementById('empty-state');
  if (empty) { feed.innerHTML = ''; }

  let n = feed.querySelectorAll('.card').length;
  const frag = document.createDocumentFragment();
  passing.forEach(l => frag.appendChild(buildCard(l, true, ++n)));
  feed.appendChild(frag);

  if (stick) feed.scrollTop = feed.scrollHeight;
}

function ico(d) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
         'stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
}
const IC = {
  pin:   ico('<path d="M12 21s7-5.5 7-11a7 7 0 1 0-14 0c0 5.5 7 11 7 11Z"/><circle cx="12" cy="10" r="2.6"/>'),
  tel:   ico('<path d="M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z"/>'),
  mail:  ico('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3.5 7 8.5 6 8.5-6"/>'),
  globe: ico('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a16 16 0 0 1 0 18a16 16 0 0 1 0-18Z"/>'),
  chat:  ico('<path d="M21 11.5a8 8 0 0 1-11.6 7.1L4 20l1.5-5A8 8 0 1 1 21 11.5Z"/>'),
  link:  ico('<path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/>')
};

function buildCard(lead, fresh, num) {
  const m = metaOf(lead);
  const div = document.createElement('div');
  div.className = 'card' + (fresh ? ' new' : '') + (m.star ? ' is-starred' : '') + (m.contacted ? ' is-contacted' : '');
  div.dataset.key = leadKey(lead);

  // meta line: rating, reviews, category, hours
  const meta = [];
  if (lead.rating !== null && lead.rating !== undefined) {
    meta.push('<span class="star">★ ' + esc(lead.rating) + '</span>' +
              (lead.reviews ? ' <span>(' + esc(lead.reviews) + ')</span>' : ''));
  }
  if (lead.category) meta.push('<span dir="auto">' + esc(lead.category) + '</span>');

  // badges
  let bd = '';
  const src = lead.source || 'google';
  bd += '<span class="b src-' + esc(src) + '">' + esc((SOURCE_LABELS[src] || src).toUpperCase()) + '</span>';
  const bType = buyerTypeOf(lead.keyword);
  if (bType) bd += '<span class="b buyer">' + esc(bType.toUpperCase()) + '</span>';
  if (lead.status) {
    const c = lead.open === undefined ? 'hours' : (lead.open ? 'open' : 'closed');
    bd += '<span class="b ' + c + '">' + esc(lead.status.toUpperCase()) + '</span>';
  } else if (lead.open !== undefined) {
    bd += '<span class="b ' + (lead.open ? 'open' : 'closed') + '">' + (lead.open ? 'OPEN' : 'CLOSED') + '</span>';
  }
  if (showContacts && hasWebsite(lead)) {
    bd += lead.websiteDiscovered ? '<span class="b found">SITE FOUND</span>' : '<span class="b web">WEBSITE</span>';
  }
  if (lead.phone) {
    bd += lead.phoneE164
      ? '<span class="b e164">' + esc(lead.phoneE164) + '</span>'
      : '<span class="b phone">PHONE</span>';
  }
  if (showContacts && lead.email) {
    if (lead.emailVerified === 'yes') bd += '<span class="b verified">EMAIL · MX OK</span>';
    else if (lead.emailVerified === 'no') bd += '<span class="b unverified">EMAIL · NO MX</span>';
    else bd += '<span class="b email">EMAIL</span>';
  }
  if (showContacts && lead.whatsapp) bd += '<span class="b whatsapp">WHATSAPP</span>';
  if (showContacts && lead.telegram) bd += '<span class="b telegram">TELEGRAM</span>';
  if (m.star) bd += '<span class="b starred">STARRED</span>';
  if (m.contacted) bd += '<span class="b contacted">CONTACTED</span>';

  // contact lines
  let lines = '';
  if (lead.address) {
    lines += '<div class="cl" dir="auto">' + IC.pin + '<span>' + esc(lead.address) + '</span></div>';
  }
  const inline = [];
  if (lead.phone) inline.push(IC.tel + '<span class="mono">' + esc(lead.phone) + '</span>');
  if (showContacts && lead.email) inline.push(IC.mail + '<span class="mono">' + esc(lead.email) + '</span>');
  if (showContacts && hasWebsite(lead)) {
    const w = String(lead.website).trim();
    inline.push(/^https?:\/\//i.test(w)
      ? IC.globe + '<a href="' + esc(w) + '" target="_blank" rel="noopener noreferrer">' + esc(shortenUrl(w)) + '</a>'
      : IC.globe + '<span>' + esc(w) + '</span>');
  }
  if (inline.length) lines += '<div class="cl wide" style="gap:12px">' + inline.join('') + '</div>';

  if (showContacts) {
    const chans = [];
    if (lead.whatsapp) {
      chans.push('<a href="https://wa.me/' + esc(String(lead.whatsapp).replace(/[^\d]/g, '')) +
                 '" target="_blank" rel="noopener noreferrer">WhatsApp</a>');
    }
    ['linkedin', 'facebook', 'instagram', 'youtube', 'telegram', 'tiktok'].forEach(k => {
      if (lead[k]) chans.push('<a href="' + esc(lead[k]) + '" target="_blank" rel="noopener noreferrer">' +
                              k.charAt(0).toUpperCase() + k.slice(1) + '</a>');
    });
    if (chans.length) lines += '<div class="cl wide" style="gap:10px">' + IC.link + chans.join('') + '</div>';
  }

  div.innerHTML =
    '<div class="crow1">' +
      '<div class="cnum mono">#' + num + '</div>' +
      '<div class="cmain">' +
        '<div class="cname" dir="auto">' + esc(lead.name) + '</div>' +
        (meta.length ? '<div class="cmeta">' + meta.join('<span>·</span>') + '</div>' : '') +
        '<div class="badges">' + bd + '</div>' +
        '<div class="clines">' + lines + '</div>' +
      '</div>' +
      '<div class="cacts">' +
        '<button class="abtn star' + (m.star ? ' on' : '') + '" data-act="star" title="Star">★</button>' +
        '<button class="abtn done' + (m.contacted ? ' on' : '') + '" data-act="contacted" title="Mark contacted">✓</button>' +
        '<button class="abtn del" data-act="delete" title="Delete">✕</button>' +
      '</div>' +
    '</div>';

  if (fresh) setTimeout(() => div.classList.remove('new'), 700);
  return div;
}

// ── [4.8.0] PER-LEAD ACTIONS ───────────────────────────────────────────────────
function onFeedClick(e) {
  const btn = e.target.closest('.abtn');
  if (!btn) {
    // [5.0.0] clicking the card body opens the detail panel, but never when the
    // click was on a link the user meant to follow
    if (e.target.closest('a')) return;
    const c = e.target.closest('.card');
    if (c) openInspector(c.dataset.key);
    return;
  }
  const card = btn.closest('.card');
  if (!card) return;
  const key = card.dataset.key;
  const act = btn.dataset.act;

  if (act === 'delete') {
    deleteLead(key);
    return;
  }

  const m = leadMeta[key] || { star: false, contacted: false };
  if (act === 'star') m.star = !m.star;
  if (act === 'contacted') m.contacted = !m.contacted;
  leadMeta[key] = m;
  LSDB.set('leadMeta', leadMeta);

  // Repaint just this card unless the change filters it out of the current view
  const lead = leads.find(l => leadKey(l) === key);
  if (!lead) return;
  if (!passesFilter(lead)) {
    renderFeed();
    updateExportBar();
    return;
  }
  const num = card.querySelector('.cnum').textContent.replace('#', '');
  const rebuilt = buildCard(lead, false, num);
  card.replaceWith(rebuilt);
  updateExportBar();
}

// ── [5.0.0] LEAD INSPECTOR ────────────────────────────────────────────────────
function closeInspector() {
  inspectedKey = '';
  document.getElementById('inspector').classList.remove('open');
}

function openInspector(key) {
  const lead = leads.find(l => leadKey(l) === key);
  if (!lead) return;
  inspectedKey = key;
  const m = metaOf(lead);
  const body = document.getElementById('inspector-body');

  const row = (k, v) => v ? '<dt>' + esc(k) + '</dt><dd dir="auto">' + v + '</dd>' : '';
  const link = u => '<a href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + esc(shortenUrl(u)) + '</a>';

  let html = '<div class="cname" dir="auto" style="font-size:14px">' + esc(lead.name) + '</div>';
  html += '<dl class="kv">';
  html += row('Source', esc(SOURCE_LABELS[lead.source] || lead.source || ''));
  html += row('Keyword', esc(lead.keyword || ''));
  html += row('Buyer type', esc(buyerTypeOf(lead.keyword)));
  html += row('Category', esc(lead.category || ''));
  html += row('Rating', lead.rating != null ? esc(lead.rating) + (lead.reviews ? ' (' + esc(lead.reviews) + ' reviews)' : '') : '');
  html += row('Address', esc(lead.address || ''));
  html += row('Phone', lead.phone ? '<span class="mono">' + esc(lead.phone) + '</span>' : '');
  html += row('E.164', lead.phoneE164 ? '<span class="mono">' + esc(lead.phoneE164) + '</span>' +
              (lead.phoneCountry ? ' · ' + esc(lead.phoneCountry) : '') : '');
  if (showContacts) {
    html += row('Emails', lead.emails ? '<span class="mono">' + esc(lead.emails).replace(/; /g, '<br>') + '</span>' : '');
    html += row('MX check', lead.emailVerified ? esc(lead.emailVerified) : '');
    html += row('Website', hasWebsite(lead) ? link(lead.website) +
                (lead.websiteDiscovered ? ' <span class="b found">FOUND</span>' : '') : '');
    html += row('WhatsApp', lead.whatsapp
      ? '<a href="https://wa.me/' + esc(String(lead.whatsapp).replace(/[^\d]/g, '')) + '" target="_blank" rel="noopener noreferrer">' +
        esc(lead.whatsapp) + '</a>' + (lead.whatsappInferred ? ' <span class="b unverified">INFERRED</span>' : '')
      : '');
    ['linkedin', 'facebook', 'instagram', 'youtube', 'telegram', 'tiktok'].forEach(k => {
      if (lead[k]) html += row(k.charAt(0).toUpperCase() + k.slice(1),
        link(lead[k]) + (lead[k + 'Source'] === 'site' ? ' <span class="b web">SITE</span>' : ''));
    });
  }
  html += row('Maps', lead.mapsUrl ? link(lead.mapsUrl) : '');
  html += '</dl>';
  html += '<div class="lbl" style="margin-top:4px">NOTES</div>';
  html += '<textarea class="notearea" id="lead-note" placeholder="Anything you want to remember about this lead"></textarea>';

  body.innerHTML = html;
  const note = document.getElementById('lead-note');
  note.value = m.note || '';
  note.addEventListener('input', () => {
    const mm = leadMeta[key] || { star: false, contacted: false };
    mm.note = note.value;
    leadMeta[key] = mm;
    LSDB.set('leadMeta', leadMeta);
  });

  document.getElementById('inspector').classList.add('open');
}

function deleteLead(key) {
  const before = leads.length;
  leads = leads.filter(l => leadKey(l) !== key);
  if (leads.length === before) return;
  delete leadMeta[key];
  if (inspectedKey === key) closeInspector();
  LSDB.set('leads', leads);
  LSDB.set('leadMeta', leadMeta);
  chrome.runtime.sendMessage({ type: 'POPUP_DELETE_LEAD', key }, () => {
    if (chrome.runtime.lastError) { /* worker asleep, storage already updated */ }
  });
  renderFeed();
  updateCounters();
  updateExportBar();
  refreshTrash();
  logLine('Lead deleted and moved to trash, ' + leads.length + ' remaining');
}

function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortenUrl(url) {
  try { return new URL(url).hostname.replace('www.', ''); } catch(e) { return url; }
}

// ── SPEED ──────────────────────────────────────────────────────────────────────
function setSpeed(s) {
  currentSpeed = s;
  applySpeedButtons();
  LSDB.localSet('currentSpeed', currentSpeed);
  updateMissionSummary();
}

function applySpeedButtons() {
  ['slow', 'fast', 'ultra'].forEach(k => {
    const el = document.getElementById('spd-' + k);
    if (el) el.classList.toggle('on', k === currentSpeed);
  });
}

// ── START / STOP ───────────────────────────────────────────────────────────────
function handleStartStop() {
  if (scraping) {
    stopScraping();
  } else {
    startScraping();
  }
}

function startScraping() {
  const raw = document.getElementById('kw-input').value.trim();
  if (!raw) {
    setStatus('ENTER A KEYWORD FIRST', false);
    logLine('Start refused: no keyword entered', 'err');
    return;
  }
  const srcs = activeSources();
  if (srcs.length === 0) {
    setStatus('PICK AT LEAST ONE SOURCE', false);
    logLine('Start refused: no source selected', 'err');
    return;
  }

  const keywords = raw.split('\n').map(s => s.trim()).filter(Boolean);
  // [4.9.0] append mode keeps the existing list; the worker dedupes across both
  if (!appendMode) {
    leads = [];
    leadMeta = {};
  }
  elapsed = 0;
  scraping = true;
  // Persisted so the timer survives the popup being closed and reopened mid-run
  chrome.storage.local.set({ scrapeStart: Date.now() });
  jobIndex = 0;
  jobTotal = keywords.length * srcs.length;
  runFinished = false;

  // Reset UI
  hideBlockBar();
  document.getElementById('resume-sec').classList.add('hidden');
  document.getElementById('found-num').textContent = String(leads.length);
  document.getElementById('skip-val').textContent = '0';
  document.getElementById('duration-val').textContent = '0:00';
  
  LSDB.set('leadMeta', leadMeta);
  updateRing();
  renderFeed();
  updateExportBar();

  setScrapingUI(true);
  setStatus('STARTING ' + srcs.length + ' SOURCE' + (srcs.length > 1 ? 'S' : '') + '…', true);
  logLine('Run started: ' + keywords.length + ' keyword(s) x ' + srcs.length + ' source(s) = ' + jobTotal + ' jobs, speed ' + currentSpeed + (appendMode ? ', adding to ' + leads.length + ' existing leads' : ''));
  startTimer();

  chrome.runtime.sendMessage({ type: 'POPUP_START', keywords, sources: srcs, speed: currentSpeed, appendMode }, () => {
    if (chrome.runtime.lastError) {
      setStatus('ERROR: ' + chrome.runtime.lastError.message, false);
      logLine('Start failed: ' + chrome.runtime.lastError.message, 'err');
      setScrapingUI(false);
      scraping = false;
      clearInterval(timerInterval);
    }
  });
}

function stopScraping() {
  chrome.runtime.sendMessage({ type: 'POPUP_STOP' }, () => {});
  logLine('Stop requested by user');
  onScrapingStopped();
}

function onScrapingStopped() {
  if (!scraping && runFinished) return;
  scraping = false;
  runFinished = true;
  chrome.storage.local.remove('scrapeStart');
  clearInterval(timerInterval);
  timerInterval = null;
  setScrapingUI(false);
  setStatus('DONE · ' + leads.length + ' LEADS COLLECTED', false);
  logLine('Run finished: ' + leads.length + ' leads collected in ' + document.getElementById('duration-val').textContent, 'ok');
  updateRing();
  updateExportBar();
}

// ── UI HELPERS ─────────────────────────────────────────────────────────────────
function setScrapingUI(on) {
  const btn = document.getElementById('start-btn');
  const lbl = document.getElementById('start-label');
  btn.classList.toggle('stop', on);
  lbl.textContent = on ? 'Stop' : 'Start Sniping';
  btn.querySelector('svg').innerHTML = on
    ? '<rect x="6" y="6" width="12" height="12" rx="2"/>'
    : '<polygon points="6,4 20,12 6,20"/>';
  // Setup collapses on run so the feed gets the space back
  if (on && missionOpen) setMission(false);
}

// [5.0.0] The dedicated status bar is gone. Live state shows on the header job
// label, and anything worth keeping goes to the activity log, which persists.
function setStatus(txt, active) {
  const el = document.getElementById('job-label');
  if (el && !scraping) el.textContent = String(txt).split('·')[0].trim().slice(0, 22).toUpperCase();
}

function startTimer() {
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    elapsed++;
    const m = Math.floor(elapsed / 60);
    const s = elapsed % 60;
    document.getElementById('duration-val').textContent = m + ':' + String(s).padStart(2, '0');
  }, 1000);
}

// ── COUNTERS AND RING ──────────────────────────────────────────────────────────
function updateCounters() {
  document.getElementById('found-num').textContent = leads.length;
  updateRing();
}

// [4.8.0] The ring tracks run progress against the real job count instead of a
// hardcoded 300 leads, so it stays meaningful on a sixty search buyer queue.
function updateRing() {
  const lbl = document.querySelector('.ctr-lbl');
  let pct = 0;
  if (jobTotal > 0) {
    // A run that has already finished, including one restored from storage on
    // reopen, shows a complete ring rather than an empty one.
    pct = scraping ? Math.min(jobIndex / jobTotal, 1) : ((runFinished || leads.length > 0) ? 1 : 0);
  }
  document.getElementById('ring-fg').style.strokeDashoffset = RING_C - RING_C * pct;
  if (lbl) {
    lbl.textContent = (scraping && jobTotal > 0)
      ? 'JOB ' + Math.min(jobIndex + 1, jobTotal) + '/' + jobTotal
      : (leads.length ? 'LEADS' : 'READY');
  }
}

function updateExportBar() {
  const visible = getVisibleLeads();
  document.getElementById('showing-stat').textContent = visible.length;
  document.getElementById('total-stat').textContent = leads.length;
  document.getElementById('web-stat').textContent = showContacts ? visible.filter(hasWebsite).length : 0;
  document.getElementById('phone-stat').textContent = visible.filter(l => l.phone).length;
  document.getElementById('email-stat').textContent = showContacts ? visible.filter(l => l.email).length : 0;
  document.getElementById('export-btn').disabled = visible.length === 0;
  // [4.8.0] enrich now works on the visible set, so it gates on the visible count
  document.getElementById('enrich-btn').disabled = !enriching && (visible.length === 0 || scraping);
  updateEnrichEta();
}

// ── ENRICH ─────────────────────────────────────────────────────────────────────
function enrichOptions() {
  const on = id => document.getElementById(id).classList.contains('on');
  return {
    emails: on('en-emails'),
    linkedin: on('en-li'),
    facebook: on('en-fb'),
    instagram: on('en-ig'),
    whatsapp: on('en-wa'),
    defaultCountry: defaultCountry
  };
}

// [4.8.0] Honest time estimate. Each social lookup carries a fixed 1.2s throttle
// plus the fetch itself; the email pass may hit up to four URLs per lead.
// [4.10.0] The site crawl collects channels at the same time as emails, so a
// search-engine lookup is only needed for the ones the site did not list.
// Roughly half of leads with a website list their own channels, hence 0.5.
function estimateSeconds(n, o) {
  let per = 0;
  if (o.emails) per += 3.2;                 // up to 5 pages, early exit typical
  if (o.linkedin) per += o.emails ? 1.2 : 2.4;
  if (o.facebook) per += o.emails ? 1.2 : 2.4;
  if (o.instagram) per += o.emails ? 1.2 : 2.4;
  // WhatsApp comes out of markup already fetched, or from the normalised phone
  return Math.round(n * per);
}

function humanDuration(secs) {
  if (secs < 60) return '~' + secs + 's';
  if (secs < 3600) return '~' + Math.round(secs / 60) + 'm';
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  return '~' + h + 'h' + (m ? ' ' + m + 'm' : '');
}

function updateEnrichEta() {
  const el = document.getElementById('enrich-eta');
  if (!el) return;
  if (enriching) { el.textContent = ''; return; }
  const n = getVisibleLeads().length;
  const o = enrichOptions();
  const secs = estimateSeconds(n, o);
  el.textContent = (n === 0 || secs === 0) ? '' : humanDuration(secs);
}

function handleEnrich() {
  if (enriching) {
    chrome.runtime.sendMessage({ type: 'POPUP_ENRICH_STOP' }, () => {});
    setEnrichUI(false);
    logLine('Enrich stop requested');
    return;
  }
  const options = enrichOptions();
  if (!options.emails && !options.linkedin && !options.facebook && !options.instagram) {
    document.getElementById('enrich-progress').textContent = 'pick at least one';
    return;
  }
  // [4.8.0] Enrich the leads you are actually looking at, not the whole array
  const targets = getVisibleLeads();
  const targetKeys = targets.map(leadKey);
  if (!targetKeys.length) return;

  setEnrichUI(true);
  document.getElementById('enrich-progress').textContent = '0/' + targetKeys.length;
  logLine('Enrich started on ' + targetKeys.length + ' visible leads, estimated ' + humanDuration(estimateSeconds(targetKeys.length, options)));
  chrome.runtime.sendMessage({ type: 'POPUP_ENRICH', options, targetKeys }, () => {});
}

function setEnrichUI(on) {
  enriching = on;
  const btn = document.getElementById('enrich-btn');
  document.getElementById('enrich-label').textContent = on ? 'Stop Enrich' : 'Enrich Visible';
  btn.classList.toggle('stop', on);
  btn.disabled = false;
  updateEnrichEta();
}

// ── LISTEN TO BACKGROUND ───────────────────────────────────────────────────────
function listenToBackground() {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'LEADS_UPDATE') {
      leads = msg.leads;
      appendFresh(msg.fresh || []);   // [4.8.0] incremental, no scroll hijack
      updateCounters();
      updateExportBar();
      if (msg.skipped !== undefined) {
        document.getElementById('skip-val').textContent = msg.skipped;
      }
      if (scraping) setStatus('SCRAPING · ' + leads.length + ' FOUND…', true);
    }
    if (msg.type === 'KEYWORD_UPDATE') {
      const srcName = SOURCE_LABELS[msg.source] || msg.source || '';
      jobIndex = msg.index || 0;
      jobTotal = msg.total || jobTotal;
      const label = msg.keyword + '  [' + srcName + ']' + (msg.total > 1 ? '  (' + (msg.index + 1) + '/' + msg.total + ')' : '');
      /* [5.0.0] the query strip was folded into the job label */
      setStatus(srcName.toUpperCase() + ' ' + (msg.index + 1) + '/' + msg.total + ' · ' + leads.length + ' FOUND…', true);
      logLine('Job ' + (msg.index + 1) + '/' + msg.total + ' · ' + srcName + ' · ' + msg.keyword);
      updateRing();
    }
    if (msg.type === 'SOURCE_NOTE') {
      // [4.8.0] notes land in the log and stay instead of overwriting the status
      logLine(String(msg.note || ''), noteKind(msg.note));
    }
    if (msg.type === 'STATUS_UPDATE' && !msg.scraping) {
      onScrapingStopped();
    }
    // [4.9.0] A captcha or rate limit used to look exactly like a finished run.
    // Now the queue holds its place and says what happened.
    if (msg.type === 'RUN_BLOCKED') {
      scraping = false;
      clearInterval(timerInterval);
      setScrapingUI(false);
      const where = 'Stopped at job ' + (msg.jobIndex + 1) + ' of ' + msg.jobTotal + ', ' + msg.leads + ' leads kept.';
      showBlockBar(msg.reason + ' ' + where);
      setStatus('BLOCKED · RUN PAUSED', false);
      logLine('BLOCKED: ' + msg.reason + ' ' + where, 'err');
      updateExportBar();
      refreshTrash();
    }
    if (msg.type === 'ENRICH_PROGRESS') {
      leads = msg.leads || leads;
      document.getElementById('enrich-progress').textContent = msg.done + '/' + msg.total;
      renderFeed();
      updateCounters();
      updateExportBar();
    }
    if (msg.type === 'ENRICH_DONE') {
      leads = msg.leads || leads;
      setEnrichUI(false);
      document.getElementById('enrich-progress').textContent =
        (msg.aborted ? 'stopped at ' : 'done ') + msg.total;
      logLine('Enrich ' + (msg.aborted ? 'stopped at ' : 'finished, ') + msg.total + ' leads processed', msg.aborted ? '' : 'ok');
      renderFeed();
      updateCounters();
      updateExportBar();
    }
  });
}

function syncBackgroundState() {
  chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    if (res.enriching) setEnrichUI(true);
    if (res.jobTotal) { jobTotal = res.jobTotal; jobIndex = res.jobIndex || 0; updateRing(); }

    // The stored scraping flag can be stale: if the worker died mid-run it
    // reboots with scraping=false while storage still says true, and the
    // popup would show a phantom run forever. The worker's answer wins.
    if (!res.scraping && scraping) onScrapingStopped();
    // During a live run the worker's lead list is fresher than the debounced
    // storage copy loadStorage painted.
    if (res.scraping && Array.isArray(res.leads) && res.leads.length > leads.length) {
      leads = res.leads;
      renderFeed();
      updateCounters();
      updateExportBar();
    }

    // [4.9.0] An interrupted run keeps its checkpoint, so it can be picked up
    // rather than restarted from the first keyword.
    if (res.blocked && res.blockReason) showBlockBar(res.blockReason);
    if (res.resumable) {
      // The hidden class carries display:none !important, so style.display=''
      // could never actually reveal this button.
      const hint = 'A previous run stopped at job ' + (res.resumeAt + 1) + ' of ' + res.resumeTotal + '. Resuming continues from there instead of starting over.';
      document.getElementById('resume-sec').classList.remove('hidden');
      document.getElementById('resume-btn').title = hint;
      logLine(hint);
    }
  });
}

// ── STORAGE ────────────────────────────────────────────────────────────────────
// [4.9.0] Bulk collections (leads, leadMeta, trash) now live in IndexedDB via
// LSDB; settings stay in chrome.storage.local. LSDB.get routes each key to the
// right backing store, so callers do not have to know which is which.
async function loadStorage() {
  const res = await LSDB.getMany([
    'scraping', 'savedSearches', 'sources', 'yelpKey', 'buyerTypeSel', 'buyerRegionSel',
    'platAccounts', 'showContacts', 'webFilter', 'statusFilter', 'sortMode', 'currentSpeed',
    'appendMode', 'selectorUrl', 'migrationReport', 'customRegions', 'defaultCountry',
    'theme', 'missionOpen', 'scrapeStart'
  ]);
  applyTheme(res.theme || 'dark');

  if (res.buyerTypeSel) buyerTypeSel = res.buyerTypeSel;
  if (res.buyerRegionSel) buyerRegionSel = res.buyerRegionSel;
  if (Array.isArray(res.customRegions)) customRegions = res.customRegions;
  defaultCountry = res.defaultCountry || '';
  populateCountrySelect();
  document.getElementById('default-country').value = defaultCountry;
  renderBuyerChips();

  if (res.platAccounts) platAccounts = res.platAccounts;
  renderPlatforms();
  savedSearches = res.savedSearches || ['Marketing Agency in NYC', 'Dental Clinic in Los Angeles', 'Real Estate Agent in Chicago'];

  showContacts = res.showContacts !== undefined ? res.showContacts : true;
  webFilter = res.webFilter || 'all';
  statusFilter = res.statusFilter || 'all';
  sortMode = res.sortMode || 'found';
  currentSpeed = res.currentSpeed || 'fast';
  appendMode = res.appendMode === true;

  leadMeta = await LSDB.get('leadMeta', {});

  applyContactsToggle();
  applyAppendToggle();
  applySpeedButtons();
  setMission(res.missionOpen !== false);
  paintSeg('seg-web', 'web', webFilter);
  paintSeg('seg-status', 'st', statusFilter);
  document.getElementById('feed-sort').value = sortMode;

  if (res.sources) sources = Object.assign(sources, res.sources);
  applySourceChips();

  if (res.yelpKey) document.getElementById('yelp-key-input').value = res.yelpKey;
  if (res.selectorUrl) document.getElementById('selector-url-input').value = res.selectorUrl;

  const stored = await LSDB.get('leads', []);
  if (stored && stored.length > 0) {
    leads = stored;
    runFinished = true;
    renderFeed();
    updateCounters();
  }
  updateExportBar();
  updateMissionSummary();
  refreshTrash();
  refreshStorageNote();

  // Surface the one-time IndexedDB migration so it is never silent
  if (res.migrationReport && res.migrationReport.ran) {
    const r = res.migrationReport;
    if (r.failed && r.failed.length) {
      logLine('Storage migration incomplete: ' + r.failed.join(', ') + '. Original data left in place.', 'err');
    } else if (r.moved && r.moved.length) {
      logLine('Storage migrated to IndexedDB: ' + r.moved.join(', '), 'ok');
    }
    LSDB.localSet('migrationReport', null);
  }

  if (res.scraping) {
    scraping = true;
    // Pick the timer up where the run actually started rather than from 0:00
    if (res.scrapeStart) elapsed = Math.max(0, Math.floor((Date.now() - res.scrapeStart) / 1000));
    const m = Math.floor(elapsed / 60);
    document.getElementById('duration-val').textContent = m + ':' + String(elapsed % 60).padStart(2, '0');
    setScrapingUI(true);
    startTimer();
    setStatus('SCRAPING IN PROGRESS…', true);
    logLine('Reattached to a run already in progress');
    updateExportBar();
  }
}

async function refreshStorageNote() {
  const el = document.getElementById('storage-note');
  if (!el) return;
  const est = await LSDB.estimate();
  const mb = n => (n / 1048576).toFixed(1) + ' MB';
  el.textContent = est.quota
    ? 'Leads and trash are stored in IndexedDB with the unlimitedStorage permission, so the old 10 MB chrome.storage wall no longer applies. Currently using ' + mb(est.usage) + ' of roughly ' + mb(est.quota) + ' available.'
    : 'Leads and trash are stored in IndexedDB with the unlimitedStorage permission. Usage figures are unavailable in this browser.';
}

function saveSelectorUrl() {
  const url = document.getElementById('selector-url-input').value.trim();
  if (url && !/^https:\/\//i.test(url)) {
    const b = document.getElementById('selector-url-save');
    b.textContent = 'HTTPS ONLY';
    setTimeout(() => { b.textContent = 'SAVE URL'; }, 1600);
    return;
  }
  LSDB.localSet('selectorUrl', url).then(() => {
    LSDB.localSet('selectorCache', null);
    const b = document.getElementById('selector-url-save');
    b.textContent = url ? 'SAVED ✓' : 'CLEARED';
    setTimeout(() => { b.textContent = 'SAVE URL'; }, 1400);
    logLine(url ? 'Selector config URL saved, cache cleared' : 'Selector config cleared, using bundled defaults');
  });
}

function saveYelpKey() {
  const key = document.getElementById('yelp-key-input').value.trim();
  chrome.storage.local.set({ yelpKey: key }, () => {
    const b = document.getElementById('yelp-key-save');
    b.textContent = key ? 'SAVED ✓' : 'CLEARED';
    setTimeout(() => { b.textContent = 'SAVE KEY'; }, 1400);
    logLine(key ? 'Yelp API key saved' : 'Yelp API key cleared');
  });
}

// ── CLEAR ──────────────────────────────────────────────────────────────────────
function clearAll() {
  if (scraping) stopScraping();
  const n = leads.length;
  leads = [];
  leadMeta = {};
  elapsed = 0;
  jobIndex = 0;
  jobTotal = 0;
  runFinished = false;

  document.getElementById('duration-val').textContent = '0:00';
  document.getElementById('skip-val').textContent = '0';
  document.getElementById('found-num').textContent = '0';
  
  document.getElementById('enrich-progress').textContent = '';
  updateRing();
  renderFeed();

  updateExportBar();
  setStatus('READY · ENTER KEYWORD & START', false);
  hideBlockBar();
  document.getElementById('resume-sec').classList.add('hidden');
  logLine('Cleared ' + n + ' leads (deleted leads in the trash are untouched)');
  chrome.runtime.sendMessage({ type: 'POPUP_CLEAR' }, () => {
    if (chrome.runtime.lastError) { /* worker asleep */ }
  });
  LSDB.set('leads', []);
  LSDB.set('leadMeta', {});
}

// ── OPEN MAPS ──────────────────────────────────────────────────────────────────
function openMapsNow() {
  const kw = document.getElementById('kw-input').value.trim() || 'marketing agency';
  const url = 'https://www.google.com/maps/search/' + encodeURIComponent(kw.split('\n')[0]) + '?hl=en';
  chrome.tabs.create({ url: url });
}

// ── SAVED SEARCHES ─────────────────────────────────────────────────────────────
function renderSavedList() {
  const el = document.getElementById('saved-list');
  if (!el) return;

  if (savedSearches.length === 0) {
    el.innerHTML = '<div class="mutetext" style="padding:0 0 8px">No saved searches yet.</div>';
    return;
  }

  el.innerHTML = '';
  savedSearches.forEach((s, i) => {
    const item = document.createElement('div');
    item.className = 'listitem';

    const dot = document.createElement('div');
    dot.className = 'litdot';

    const lines = s.split('\n').filter(x => x.trim());
    const name = document.createElement('div');
    name.className = 'litname';
    name.textContent = lines[0] + (lines.length > 1 ? '  (+' + (lines.length - 1) + ' more)' : '');
    name.title = s;

    const del = document.createElement('button');
    del.className = 'litx';
    del.textContent = '✕';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteSaved(i);
    });

    item.appendChild(dot);
    item.appendChild(name);
    item.appendChild(del);

    item.addEventListener('click', () => {
      document.getElementById('kw-input').value = s;
      switchTab('kw');
    });

    el.appendChild(item);
  });
}

function saveCurrentKeyword() {
  // The button says "Save queue", so save the whole queue, not just line one.
  const kw = document.getElementById('kw-input').value.trim();
  if (!kw) return;
  if (!savedSearches.includes(kw)) {
    savedSearches.push(kw);
    chrome.storage.local.set({ savedSearches });
    renderSavedList();
    const n = kw.split('\n').filter(x => x.trim()).length;
    toast('Saved ' + (n > 1 ? 'queue of ' + n + ' searches' : 'search'));
  } else {
    toast('Already saved');
  }
}

function deleteSaved(i) {
  savedSearches.splice(i, 1);
  chrome.storage.local.set({ savedSearches });
  renderSavedList();
}

// ── EXPORT ─────────────────────────────────────────────────────────────────────
// Every cell quoted, quotes doubled, line breaks flattened: a comma, quote or
// newline inside any value can never shift columns again. Values starting with
// = + - @ or a tab get a leading apostrophe so a scraped business name like
// "=cmd|..." is shown as text by Excel instead of executed as a formula.
function csvCell(v) {
  let s = (v === null || v === undefined) ? '' : String(v).replace(/\r?\n|\r/g, ' ').trim();
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

// Phones exported as ="..." so Excel keeps them as text instead of mangling
// the leading + / spaces into a number or formula error.
function csvPhoneCell(v) {
  const s = (v === null || v === undefined) ? '' : String(v).replace(/"/g, '').trim();
  return s ? '"=""' + s + '"""' : '""';
}

// Readable filename stamp: leads-sniper_2026-12-25_14-30 instead of epoch ms.
function exportStamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes());
}

// One table definition shared by CSV and Excel, ordered lead-first: the
// things a human acts on (name, phone, email, website) come before the
// run bookkeeping (keyword, source).
const EXPORT_NUM_COLS = new Set(['Rating', 'Reviews']);
const EXPORT_PHONE_COLS = new Set(['Phone', 'Phone E164', 'WhatsApp']);

function exportTable() {
  const data = getVisibleLeads();
  const headers = ['Name', 'Category', 'Rating', 'Reviews', 'Phone', 'Phone E164', 'Country'];
  if (showContacts) headers.push('Email', 'Email MX', 'Website', 'Website Source', 'WhatsApp', 'LinkedIn', 'Facebook', 'Instagram', 'YouTube', 'Telegram', 'TikTok');
  headers.push('Address', 'City', 'Keyword', 'Buyer Type', 'Source', 'Starred', 'Contacted', 'Status', 'Maps URL');
  const rows = data.map(l => {
    const m = metaOf(l);
    const r = [
      l.name, l.category,
      l.rating !== null && l.rating !== undefined ? l.rating : '',
      l.reviews !== null && l.reviews !== undefined ? l.reviews : '',
      l.phone, l.phoneE164, l.phoneCountry || ''
    ];
    if (showContacts) {
      r.push(
        l.emails || l.email, l.emailVerified || '', l.website,
        l.websiteDiscovered ? 'discovered' : (l.website ? 'listed' : ''),
        l.whatsapp, l.linkedin, l.facebook, l.instagram,
        l.youtube, l.telegram, l.tiktok
      );
    }
    r.push(
      l.address, cityOf(l.keyword), l.keyword, buyerTypeOf(l.keyword),
      SOURCE_LABELS[l.source] || l.source || 'Google Maps',
      m.star ? 'Yes' : '', m.contacted ? 'Yes' : '',
      l.status || (l.open === undefined ? '' : (l.open ? 'Open' : 'Closed')),
      l.mapsUrl
    );
    return r;
  });
  return { headers, rows };
}

function exportCSV() {
  const t = exportTable();
  if (!t.rows.length) return;
  const line = r => r.map((v, i) => EXPORT_PHONE_COLS.has(t.headers[i]) ? csvPhoneCell(v) : csvCell(v)).join(',');
  const csv = '﻿' + [t.headers.map(csvCell).join(','), ...t.rows.map(line)].join('\r\n');
  triggerDownload(csv, 'leads-sniper_' + exportStamp() + '.csv', 'text/csv;charset=utf-8');
  logLine('Exported ' + t.rows.length + ' leads to CSV', 'ok');
  toast('CSV downloaded · ' + t.rows.length + ' leads');
}

// ── EXCEL (.xlsx) EXPORT ──────────────────────────────────────────────────────
// A real spreadsheet with a styled, frozen, filterable header is what "open
// the export and it just looks right" means; CSV cannot carry any of that.
// Built entirely locally (stored-zip + SpreadsheetML), no libraries, CSP-safe.
// Inline strings are never parsed as formulas, so phones keep their + signs
// and a hostile "=cmd|..." business name is inert by construction.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// Minimal ZIP writer, STORED entries only (xlsx readers accept uncompressed).
function zipStore(files) {
  const enc = new TextEncoder();
  const u16 = v => [v & 255, (v >>> 8) & 255];
  const u32 = v => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  files.forEach(f => {
    const name = enc.encode(f.name);
    const data = enc.encode(f.text);
    const crc = crc32(data);
    const head = new Uint8Array([
      0x50, 0x4B, 0x03, 0x04, ...u16(20), ...u16(0x0800), ...u16(0),
      ...u16(dosTime), ...u16(dosDate), ...u32(crc),
      ...u32(data.length), ...u32(data.length), ...u16(name.length), ...u16(0)
    ]);
    parts.push(head, name, data);
    central.push({ name, len: data.length, crc, offset });
    offset += head.length + name.length + data.length;
  });
  const cdStart = offset;
  central.forEach(e => {
    const rec = new Uint8Array([
      0x50, 0x4B, 0x01, 0x02, ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0),
      ...u16(dosTime), ...u16(dosDate), ...u32(e.crc), ...u32(e.len), ...u32(e.len),
      ...u16(e.name.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(e.offset)
    ]);
    parts.push(rec, e.name);
    offset += rec.length + e.name.length;
  });
  const eocd = new Uint8Array([
    0x50, 0x4B, 0x05, 0x06, ...u16(0), ...u16(0), ...u16(central.length), ...u16(central.length),
    ...u32(offset - cdStart), ...u32(cdStart), ...u16(0)
  ]);
  parts.push(eocd);
  return new Blob(parts, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function xmlEsc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function colRef(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function exportXLSX() {
  const t = exportTable();
  if (!t.rows.length) return;

  const WIDTHS = {
    Name: 32, Category: 20, Phone: 17, 'Phone E164': 15, Country: 9,
    Email: 28, 'Email MX': 10, Website: 28, 'Website Source': 13, WhatsApp: 15,
    LinkedIn: 24, Facebook: 24, Instagram: 24, YouTube: 24, Telegram: 20, TikTok: 20,
    Address: 38, City: 18, Keyword: 26, 'Buyer Type': 14, Source: 13,
    Starred: 8, Contacted: 10, Status: 12, 'Maps URL': 34
  };
  const cols = t.headers.map((h, i) =>
    '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (WIDTHS[h] || 13) + '" customWidth="1"/>').join('');
  const headCells = t.headers.map(h =>
    '<c t="inlineStr" s="1"><is><t>' + xmlEsc(h) + '</t></is></c>').join('');
  const bodyRows = t.rows.map(r => '<row>' + r.map((v, i) => {
    if (EXPORT_NUM_COLS.has(t.headers[i]) && v !== '' && v !== null && v !== undefined && isFinite(v)) {
      return '<c><v>' + Number(v) + '</v></c>';
    }
    const s = String(v === null || v === undefined ? '' : v);
    if (!s) return '<c/>';
    return '<c t="inlineStr"><is><t' + (/^\s|\s$/.test(s) ? ' xml:space="preserve"' : '') + '>' +
      xmlEsc(s.slice(0, 32000)) + '</t></is></c>';
  }).join('') + '</row>').join('');

  const ref = 'A1:' + colRef(t.headers.length) + (t.rows.length + 1);
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="16"/>' +
    '<cols>' + cols + '</cols>' +
    '<sheetData><row>' + headCells + '</row>' + bodyRows + '</sheetData>' +
    '<autoFilter ref="' + ref + '"/>' +
    '</worksheet>';
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF0F172A"/><bgColor rgb="FF0F172A"/></patternFill></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets><sheet name="Leads" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const wbRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  const ctypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';

  const blob = zipStore([
    { name: '[Content_Types].xml', text: ctypes },
    { name: '_rels/.rels', text: rootRels },
    { name: 'xl/workbook.xml', text: workbook },
    { name: 'xl/_rels/workbook.xml.rels', text: wbRels },
    { name: 'xl/styles.xml', text: styles },
    { name: 'xl/worksheets/sheet1.xml', text: sheet }
  ]);
  triggerDownload(blob, 'leads-sniper_' + exportStamp() + '.xlsx');
  logLine('Exported ' + t.rows.length + ' leads to Excel', 'ok');
  toast('Excel downloaded · ' + t.rows.length + ' leads');
}

// ── QUICK COPY (visible leads) ────────────────────────────────────────────────
function copyList(field, btnId) {
  if (!showContacts && (field === 'email' || field === 'website' || field === 'whatsapp')) return;
  const vals = getVisibleLeads().map(l => (l[field] || '').toString().trim()).filter(Boolean);
  const uniq = [...new Set(vals)];
  if (!uniq.length) return;
  navigator.clipboard.writeText(uniq.join('\n')).then(() => {
    const b = document.getElementById(btnId);
    const old = b.textContent;
    b.textContent = 'COPIED ' + uniq.length;
    setTimeout(() => { b.textContent = old; }, 1400);
    toast('Copied ' + uniq.length + ' ' + field + (uniq.length > 1 ? 's' : '') + ' to clipboard');
  }).catch(() => {});
}

// JSON comes out with keys in a stable, human order (identity, contact,
// channels, run bookkeeping) instead of raw scrape-arrival order, and empty
// fields are left out so the file reads clean.
const JSON_FIELD_ORDER = [
  'name', 'category', 'rating', 'reviews',
  'phone', 'phoneE164', 'phoneCountry', 'whatsapp', 'whatsappInferred',
  'email', 'emails', 'emailVerified', 'website', 'websiteDiscovered',
  'linkedin', 'facebook', 'instagram', 'youtube', 'telegram', 'tiktok',
  'address', 'keyword', 'source', 'status', 'open', 'lat', 'lon', 'mapsUrl'
];

function orderedLead(l) {
  const out = {};
  JSON_FIELD_ORDER.forEach(k => {
    if (l[k] !== undefined && l[k] !== null && l[k] !== '') out[k] = l[k];
  });
  Object.keys(l).forEach(k => {
    if (!(k in out) && l[k] !== undefined && l[k] !== null && l[k] !== '') out[k] = l[k];
  });
  return out;
}

function exportJSON() {
  const data = getVisibleLeads().map(l => {
    const m = metaOf(l);
    const out = Object.assign(orderedLead(l), { starred: !!m.star, contacted: !!m.contacted });
    if (!showContacts) {
      delete out.website; delete out.email; delete out.emails;
      delete out.linkedin; delete out.facebook; delete out.instagram;
      delete out.whatsapp; delete out.youtube; delete out.telegram; delete out.tiktok;
    }
    return out;
  });
  if (!data.length) return;
  triggerDownload(JSON.stringify(data, null, 2), 'leads-sniper_' + exportStamp() + '.json', 'application/json');
  logLine('Exported ' + data.length + ' leads to JSON', 'ok');
  toast('JSON downloaded · ' + data.length + ' leads');
}

function triggerDownload(content, filename, mimeType) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Test hook: lets the regression harness exercise the pure helpers.
if (typeof globalThis !== 'undefined') {
  globalThis.__lsPopupTest = {
    buildBuyerLines, buyerTypeOf, cityOf, parseCustomCities,
    estimateSeconds, humanDuration, csvCell, csvPhoneCell, esc, shortenUrl,
    exportTable, exportStamp, orderedLead, crc32, zipStore, xmlEsc, colRef
  };
}
