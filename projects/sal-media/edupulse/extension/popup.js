// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — popup.js
// Split-workbench UI controller: Plan / Leads / Signals / Logs / Trash views,
// docked pitch panel, settings drawer, telemetry strip, exports.
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

// ── Shared state ─────────────────────────────────────────────────────────────
let leads = [];
let templates = [];
let currentPlan = null;
let selectedKey = null;
let currentTplId = 'trial';
let bgState = { running: false, paused: false, queueTotal: 0, queueIndex: 0, sessionCount: 0, leadCount: 0 };
let resumable = false;
let checkpointAt = null;
let dailyUsed = 0;
let settings = { sessionCap: 60, dailyCap: 200, pauseOnTabSwitch: false, dohEnabled: false, byokEnabled: false, remoteAdapterUrl: '' };
let filters = { type: '', board: '', format: '', stage: '', search: '' };
let logLinesInDom = 0;

const STAGES = [
  ['new', 'New'], ['shortlisted', 'Shortlisted'], ['contacted', 'Contacted'],
  ['trial', 'Trial Booked'], ['sold', 'Sold/Enrolled'], ['archived', 'Archived']
];

// ── Tiny helpers ─────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 2400);
}

function sendBg(msg) {
  return new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(msg, res => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(res);
      });
    } catch (e) { resolve(null); }
  });
}

function fmtWhen(ts) {
  const d = new Date(ts);
  return (d.toDateString() === new Date().toDateString() ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ') + fmtTime(ts);
}

function copyText(text, done) {
  return navigator.clipboard.writeText(text).then(() => toast(done), () => toast('Could not copy. Click inside EduPulse and try again.'));
}

const NO_ANSWER = 'EduPulse did not answer. Close and reopen this window, then try again.';

function fmtTime(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function regionInfo(id) {
  return EduPlanner.REGIONS.find(r => r.id === id) || null;
}

// ── Theme ────────────────────────────────────────────────────────────────────
const SUN_PATH = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>';
const MOON_PATH = '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>';

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  // When dark, the button offers the sun (switch to light) and vice versa.
  $('theme-icon').innerHTML = theme === 'dark' ? SUN_PATH : MOON_PATH;
}

// ── View switching ───────────────────────────────────────────────────────────
function switchView(name) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.railbtn[data-view]').forEach(b => b.classList.remove('active'));
  $('view-' + name).classList.add('active');
  $('nav-' + name).classList.add('active');
  if (name === 'leads') { renderFilterPills(); renderLeads(); renderTplPills(); }
  if (name === 'social') renderSocial();
  if (name === 'signals') renderSignals();
  if (name === 'logs') loadLogs();
  if (name === 'trash') { renderTrash(); renderDnc(); renderColmap(); }
}

// ── Social view ──────────────────────────────────────────────────────────────
let socialLinks = {};

function queryTabs(q) {
  return new Promise(resolve => {
    try { chrome.tabs.query(q, t => resolve(chrome.runtime.lastError ? [] : t || [])); } catch (e) { resolve([]); }
  });
}

async function renderSocial() {
  socialLinks = await EduDB.localGet('eduSocialLinks', {});
  const tabs = await queryTabs({});
  const [active] = await queryTabs({ active: true, currentWindow: true });
  const grid = $('soc-grid');
  grid.innerHTML = '';
  $('soc-allow').checked = !!settings.socialScan;

  EduSocial.PLATFORMS.forEach(p => {
    const mine = tabs.filter(t => { const x = EduSocial.platformOf(t.url); return x && x.id === p.id; });
    const login = mine.some(t => EduSocial.isLoginUrl(t.url));
    const el = (tag, cls, txt) => { const n = document.createElement(tag); n.className = cls; if (txt) n.textContent = txt; return n; };
    const card = el('div', 'soc-card');
    card.dataset.platform = p.id;

    const head = el('div', 'soc-head');
    head.append(el('span', 'soc-name', p.label),
      el('span', 'soc-status' + (login ? ' login' : mine.length ? ' open' : ''), login ? 'Log in needed' : mine.length ? 'Open in a tab' : ''));
    const open = el('button', 'abtn-txt', 'Open / log in');
    open.addEventListener('click', () => chrome.tabs.create({ url: p.home }));
    head.appendChild(open);
    card.appendChild(head);

    const links = el('div', 'soc-links');
    EduSocial.buildSearches(p, currentPlan, EduPlanner).forEach(s => {
      const b = el('button', 'soc-link', (s.kind === 'groups' ? 'Groups: ' : 'Search: ') + s.text);
      b.title = s.text;
      b.addEventListener('click', () => chrome.tabs.create({ url: s.url }));
      links.appendChild(b);
    });
    card.appendChild(links);

    const own = el('div', 'soc-own');
    const input = document.createElement('input');
    input.type = 'url';
    input.dir = 'ltr';
    input.placeholder = p.ownHint;
    input.setAttribute('aria-label', 'Link to my ' + p.label + ' page');
    input.value = socialLinks[p.id] || '';
    const save = async () => {
      const v = EduSocial.cleanOwnLink(p, input.value);
      if (v === null) { toast('That is not a link to a ' + p.label + ' page'); return ''; }
      socialLinks[p.id] = v;
      await EduDB.localSet({ eduSocialLinks: socialLinks });
      return v;
    };
    input.addEventListener('change', save);
    const go = el('button', 'abtn-txt', 'Open my page');
    go.addEventListener('click', async () => {
      const v = await save();
      if (v) chrome.tabs.create({ url: v });
      else if (!input.value.trim()) toast('Paste the link to your ' + p.label + ' page first');
    });
    own.append(input, go);
    card.appendChild(own);
    grid.appendChild(card);
  });

  // What can be done with the page the user is looking at right now.
  const here = active && EduSocial.platformOf(active.url);
  $('soc-now').hidden = !here;
  if (!here) return;
  const canScan = here.scan && settings.socialScan && !EduSocial.isLoginUrl(active.url) && !EduSocial.isMessagesUrl(active.url);
  $('soc-scan-btn').hidden = !canScan;
  $('soc-own-wrap').hidden = !canScan;
  $('soc-own').checked = EduSocial.isOwnUrl(active.url, socialLinks[here.id]);
  $('soc-now-txt').textContent = EduSocial.isLoginUrl(active.url) ? 'Log in to ' + here.label + ' in this tab first.'
    : canScan ? 'You are on ' + here.label + '. Scroll to load the posts or comments you want, then scan.'
    : 'You are on ' + here.label + '. Select a post, right-click, and choose “Save this post to EduPulse”.';
}

const SCAN_ERRORS = {
  'linkedin': 'LinkedIn does not allow scanning. Select the post and right-click to save it.',
  'social-not-allowed': 'Turn on “Scan this page” on the Social page first',
  'run-active': 'Stop the current run first',
  'not-a-webpage': 'This tab is not a web page',
  'private-messages': 'Private messages are never read',
  'login-needed': 'Log in on this site first',
  'login-walled': 'This page needs a login',
  'platform-warning': 'This site is showing a warning about your account. Stop scanning it for now.'
};

async function scanActive(own) {
  await syncPlan();
  const res = await sendBg({ type: 'EDU_SCAN_ACTIVE', plan: currentPlan, own: !!own });
  toast(res && res.ok ? 'Scanning the current tab…' : SCAN_ERRORS[res && res.error] || 'Cannot scan this tab');
}

// ── Plan view ────────────────────────────────────────────────────────────────
function renderPresets() {
  const row = $('preset-row');
  row.innerHTML = '';
  EduPlanner.PRESETS.forEach(p => {
    const b = document.createElement('button');
    b.className = 'preset';
    b.textContent = p.label;
    b.addEventListener('click', () => { $('prompt-box').value = p.prompt; compileNow(); });
    row.appendChild(b);
  });
}

const CHIP_GROUPS = [
  ['audience', 'Who you want to reach', 'AUDIENCES'],
  ['boards', 'Boards', 'BOARDS'], ['subjects', 'Subjects', 'SUBJECTS'], ['codes', 'Syllabus codes', null],
  ['formats', 'Formats', 'FORMATS'], ['regions', 'Regions', 'REGIONS'],
  ['touchpoints', 'Preferred contact types', 'TOUCHPOINTS'], ['exclusions', 'Exclusions', null]
];

function chipLabel(groupKey, dictName, id) {
  if (!dictName) return id;
  return EduPlanner.labelOf(EduPlanner[dictName], id);
}

function renderChips() {
  const wrap = $('chip-groups');
  wrap.innerHTML = '';
  if (!currentPlan) { $('chipsec').style.display = 'none'; return; }
  $('chipsec').style.display = '';
  CHIP_GROUPS.forEach(([key, label, dictName]) => {
    const g = document.createElement('div');
    g.className = 'chipgroup';
    const gl = document.createElement('div');
    gl.className = 'glabel';
    gl.textContent = label;
    g.appendChild(gl);
    const chips = document.createElement('div');
    chips.className = 'chips';
    (currentPlan[key] || []).forEach(id => {
      const c = document.createElement('span');
      c.className = 'chip' + (key === 'exclusions' ? ' excl' : '');
      c.setAttribute('dir', 'auto');
      const txt = document.createElement('span');
      txt.textContent = chipLabel(key, dictName, id);
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '×';
      x.title = 'Remove';
      x.addEventListener('click', () => {
        currentPlan[key] = currentPlan[key].filter(v => v !== id);
        currentPlan.planHash = EduPlanner.hashPlan(currentPlan);
        planEdited();
      });
      c.appendChild(txt);
      c.appendChild(x);
      chips.appendChild(c);
    });
    const add = document.createElement('input');
    add.className = 'chip-add';
    add.placeholder = '+ add…';
    add.setAttribute('dir', 'auto');
    add.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      const v = add.value.trim().toLowerCase();
      if (!v) return;
      const id = dictName ? EduPlanner.resolveId(EduPlanner[dictName], v) : v;
      if (!currentPlan[key].includes(id)) currentPlan[key].push(id);
      currentPlan.planHash = EduPlanner.hashPlan(currentPlan);
      planEdited();
    });
    chips.appendChild(add);
    g.appendChild(chips);
    wrap.appendChild(g);
  });
  // Target count row
  const tg = document.createElement('div');
  tg.className = 'chipgroup';
  tg.innerHTML = '<div class="glabel">Target count</div>';
  const inp = document.createElement('input');
  inp.className = 'chip-add';
  inp.type = 'number';
  inp.min = '1';
  inp.max = '2000';
  inp.value = currentPlan.targetCount;
  inp.addEventListener('change', () => {
    const n = parseInt(inp.value, 10);
    if (n >= 1) currentPlan.targetCount = Math.min(2000, n);
    inp.value = currentPlan.targetCount;
    saveDraft();
  });
  tg.appendChild(inp);
  wrap.appendChild(tg);
}

function planEdited() {
  renderChips();
  updatePlanBadge();
  saveDraft();
}

// The plan must always match what is typed. If the prompt changed since the
// last compile, compile it again; otherwise keep the user's chip edits.
async function syncPlan() {
  const prompt = $('prompt-box').value.trim();
  if (prompt && (!currentPlan || currentPlan.raw !== prompt)) await compileNow();
}

function updatePlanBadge() {
  const b = $('plan-badge');
  if (currentPlan) {
    b.textContent = EduPlanner.planSummary(currentPlan);
    b.classList.remove('empty');
    b.title = 'Active Run Plan · hash ' + currentPlan.planHash;
  } else {
    b.textContent = 'No plan yet';
    b.classList.add('empty');
  }
}

async function compileNow() {
  const prompt = $('prompt-box').value.trim();
  if (!prompt) { toast('Describe what you are looking for first'); return; }
  currentPlan = EduPlanner.compilePlan(prompt);
  if (settings.byokEnabled) {
    const key = await EduDB.localGet('eduByokKey', '');
    if (key) {
      $('byok-note').textContent = 'Expanding with your API key…';
      const extra = await EduPlanner.expandWithByok(prompt, key);
      if (extra) {
        currentPlan = EduPlanner.mergePlans(currentPlan, extra);
        $('byok-note').textContent = 'Plan expanded via BYOK · everything else stays local';
      } else {
        $('byok-note').textContent = 'BYOK expansion unavailable — using the local plan';
      }
    } else {
      $('byok-note').textContent = 'BYOK is on but no key is saved (Settings)';
    }
  } else {
    $('byok-note').textContent = 'Local rule-based compiler · no API key needed';
  }
  planEdited();
  toast('Run Plan compiled — review the chips');
}

const START_ERRORS = {
  'empty-queue': 'No scannable pages in the selected sources',
  'already-running': 'A run is already in progress',
  'daily-cap': 'You reached your daily limit. It resets at midnight, or raise it in Settings.',
  'no-plan': 'Describe what you are looking for first',
  'no-checkpoint': 'There is no unfinished run to resume'
};

async function startRun() {
  await syncPlan();
  if (!currentPlan) { switchView('plan'); toast('Describe what you are looking for first'); return; }
  const sources = {
    discover: $('src-discover').checked,
    activeTab: $('src-active').checked,
    includeTabs: $('src-tabs').checked,
    urls: $('src-urls').checked
      ? $('url-queue').value.split('\n').map(s => s.trim()).filter(Boolean)
      : []
  };
  if (!sources.discover && !sources.activeTab && !sources.includeTabs && !sources.urls.length) {
    toast('Pick at least one source'); return;
  }
  const res = await sendBg({ type: 'EDU_START', plan: currentPlan, sources });
  if (res && res.ok) {
    toast('Run started · ' + res.queueSize + ' item(s) queued');
    switchView('logs');
  } else {
    toast(!res ? NO_ANSWER : START_ERRORS[res.error] || 'Could not start the run');
  }
}

// ── Top-bar lifecycle controls ───────────────────────────────────────────────
function updateRunButtons() {
  const { running, paused } = bgState;
  $('run-btn').disabled = running;
  $('pause-btn').disabled = !running || paused;
  $('stop-btn').disabled = !running;
  $('resume-btn').disabled = !((running && paused) || (!running && resumable));
}

function updateStateUI() {
  updateRunButtons();
  $('count-session').textContent = bgState.sessionCount || 0;
  $('count-cap').textContent = bgState.sessionCap || settings.sessionCap;
  $('count-daily').textContent = dailyUsed;
  // Telemetry strip
  const dot = $('tel-dot');
  dot.className = 'dot' + (bgState.running ? (bgState.paused ? ' warn' : ' on') : '');
  $('tel-queue').textContent = bgState.running
    ? (bgState.paused ? 'Paused at ' : 'Scanning ') + (bgState.queueIndex + 1) + '/' + bgState.queueTotal
    : 'Queue idle';
  $('tel-cpdot').className = 'dot' + (checkpointAt ? ' on' : '');
  $('tel-cp').textContent = checkpointAt ? 'Checkpoint ' + fmtWhen(checkpointAt) : 'No checkpoint';
  $('cp-pill').classList.toggle('on', !!resumable);
  // Logs header
  $('log-queue').textContent = bgState.running
    ? (bgState.paused ? 'paused' : 'item ' + (bgState.queueIndex + 1) + ' of ' + bgState.queueTotal)
    : 'idle';
  $('log-cp').textContent = checkpointAt ? fmtWhen(checkpointAt) : 'none';
  const bo = Object.entries(bgState.backoffs || {});
  $('log-backoff').textContent = bo.length
    ? bo.map(([d, until]) => d + ' ' + Math.max(0, Math.ceil((until - Date.now()) / 1000)) + 's').join(', ')
    : 'none';
}

// ── Leads view ───────────────────────────────────────────────────────────────
function distinct(field) {
  return [...new Set(leads.map(l => l[field]).filter(Boolean))];
}

function renderFilterPills() {
  const mk = (containerId, field, dictName) => {
    const el = $(containerId);
    el.innerHTML = '';
    const values = distinct(field);
    if (filters[field] && !values.includes(filters[field])) filters[field] = '';   // its last lead is gone
    const all = document.createElement('button');
    all.className = 'fpill' + (filters[field === 'board' ? 'board' : 'format'] === '' ? ' on' : '');
    all.textContent = field === 'board' ? 'All boards' : 'All formats';
    all.addEventListener('click', () => { filters[field] = ''; renderFilterPills(); filtersChanged(); });
    el.appendChild(all);
    values.forEach(v => {
      const b = document.createElement('button');
      b.className = 'fpill' + (filters[field] === v ? ' on' : '');
      b.textContent = EduPlanner.labelOf(EduPlanner[dictName], v);
      b.addEventListener('click', () => {
        filters[field] = filters[field] === v ? '' : v;
        renderFilterPills();
        filtersChanged();
      });
      el.appendChild(b);
    });
  };
  mk('fil-board', 'board', 'BOARDS');
  mk('fil-format', 'format', 'FORMATS');
}

function visibleLeads() {
  const q = filters.search.toLowerCase();
  return leads.filter(l => {
    if (filters.type && (l.leadType === 'request' ? 'request' : 'page') !== filters.type) return false;
    if (filters.board && l.board !== filters.board) return false;
    if (filters.format && l.format !== filters.format) return false;
    if (filters.stage && (l.stage || 'new') !== filters.stage) return false;
    if (q) {
      const hay = [l.name, l.board, l.subject, l.region, l.email, l.phone, l.whatsapp, l.social, l.domain, l.snippet]
        .join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => (b.score || 0) - (a.score || 0) || (b.foundAt || 0) - (a.foundAt || 0));
}

function contactSummary(l) {
  const bits = [];
  if (l.email) bits.push('✉ ' + l.email);
  if (l.whatsapp) bits.push('◎ ' + l.whatsapp);
  if (l.phone && l.phone !== l.whatsapp) bits.push('☏ ' + l.phone);
  if (l.social) bits.push(l.social);
  if (!bits.length && l.leadType === 'request') bits.push('Reply on the post · ' + l.domain);
  if (!bits.length) bits.push('🌐 ' + (l.domain || 'website only'));
  return bits;
}

const PAGE_SIZE = 150;
let shown = PAGE_SIZE;

function filtersChanged() {
  shown = PAGE_SIZE;
  renderLeads();
  $('leadlist').scrollTop = 0;
}

function renderLeads() {
  const list = $('leadlist');
  const scroll = list.scrollTop;
  list.innerHTML = '';
  const vis = visibleLeads();
  if (!vis.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.innerHTML = leads.length
      ? 'No leads match the current filters.'
      : '<b>No leads yet.</b><br>Compile a Run Plan and start a run — results land here with fit scores, stages and follow-ups.';
    list.appendChild(e);
    return;
  }
  vis.slice(0, shown).forEach(l => {
    const card = document.createElement('div');
    card.className = 'leadcard' + (l.key === selectedKey ? ' sel' : '');
    card.setAttribute('dir', 'auto');

    const top = document.createElement('div');
    top.className = 'lc-top';
    const nm = document.createElement('span');
    nm.className = 'lc-name';
    nm.textContent = l.name || l.domain;
    const sc = document.createElement('span');
    const s = l.score || 0;
    sc.className = 'lc-score' + (s >= 60 ? '' : s >= 30 ? ' mid' : ' low');
    sc.textContent = s;
    sc.title = 'Fit score — see Signals view for the breakdown';
    top.appendChild(nm);
    top.appendChild(sc);
    card.appendChild(top);

    const badges = document.createElement('div');
    badges.className = 'lc-badges';
    const addB = (cls, text, title) => {
      if (!text) return;
      const b = document.createElement('span');
      b.className = 'b ' + cls;
      b.textContent = text;
      if (title) b.title = title;
      badges.appendChild(b);
    };
    if (l.leadType === 'request') {
      addB('req', l.inquiry ? 'Asked on your page' : l.who === 'parent' ? 'Parent request' : l.who === 'school' ? 'School request' : 'Request · author unclear',
        l.who === 'unclear' ? 'The post does not say who wrote it. Check it is an adult before replying.' : '');
      if (typeof l.ageDays === 'number') addB('tz', l.ageDays === 0 ? 'today' : l.ageDays + 'd ago');
    }
    addB('board', l.board && EduPlanner.labelOf(EduPlanner.BOARDS, l.board));
    addB('fmt', l.format && EduPlanner.labelOf(EduPlanner.FORMATS, l.format));
    const reg = regionInfo(l.region);
    addB('tz', reg ? reg.label + ' · ' + reg.tz + (reg.currency !== '—' ? ' · ' + reg.currency : '') : l.region);
    addB('src', l.sourceTag, 'Where this contact came from — never inferred');
    if (l.signals && l.signals.urgency && l.signals.urgency.includes('exam-window')) addB('urgent', 'exam window');
    card.appendChild(badges);

    if (l.leadType === 'request' && l.snippet) {
      const sn = document.createElement('div');
      sn.className = 'lc-snippet';
      sn.textContent = l.snippet;
      card.appendChild(sn);
    }

    const contact = document.createElement('div');
    contact.className = 'lc-contact';
    contactSummary(l).slice(0, 3).forEach(c => {
      const sp = document.createElement('span');
      sp.setAttribute('dir', 'ltr');
      sp.textContent = c;
      contact.appendChild(sp);
    });
    card.appendChild(contact);

    const row2 = document.createElement('div');
    row2.className = 'lc-row2';
    const stage = document.createElement('select');
    stage.className = 'stagesel';
    STAGES.forEach(([v, lab]) => {
      const o = document.createElement('option');
      o.value = v; o.textContent = lab;
      if ((l.stage || 'new') === v) o.selected = true;
      stage.appendChild(o);
    });
    stage.addEventListener('click', e => e.stopPropagation());
    stage.addEventListener('change', () => {
      patchLead(l, { stage: stage.value });
    });
    const fup = document.createElement('input');
    fup.type = 'date';
    fup.className = 'fup';
    fup.value = l.followUpAt || '';
    fup.title = 'Follow-up date';
    fup.addEventListener('click', e => e.stopPropagation());
    fup.addEventListener('change', () => {
      patchLead(l, { followUpAt: fup.value });
    });
    const acts = document.createElement('div');
    acts.className = 'lc-acts';

    const openBtn = document.createElement('button');
    openBtn.className = 'abtn';
    openBtn.title = l.leadType === 'request' ? 'Open the post' : 'Open the page';
    openBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3"/></svg>';
    openBtn.addEventListener('click', e => {
      e.stopPropagation();
      if (/^https?:\/\//i.test(l.url || '')) chrome.tabs.create({ url: l.url });
    });
    acts.appendChild(openBtn);

    const copyBtn = document.createElement('button');
    copyBtn.className = 'abtn';
    copyBtn.title = 'Copy best contact';
    copyBtn.innerHTML = '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.addEventListener('click', e => {
      e.stopPropagation();
      const v = l.email || l.whatsapp || l.phone || l.social || l.url;
      copyText(v, 'Copied ' + v);
    });
    acts.appendChild(copyBtn);

    const waNum = (l.whatsapp || l.phone || '').replace(/\D/g, '');
    if (waNum) {
      const waBtn = document.createElement('button');
      waBtn.className = 'abtn';
      waBtn.title = 'Open WhatsApp chat';
      waBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.4 8.4 0 0 1-9.3 8.4 8.6 8.6 0 0 1-3.7-.9L3 20l1-4.8a8.4 8.4 0 1 1 17-3.7z"/></svg>';
      waBtn.addEventListener('click', e => {
        e.stopPropagation();
        chrome.tabs.create({ url: 'https://wa.me/' + waNum });
      });
      acts.appendChild(waBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.className = 'abtn del';
    delBtn.title = 'Move to Trash';
    delBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
    delBtn.addEventListener('click', async e => {
      e.stopPropagation();
      const res = await sendBg({ type: 'EDU_LEAD_TRASH', key: l.key });
      if (!res || !res.ok) { toast(NO_ANSWER); return; }
      leads = leads.filter(x => x.key !== l.key);
      if (selectedKey === l.key) { selectedKey = null; fillPitch(); }
      renderFilterPills();
      renderLeads();
      toast('Moved to Trash (restore any time)');
    });
    acts.appendChild(delBtn);

    row2.appendChild(stage);
    row2.appendChild(fup);
    row2.appendChild(acts);
    card.appendChild(row2);

    card.addEventListener('click', () => {
      selectedKey = l.key;
      renderLeads();
      fillPitch();
    });
    list.appendChild(card);
  });
  if (vis.length > shown) {
    const more = document.createElement('button');
    more.className = 'btn ghost';
    more.id = 'show-more';
    more.textContent = 'Show more (' + (vis.length - shown) + ' left)';
    more.addEventListener('click', () => { shown += PAGE_SIZE; renderLeads(); });
    list.appendChild(more);
  }
  list.scrollTop = scroll;
}

async function patchLead(l, patch) {
  const before = {};
  Object.keys(patch).forEach(k => { before[k] = l[k]; l[k] = patch[k]; });
  const res = await sendBg({ type: 'EDU_LEAD_UPDATE', key: l.key, patch });
  if (res && res.ok) return;
  Object.assign(l, before);
  renderLeads();
  toast(res ? 'That lead is no longer in the list' : NO_ANSWER);
}

// New leads arrive while the user is working. Wait until they are not using a
// menu or date picker, so nothing closes or jumps under the cursor.
let refreshTimer = null;
function refreshLeadsSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const a = document.activeElement;
    if (a && $('leadlist').contains(a) && /^(?:SELECT|INPUT)$/.test(a.tagName)) { refreshLeadsSoon(); return; }
    leads = await EduDB.getAll('leads').catch(() => leads);
    if ($('view-leads').classList.contains('active')) { renderFilterPills(); renderLeads(); }
    if ($('view-signals').classList.contains('active')) renderSignals();
  }, 400);
}

// ── Pitch panel ──────────────────────────────────────────────────────────────
function renderTplPills() {
  const wrap = $('tpl-pills');
  wrap.innerHTML = '';
  templates.forEach(t => {
    const b = document.createElement('button');
    b.className = 'tplpill' + (t.id === currentTplId ? ' on' : '');
    b.textContent = t.label;
    b.addEventListener('click', () => {
      currentTplId = t.id;
      renderTplPills();
      fillPitch();
    });
    wrap.appendChild(b);
  });
}

// Completes the sentence "I saw …".
function hookFor(l) {
  const s = (l && l.signals) || {};
  const topic = l && ((l.subject && EduPlanner.labelOf(EduPlanner.SUBJECTS, l.subject)) || (l.board && EduPlanner.labelOf(EduPlanner.BOARDS, l.board)));
  if (!l) return 'your post';
  if (l.inquiry) return 'your question on our page';
  if (l.leadType === 'request') return 'your post looking for help with ' + (topic || 'tutoring');
  if ((s.gaps || []).includes('past-papers')) return 'that you were looking for past papers';
  if ((s.gaps || []).includes('notes')) return 'that you were looking for good notes';
  if ((s.gaps || []).includes('video-course')) return 'that you were after a recorded course';
  if (s.demand) return 'that you are looking for a tutor';
  if ((s.codes || []).length) return 'that you mentioned syllabus ' + s.codes[0];
  if ((s.urgency || []).includes('exam-window')) return 'that exams are coming up';
  return 'your page about ' + (topic || 'this subject');
}

// What the current draft was made from, so it can be saved as a template again.
let filled = { text: '', spans: [] };

function fillPitch() {
  const tpl = templates.find(t => t.id === currentTplId);
  if (!tpl) return;
  const l = leads.find(x => x.key === selectedKey);
  const reg = l && regionInfo(l.region);
  const vals = {
    name: (l && l.leadType !== 'request' && l.name) || 'there',
    board: l && l.board ? EduPlanner.labelOf(EduPlanner.BOARDS, l.board) : (currentPlan && currentPlan.boards[0] ? EduPlanner.labelOf(EduPlanner.BOARDS, currentPlan.boards[0]) : 'your board'),
    subject: l && l.subject ? EduPlanner.labelOf(EduPlanner.SUBJECTS, l.subject) : (currentPlan && currentPlan.subjects[0] ? EduPlanner.labelOf(EduPlanner.SUBJECTS, currentPlan.subjects[0]) : 'your subject'),
    format: l && l.format ? EduPlanner.labelOf(EduPlanner.FORMATS, l.format) : (currentPlan && currentPlan.formats[0] ? EduPlanner.labelOf(EduPlanner.FORMATS, currentPlan.formats[0]) : 'online'),
    region: reg ? reg.label : (l && l.region) || 'your region',
    hook: hookFor(l)
  };
  const spans = [];
  let text = '', last = 0;
  for (const m of tpl.body.matchAll(/\{\{(\w+)\}\}/g)) {
    text += tpl.body.slice(last, m.index);
    const v = vals[m[1]] === undefined ? m[0] : String(vals[m[1]]);
    if (vals[m[1]] !== undefined) spans.push({ token: m[0], at: text.length, value: v });
    text += v;
    last = m.index + m[0].length;
  }
  filled = { text: text + tpl.body.slice(last), spans };
  $('pitch-draft').value = filled.text;
}

// Turn an edited draft back into a template: each filled-in value becomes its
// {{token}} again. The words around it decide which copy of the value it was.
function draftToTemplate(draft) {
  let out = '', from = 0;
  filled.spans.forEach(({ token, at, value }) => {
    let best = -1, bestScore = 0;
    for (let i = draft.indexOf(value, from); i >= 0; i = draft.indexOf(value, i + 1)) {
      let score = 0;
      for (let k = 1; k <= 20 && at - k >= 0 && draft[i - k] === filled.text[at - k]; k++) score++;
      for (let k = 0; k < 20 && draft[i + value.length + k] !== undefined && draft[i + value.length + k] === filled.text[at + value.length + k]; k++) score++;
      if (score > bestScore) { best = i; bestScore = score; }
    }
    if (best < 0 || bestScore < 3) return;
    out += draft.slice(from, best) + token;
    from = best + value.length;
  });
  return out + draft.slice(from);
}

async function copyPitch() {
  const text = $('pitch-draft').value.trim();
  if (!text) { toast('Nothing to copy yet'); return; }
  await copyText(text, 'Pitch copied to clipboard');
}

async function savePitchTemplate() {
  const tpl = templates.find(t => t.id === currentTplId);
  if (!tpl) return;
  const body = draftToTemplate($('pitch-draft').value);
  if (!body.trim()) { toast('The template cannot be empty'); return; }
  try {
    await EduDB.put('templates', Object.assign({}, tpl, { body, updatedAt: Date.now() }));
  } catch (e) { toast('Could not save the template'); return; }
  tpl.body = body;
  fillPitch();
  toast('Template "' + tpl.label + '" saved');
}

// ── Signals view ─────────────────────────────────────────────────────────────
async function renderSignals() {
  const wrap = $('sig-content');
  const hash = (currentPlan && currentPlan.planHash) || bgState.planHash;
  // Read first, then draw in one go, so two quick refreshes cannot double up.
  const snaps = !hash ? [] : (await EduDB.getAllByIndex('snapshots', 'planHash', hash).catch(() => []))
    .sort((a, b) => b.at - a.at);
  wrap.innerHTML = '';
  {
    if (snaps.length) {
      const s = snaps[0];
      const box = document.createElement('div');
      box.className = 'diffbox';
      box.innerHTML = 'Latest run snapshot (' + fmtWhen(s.at) + '): <b>' + Number(s.count) + '</b> lead(s)' +
        (s.diff && s.diff.vsRunId
          ? ' · vs previous run: <b>+' + Number(s.diff.added) + '</b> new, <b>−' + Number(s.diff.removed) + '</b> not seen this time'
          : ' · first snapshot for this plan — diffs appear from the next run');
      wrap.appendChild(box);
    }
  }

  const vis = visibleLeads();
  if (!vis.length) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.innerHTML = '<b>No signals yet.</b><br>Each lead\'s transparent fit breakdown (board, subject, codes, format, touchpoints, urgency, gaps) appears here after a run.';
    wrap.appendChild(e);
    return;
  }

  vis.slice(0, 60).forEach(l => {
    const card = document.createElement('div');
    card.className = 'sigcard';
    card.setAttribute('dir', 'auto');

    const nameRow = document.createElement('div');
    nameRow.className = 'sig-name';
    const nm = document.createElement('span');
    nm.textContent = l.name || l.domain;
    nm.style.flex = '1';
    const sc = document.createElement('span');
    sc.className = 'lc-score' + ((l.score || 0) >= 60 ? '' : (l.score || 0) >= 30 ? ' mid' : ' low');
    sc.textContent = l.score || 0;
    nameRow.appendChild(nm);
    nameRow.appendChild(sc);
    card.appendChild(nameRow);

    const bars = document.createElement('div');
    bars.className = 'sigbars';
    (l.scoreBreakdown || []).forEach(part => {
      const row = document.createElement('div');
      row.className = 'sigbar';
      const pct = part.max ? Math.round((part.pts / part.max) * 100) : 0;
      row.innerHTML = '<span class="lbl">' + esc(part.label) + '</span>' +
        '<span class="track"><span class="fill" style="width:' + pct + '%"></span></span>' +
        '<span class="val">' + Number(part.pts) + '/' + Number(part.max) + '</span>';
      bars.appendChild(row);
    });
    card.appendChild(bars);

    const vrow = document.createElement('div');
    vrow.className = 'verifyrow';
    if (l.social) {
      const sp = document.createElement('span');
      sp.setAttribute('dir', 'ltr');
      sp.textContent = (l.socialPlatform ? l.socialPlatform + ' ' : '') + l.social;
      vrow.appendChild(sp);
    }
    if (l.domain) {
      const vb = document.createElement('button');
      vb.className = 'minibtn';
      if (l.verify && l.verify.mx) {
        vb.textContent = l.verify.mx.length ? 'MX ✓ (' + l.verify.mx.length + ')' : 'MX ✗';
        vb.disabled = true;
      } else {
        vb.textContent = 'Verify domain (DoH)';
        vb.title = settings.dohEnabled
          ? 'MX/TXT lookup via cloudflare-dns.com'
          : 'Enable DNS-over-HTTPS in Settings first';
        vb.disabled = !settings.dohEnabled;
        vb.addEventListener('click', async () => {
          vb.textContent = 'Checking…';
          const out = await sendBg({ type: 'EDU_DOH_VERIFY', domain: l.domain, leadKey: l.key });
          if (out && !out.error) {
            l.verify = out;
            vb.textContent = out.mx.length ? 'MX ✓ (' + out.mx.length + ')' + (out.spf ? ' · SPF ✓' : '') : 'MX ✗';
            vb.disabled = true;
          } else {
            vb.textContent = 'Verify failed';
            toast((out && out.error) || 'Verification failed');
          }
        });
      }
      vrow.appendChild(vb);
      const dm = document.createElement('span');
      dm.setAttribute('dir', 'ltr');
      dm.textContent = l.domain;
      vrow.appendChild(dm);
    }
    card.appendChild(vrow);
    wrap.appendChild(card);
  });
}

// ── Logs view ────────────────────────────────────────────────────────────────
function appendLogLine(line) {
  const box = $('logbox');
  const el = document.createElement('div');
  el.className = 'logline ' + (line.kind || 'info');
  el.innerHTML = '<span class="lt">' + fmtTime(line.ts || Date.now()) + '</span><span class="lm"></span>';
  el.querySelector('.lm').textContent = line.msg;
  box.appendChild(el);
  logLinesInDom++;
  if (logLinesInDom > 300) { box.removeChild(box.firstChild); logLinesInDom--; }
  box.scrollTop = box.scrollHeight;
}

async function loadLogs() {
  const box = $('logbox');
  const rows = (await EduDB.getAll('logs').catch(() => [])).sort((a, b) => a.ts - b.ts).slice(-300);
  box.innerHTML = '';
  logLinesInDom = 0;
  rows.forEach(appendLogLine);
}

// ── Trash / DNC / Export view ────────────────────────────────────────────────
async function renderTrash() {
  const wrap = $('trash-list');
  const items = (await EduDB.getAll('trash').catch(() => [])).sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  wrap.innerHTML = '';
  if (!items.length) {
    wrap.innerHTML = '<div class="empty">Trash is empty. Deleted leads wait here until you purge them.</div>';
    return;
  }
  items.forEach(it => {
    const row = document.createElement('div');
    row.className = 'trashitem';
    row.setAttribute('dir', 'auto');
    const nm = document.createElement('span');
    nm.className = 'tname';
    nm.textContent = (it.name || it.domain || it.key) + (it.email ? ' · ' + it.email : '');
    const when = document.createElement('span');
    when.style.cssText = 'color:var(--text-3);font-size:10px';
    when.textContent = new Date(it.deletedAt || 0).toLocaleDateString();
    const rest = document.createElement('button');
    rest.className = 'minibtn';
    rest.textContent = 'Restore';
    rest.addEventListener('click', async () => {
      const res = await sendBg({ type: 'EDU_TRASH_RESTORE', key: it.key });
      if (!res || !res.ok) { toast(res && res.error === 'dnc' ? 'This contact is on your Do-Not-Contact list' : NO_ANSWER); return; }
      leads = await EduDB.getAll('leads');
      renderTrash();
      toast('Restored');
    });
    const purge = document.createElement('button');
    purge.className = 'minibtn';
    purge.textContent = 'Purge';
    purge.addEventListener('click', async () => {
      await sendBg({ type: 'EDU_TRASH_PURGE', key: it.key });
      renderTrash();
    });
    row.appendChild(nm);
    row.appendChild(when);
    row.appendChild(rest);
    row.appendChild(purge);
    wrap.appendChild(row);
  });
}

async function renderDnc() {
  const wrap = $('dnc-list');
  const items = (await EduDB.getAll('dnc_list').catch(() => [])).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  wrap.innerHTML = '';
  if (!items.length) {
    wrap.innerHTML = '<div class="empty">No suppressed contacts. Anyone who opts out belongs here immediately.</div>';
    return;
  }
  items.forEach(it => {
    const row = document.createElement('div');
    row.className = 'dncitem';
    const v = document.createElement('span');
    v.className = 'dval';
    v.setAttribute('dir', 'ltr');
    v.textContent = it.value;
    const r = document.createElement('span');
    r.className = 'dreason';
    r.setAttribute('dir', 'auto');
    r.textContent = it.reason || '';
    const del = document.createElement('button');
    del.className = 'minibtn';
    del.textContent = 'Remove';
    del.addEventListener('click', async () => {
      await sendBg({ type: 'EDU_DNC_REMOVE', key: it.key });
      renderDnc();
    });
    row.appendChild(v);
    row.appendChild(r);
    row.appendChild(del);
    wrap.appendChild(row);
  });
}

// ── Export ───────────────────────────────────────────────────────────────────
const EXPORT_COLUMNS = [
  { id: 'who', label: 'Lead type', get: l => l.leadType === 'request' ? (l.who === 'unclear' ? 'request (author unclear)' : l.who + ' request') : 'page' },
  { id: 'ageDays', label: 'Post age (days)', get: l => l.ageDays },
  { id: 'name', label: 'Name', get: l => l.name },
  { id: 'score', label: 'Score', get: l => l.score },
  { id: 'board', label: 'Board', get: l => l.board && EduPlanner.labelOf(EduPlanner.BOARDS, l.board) },
  { id: 'subject', label: 'Subject', get: l => l.subject && EduPlanner.labelOf(EduPlanner.SUBJECTS, l.subject) },
  { id: 'format', label: 'Format', get: l => l.format && EduPlanner.labelOf(EduPlanner.FORMATS, l.format) },
  { id: 'email', label: 'Email', get: l => l.email, phone: false },
  { id: 'whatsapp', label: 'WhatsApp', get: l => l.whatsapp, phone: true },
  { id: 'phone', label: 'Phone', get: l => l.phone, phone: true },
  { id: 'social', label: 'Social', get: l => l.social ? (l.socialPlatform ? l.socialPlatform + ':' : '') + l.social : '' },
  { id: 'region', label: 'Region', get: l => { const r = regionInfo(l.region); return r ? r.label : l.region; } },
  { id: 'tz', label: 'Timezone', get: l => { const r = regionInfo(l.region); return r ? r.tz : ''; } },
  { id: 'currency', label: 'Currency', get: l => { const r = regionInfo(l.region); return r ? r.currency : ''; } },
  { id: 'stage', label: 'Stage', get: l => l.stage },
  { id: 'followUpAt', label: 'Follow-up', get: l => l.followUpAt },
  { id: 'sourceTag', label: 'Contact source', get: l => l.sourceTag },
  { id: 'domain', label: 'Domain', get: l => l.domain },
  { id: 'url', label: 'Page URL', get: l => l.url },
  { id: 'snippet', label: 'Snippet', get: l => l.snippet },
  { id: 'lang', label: 'Language', get: l => l.lang }
];

let exportCols = EXPORT_COLUMNS.map(c => c.id);

// Remembers which columns existed when the choice was made, so a column added
// by a later version is switched on instead of silently missing.
async function loadCols() {
  const saved = await EduDB.localGet('eduCols', null);
  if (!saved) return;
  const on = Array.isArray(saved) ? saved : saved.on || [];
  const known = Array.isArray(saved) ? EXPORT_COLUMNS.map(c => c.id).filter(id => id !== 'who' && id !== 'ageDays') : saved.known || [];
  exportCols = EXPORT_COLUMNS.map(c => c.id).filter(id => on.includes(id) || !known.includes(id));
}

async function renderColmap() {
  await loadCols();
  const wrap = $('colmap');
  wrap.innerHTML = '';
  EXPORT_COLUMNS.forEach(c => {
    const lab = document.createElement('label');
    lab.className = 'colopt';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = exportCols.includes(c.id);
    cb.addEventListener('change', () => {
      exportCols = cb.checked ? [...new Set(exportCols.concat(c.id))] : exportCols.filter(x => x !== c.id);
      EduDB.localSet({ eduCols: { on: exportCols, known: EXPORT_COLUMNS.map(x => x.id) } });
    });
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(c.label));
    wrap.appendChild(lab);
  });
}

// Every cell quoted, quotes doubled, line breaks flattened; values starting
// with = + - @ or tab get a leading apostrophe so a scraped name can never
// execute as a formula. Phones use ="…" so Excel keeps the leading +.
function csvCell(v) {
  let s = (v === null || v === undefined) ? '' : String(v).replace(/\r?\n|\r/g, ' ').trim();
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function csvPhoneCell(v) {
  const s = (v === null || v === undefined) ? '' : String(v).replace(/"/g, '').trim();
  return s ? '"=""' + s + '"""' : '""';
}

function exportStamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes());
}

function triggerDownload(content, filename, mime) {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportRows() {
  const vis = visibleLeads();
  const cols = EXPORT_COLUMNS.filter(c => exportCols.includes(c.id));
  if (!vis.length) { toast(leads.length ? 'No leads match your filters, so there is nothing to export' : 'No leads to export'); return null; }
  if (!cols.length) { toast('Tick at least one column to export'); return null; }
  return { vis, cols, note: vis.length + (vis.length < leads.length ? ' of ' + leads.length + ' leads (your filters are on)' : ' lead(s)') };
}

function exportCSV() {
  const x = exportRows();
  if (!x) return;
  const { vis, cols } = x;
  const head = cols.map(c => csvCell(c.label)).join(',');
  const rows = vis.map(l => cols.map(c => c.phone ? csvPhoneCell(c.get(l)) : csvCell(c.get(l))).join(','));
  const csv = '\ufeff' + [head, ...rows].join('\r\n');
  triggerDownload(csv, 'edupulse_' + exportStamp() + '.csv', 'text/csv;charset=utf-8');
  toast('CSV downloaded · ' + x.note);
}

function exportJSON() {
  const x = exportRows();
  if (!x) return;
  const { vis, cols } = x;
  const data = vis.map(l => {
    const o = {};
    cols.forEach(c => { const v = c.get(l); if (v !== '' && v !== null && v !== undefined) o[c.id] = v; });
    o.signals = l.signals;
    o.scoreBreakdown = l.scoreBreakdown;
    return o;
  });
  triggerDownload(JSON.stringify(data, null, 2), 'edupulse_' + exportStamp() + '.json', 'application/json');
  toast('JSON downloaded · ' + x.note);
}

async function backupAll() {
  const data = await EduDB.exportAll();
  triggerDownload(JSON.stringify(data), 'edupulse_backup_' + exportStamp() + '.json', 'application/json');
  toast('Full backup downloaded');
}

async function restoreBackup(file) {
  try {
    if (bgState.running) { toast('Stop the current run first'); return; }
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { throw new Error('this is not a backup file'); }
    const n = await EduDB.importAll(data);
    await sendBg({ type: 'EDU_RELOAD' });
    leads = await EduDB.getAll('leads');
    await ensureTemplates();
    selectedKey = null;
    renderFilterPills();
    renderLeads();
    renderTplPills();
    fillPitch();
    renderTrash();
    renderDnc();
    syncState(await sendBg({ type: 'EDU_GET_STATE' }));
    toast('Restored ' + n + ' record(s) from backup');
  } catch (e) {
    toast('Nothing was changed: ' + e.message);
  }
}

// ── Settings drawer ──────────────────────────────────────────────────────────
function openDrawer(open) {
  $('drawer').classList.toggle('open', open);
  $('drawer-veil').classList.toggle('open', open);
}

async function populateSettings() {
  $('set-byok').checked = !!settings.byokEnabled;
  $('set-byok-key').value = await EduDB.localGet('eduByokKey', '');
  $('set-doh').checked = !!settings.dohEnabled;
  $('set-pause-switch').checked = !!settings.pauseOnTabSwitch;
  $('set-session-cap').value = settings.sessionCap;
  $('set-daily-cap').value = settings.dailyCap;
  $('set-adapter-url').value = settings.remoteAdapterUrl || '';
}

async function saveSettings() {
  settings.byokEnabled = $('set-byok').checked;
  settings.dohEnabled = $('set-doh').checked;
  settings.pauseOnTabSwitch = $('set-pause-switch').checked;
  settings.sessionCap = Math.max(1, Math.min(2000, parseInt($('set-session-cap').value, 10) || 60));
  settings.dailyCap = Math.max(1, Math.min(5000, parseInt($('set-daily-cap').value, 10) || 200));
  const url = $('set-adapter-url').value.trim();
  settings.remoteAdapterUrl = /^https:\/\//i.test(url) ? url : '';
  await EduDB.localSet({ eduByokKey: $('set-byok-key').value.trim() });
  const res = await sendBg({ type: 'EDU_SETTINGS', settings });
  if (!res || !res.ok) { toast(NO_ANSWER); return; }
  settings = res.settings || settings;
  $('count-cap').textContent = settings.sessionCap;
  openDrawer(false);
  toast(url && !settings.remoteAdapterUrl ? 'Saved, but the config link must start with https://' : 'Settings saved');
}

// ── Background messages ──────────────────────────────────────────────────────
function listenToBackground() {
  chrome.runtime.onMessage.addListener(msg => {
    if (!msg || !msg.type) return;
    if (msg.type === 'EDU_STATE') {
      bgState = msg.state;
      if (typeof bgState.dailyUsed === 'number') dailyUsed = bgState.dailyUsed;
      updateStateUI();
    } else if (msg.type === 'EDU_LOG') {
      if ($('view-logs').classList.contains('active')) appendLogLine(msg.line);
    } else if (msg.type === 'EDU_LEADS_CHANGED') {
      refreshLeadsSoon();
    } else if (msg.type === 'EDU_CHECKPOINT') {
      checkpointAt = msg.at;
      resumable = msg.status === 'paused' || msg.status === 'stopped';
      updateStateUI();
    } else if (msg.type === 'EDU_SCAN_DONE') {
      toast(msg.reason ? SCAN_ERRORS[msg.reason] || 'This page could not be scanned'
        : msg.fresh ? msg.fresh + ' new lead(s) saved. See Leads.' : 'No new leads on this page' + (msg.dupes ? ' (already saved)' : ''));
    } else if (msg.type === 'EDU_RUN_DONE') {
      if (msg.finished) {
        toast(msg.fresh > 0
          ? 'Run complete 🎉 ' + msg.fresh + ' new lead(s) — see the Leads view'
          : 'Run finished with 0 new leads — check the Logs view for why');
      } else {
        toast(msg.reason === 'session-cap' ? 'Paused at your session limit. Press Resume to continue.'
          : msg.reason === 'daily-cap' ? 'Paused at your daily limit. Press Resume tomorrow, or raise it in Settings.'
          : msg.reason === 'error' ? 'The run hit an error. Press Resume to continue.'
          : 'Run stopped. Press Resume to continue it.');
      }
      sendBg({ type: 'EDU_GET_STATE' }).then(syncState);
    }
  });
}

function syncState(res) {
  if (!res) return;
  bgState = res.state || bgState;
  resumable = !!res.resumable;
  checkpointAt = res.checkpointAt;
  dailyUsed = res.dailyUsed || 0;
  if (res.settings) settings = Object.assign(settings, res.settings);
  updateStateUI();
}

// ── Default templates fallback (if worker seeding has not run yet) ──────────
async function ensureTemplates() {
  const rows = await EduDB.getAll('templates').catch(() => []);
  templates = EduPlanner.refreshTemplates(rows);
  if (!rows.length) await EduDB.bulkPut('templates', templates).catch(() => {});
}

// ── Event wiring ─────────────────────────────────────────────────────────────
function bindEvents() {
  // Rail navigation
  document.querySelectorAll('.railbtn[data-view]').forEach(b => {
    b.addEventListener('click', () => switchView(b.dataset.view));
  });

  // Theme
  $('theme-btn').addEventListener('click', async () => {
    const cur = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(cur);
    await EduDB.localSet({ eduTheme: cur });
  });

  // Plan
  $('compile-btn').addEventListener('click', compileNow);
  $('start-btn').addEventListener('click', startRun);
  $('scan-active-btn').addEventListener('click', async () => {
    await scanActive(false);
  });
  $('soc-scan-btn').addEventListener('click', () => scanActive($('soc-own').checked));
  $('soc-allow').addEventListener('change', async () => {
    settings.socialScan = $('soc-allow').checked;
    await sendBg({ type: 'EDU_SETTINGS', settings });
    renderSocial();
  });

  // Lifecycle
  $('run-btn').addEventListener('click', startRun);
  $('pause-btn').addEventListener('click', async () => { await sendBg({ type: 'EDU_PAUSE' }); });
  $('stop-btn').addEventListener('click', async () => { await sendBg({ type: 'EDU_STOP' }); });
  $('resume-btn').addEventListener('click', async () => {
    if (bgState.running && bgState.paused) await sendBg({ type: 'EDU_RESUME_LIVE' });
    else if (resumable) {
      const res = await sendBg({ type: 'EDU_RESUME_CHECKPOINT' });
      toast(!res ? NO_ANSWER : res.ok ? 'Resuming from checkpoint…' : START_ERRORS[res.error] || 'Could not resume');
    }
  });

  // Leads filters
  $('lead-search').addEventListener('input', () => { filters.search = $('lead-search').value.trim(); filtersChanged(); });
  $('fil-type').addEventListener('change', () => { filters.type = $('fil-type').value; filtersChanged(); });
  $('fil-stage').addEventListener('change', () => { filters.stage = $('fil-stage').value; filtersChanged(); });

  // Pitch
  $('copy-pitch-btn').addEventListener('click', copyPitch);
  $('save-tpl-btn').addEventListener('click', savePitchTemplate);

  // Logs
  $('log-refresh').addEventListener('click', loadLogs);

  // Trash / DNC
  let purgeArmed = null;
  $('trash-purge-all').addEventListener('click', async () => {
    if (purgeArmed) {
      clearTimeout(purgeArmed);
      purgeArmed = null;
      await sendBg({ type: 'EDU_TRASH_PURGE' });
      renderTrash();
      toast('Trash purged');
      return;
    }
    toast('Press "Purge all" again to permanently delete');
    purgeArmed = setTimeout(() => { purgeArmed = null; }, 3000);
  });
  $('dnc-add-btn').addEventListener('click', async () => {
    const v = $('dnc-input').value.trim();
    if (!v) return;
    const res = await sendBg({ type: 'EDU_DNC_ADD', value: v, reason: $('dnc-reason').value.trim() });
    if (!res || !res.ok) { toast(res ? 'Type an email, phone, @handle or website' : NO_ANSWER); return; }
    $('dnc-input').value = '';
    $('dnc-reason').value = '';
    renderDnc();
    if (res.moved) renderTrash();
    toast('Added. Future runs will skip it' + (res.moved ? ', and ' + res.moved + ' saved lead(s) moved to Trash' : ''));
  });

  // Export
  $('export-csv-btn').addEventListener('click', exportCSV);
  $('export-json-btn').addEventListener('click', exportJSON);
  $('tel-csv').addEventListener('click', exportCSV);
  $('tel-json').addEventListener('click', exportJSON);
  $('backup-btn').addEventListener('click', backupAll);
  let restoreArmed = 0;
  $('restore-btn').addEventListener('click', () => {
    if (bgState.running) { toast('Stop the current run first'); return; }
    if (Date.now() - restoreArmed < 5000) { restoreArmed = 0; $('restore-file').click(); return; }
    restoreArmed = Date.now();
    toast('This replaces your current leads. Press again to choose the file.');
  });
  $('restore-file').addEventListener('change', () => {
    const f = $('restore-file').files[0];
    if (f) restoreBackup(f);
    $('restore-file').value = '';
  });

  // Settings drawer
  $('settings-btn').addEventListener('click', async () => { await populateSettings(); openDrawer(true); });
  $('drawer-close').addEventListener('click', () => openDrawer(false));
  $('drawer-veil').addEventListener('click', () => openDrawer(false));
  $('save-settings-btn').addEventListener('click', saveSettings);
}

// ── Boot ─────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  listenToBackground();
  bindEvents();
  renderPresets();

  const theme = await EduDB.localGet('eduTheme', 'dark');
  applyTheme(theme);

  const [stateRes] = await Promise.all([
    sendBg({ type: 'EDU_GET_STATE' }),
    ensureTemplates()
  ]);
  syncState(stateRes);

  leads = await EduDB.getAll('leads').catch(() => []);

  // Restore the last prompt/plan draft so reopening the popup keeps context.
  const draft = await EduDB.localGet('eduDraft', null);
  if (draft) {
    $('prompt-box').value = draft.prompt || '';
    if (draft.plan) { currentPlan = EduPlanner.normalizePlan(draft.plan); renderChips(); updatePlanBadge(); }
    if (draft.urls) $('url-queue').value = draft.urls;
  }
  $('prompt-box').addEventListener('input', persistDraft);
  $('url-queue').addEventListener('input', persistDraft);

  await loadCols();
  renderTplPills();
  fillPitch();
  updateStateUI();

  // Opened while looking at a social site: go straight to the Social page.
  const [active] = await queryTabs({ active: true, currentWindow: true });
  if (active && EduSocial.platformOf(active.url)) switchView('social');
});

let draftTimer = null;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = null;
  return EduDB.localSet({ eduDraft: { prompt: $('prompt-box').value, plan: currentPlan, urls: $('url-queue').value } });
}
function persistDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 300);
}
// The popup closes the moment the user clicks elsewhere.
window.addEventListener('pagehide', () => { if (draftTimer) saveDraft(); });

// Test hook for the regression harness.
if (typeof globalThis !== 'undefined') {
  globalThis.__eduPopupTest = {
    csvCell, csvPhoneCell, exportStamp, esc, hookFor, visibleLeads,
    get leads() { return leads; },
    set leads(v) { leads = v; },
    get currentPlan() { return currentPlan; },
    set currentPlan(v) { currentPlan = v; },
    get templates() { return templates; },
    renderLeads, renderFilterPills, renderSignals, renderChips, fillPitch, switchView, draftToTemplate,
    get selectedKey() { return selectedKey; },
    set selectedKey(v) { selectedKey = v; }
  };
}
