// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — content.js
// User-initiated, publicly-visible on-page extraction. Injected on demand by
// the service worker (after adapters.js), runs one extraction pass, posts one
// EDU_PAGE_RESULT message and finishes. It never navigates, clicks, fills
// forms, or reads anything behind a login wall.
// ═══════════════════════════════════════════════════════════════════════════
(function () {
  'use strict';

  // Re-injection on the same document just re-runs the pass; guard against
  // two passes racing in the same tick.
  if (window.__eduPulseBusy) return;
  window.__eduPulseBusy = true;

  const MAX_TEXT = 400000;
  const MAX_LEADS_PER_PAGE = 20;

  const EMAIL_RX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g;
  const OBFUS_RX = /([A-Za-z0-9._%+-]+)\s*(?:\[|\()?\s*(?:at|@)\s*(?:\]|\))?\s*([A-Za-z0-9-]+)\s*(?:\[|\()?\s*(?:dot|\.)\s*(?:\]|\))?\s*([A-Za-z]{2,24})/gi;
  const PHONE_RX = /(?:\+|00)[1-9][\d\s().-]{7,17}\d/g;
  const URGENT_RX = /\burgent(ly)?\b|\basap\b|immediately|right away|this week/i;
  const EXAM_RX = /\b(?:may\s*\/?\s*june|oct(?:ober)?\s*\/?\s*nov(?:ember)?|jan(?:uary)?|feb\/?march)\s*(?:20\d{2})?\s*(?:session|exams?|series)?\b|exams? (?:in|start|coming|next)|mock exams?/i;
  const DEMAND_RX = /looking for|need(?:ed)?\b|required?\b|wanted\b|hiring|searching for|seeking|anyone (?:know|teach)|recommend(?: me)? a/i;
  const GAP_RX = {
    notes: /(?:need|looking for|where.{0,20}find|share|anyone have).{0,40}\bnotes\b/i,
    'past-papers': /(?:need|looking for|where.{0,20}find|share|anyone have).{0,40}(?:past[\s-]?papers?|mark(?:ing)? schemes?)/i,
    'video-course': /(?:need|looking for|recommend).{0,40}(?:video course|recorded lectures?|online course)/i
  };
  const ROLE_EMAIL_RX = /^(info|admin|contact|admissions?|office|support|hello|enquir(?:y|ies)|sales)@/i;
  const BLOCK_RX = /unusual traffic|are you a robot|captcha|access denied|rate limit|too many requests/i;
  const LOGIN_RX = /(?:log|sign) ?in to (?:view|see|continue)|join (?:this )?group to view|create an account to/i;

  const SOCIAL_HOSTS = {
    'instagram.com': 'instagram', 'facebook.com': 'facebook', 'fb.com': 'facebook',
    'linkedin.com': 'linkedin', 't.me': 'telegram', 'telegram.me': 'telegram',
    'x.com': 'x', 'twitter.com': 'x', 'youtube.com': 'youtube', 'tiktok.com': 'tiktok'
  };

  // ── DOM walking: shadow roots + same-origin frames ─────────────────────────
  function collectRoots() {
    const roots = [document];
    const seen = new Set();
    const pushShadow = (node) => {
      const walker = node.createTreeWalker
        ? node.createTreeWalker(node.body || node, NodeFilter.SHOW_ELEMENT)
        : null;
      if (!walker) return;
      let el = walker.currentNode;
      while (el) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
        }
        el = walker.nextNode();
      }
    };
    try { pushShadow(document); } catch (e) {}
    document.querySelectorAll('iframe').forEach(f => {
      try {
        if (f.contentDocument && f.contentDocument.body) {
          roots.push(f.contentDocument);
          pushShadow(f.contentDocument);
        }
      } catch (e) { /* cross-origin: skip */ }
    });
    return roots;
  }

  function textOf(root) {
    try {
      const body = root.body || root;
      return (body.innerText || body.textContent || '');
    } catch (e) { return ''; }
  }

  function anchorsOf(roots) {
    const out = [];
    roots.forEach(r => {
      try { r.querySelectorAll('a[href]').forEach(a => out.push(a)); } catch (e) {}
    });
    return out;
  }

  function queryFirstText(roots, selectors) {
    for (const sel of selectors || []) {
      for (const r of roots) {
        try {
          const el = r.querySelector(sel);
          if (!el) continue;
          const v = el.tagName === 'META' ? el.getAttribute('content') : (el.innerText || el.textContent);
          const t = (v || '').trim().replace(/\s+/g, ' ');
          if (t && t.length <= 160) return t;
        } catch (e) {}
      }
    }
    return '';
  }

  // ── Normalizers ────────────────────────────────────────────────────────────
  function normEmail(e) { return String(e || '').trim().toLowerCase().replace(/[.,;:]+$/, ''); }

  function normPhone(p) {
    const digits = String(p || '').replace(/[^\d+]/g, '').replace(/^00/, '+');
    const len = digits.replace(/\D/g, '').length;
    return (len >= 8 && len <= 15) ? digits : '';
  }

  function socialOf(href) {
    try {
      const u = new URL(href, location.href);
      const host = u.hostname.replace(/^www\./, '');
      for (const [h, platform] of Object.entries(SOCIAL_HOSTS)) {
        if (host === h || host.endsWith('.' + h)) {
          const seg = u.pathname.split('/').filter(Boolean)[0] || '';
          if (!seg || /^(share|intent|p|watch|reel|posts|groups|pages|search|hashtag|home)$/i.test(seg)) return null;
          return { platform, handle: '@' + seg.replace(/^@/, '').toLowerCase(), url: u.origin + '/' + seg };
        }
      }
    } catch (e) {}
    return null;
  }

  function waPhone(href) {
    try {
      const u = new URL(href, location.href);
      if (/(?:^|\.)wa\.me$/.test(u.hostname)) return normPhone('+' + u.pathname.replace(/\D/g, ''));
      if (/api\.whatsapp\.com|web\.whatsapp\.com/.test(u.hostname)) return normPhone('+' + (u.searchParams.get('phone') || '').replace(/\D/g, ''));
    } catch (e) {}
    return '';
  }

  function snippetAround(text, needle, span) {
    const i = text.toLowerCase().indexOf(String(needle).toLowerCase());
    if (i < 0) return '';
    const start = Math.max(0, i - span);
    return text.slice(start, i + String(needle).length + span).replace(/\s+/g, ' ').trim();
  }

  // ── Signals against the active Run Plan ────────────────────────────────────
  function tagSignals(text, plan, P) {
    const sig = { boards: [], subjects: [], codes: [], formats: [], urgency: [], gaps: [], demand: false };
    const scan = (dict, planIds, into) => {
      for (const d of dict) {
        const relevant = !planIds.length || planIds.includes(d.id);
        if (relevant && d.rx.test(text)) into.push(d.id);
      }
    };
    scan(P.BOARDS, plan.boards || [], sig.boards);
    scan(P.SUBJECTS, plan.subjects || [], sig.subjects);
    scan(P.FORMATS, plan.formats || [], sig.formats);
    (plan.codes || []).forEach(code => { if (text.includes(code)) sig.codes.push(code); });
    if (URGENT_RX.test(text)) sig.urgency.push('urgent-words');
    if (EXAM_RX.test(text)) sig.urgency.push('exam-window');
    for (const [gap, rx] of Object.entries(GAP_RX)) if (rx.test(text)) sig.gaps.push(gap);
    sig.demand = DEMAND_RX.test(text);
    return sig;
  }

  function regionGuess(text, P) {
    for (const r of P.REGIONS) {
      if (r.id !== 'global' && r.rx.test(text.slice(0, 20000))) return r.id;
    }
    return '';
  }

  // ── Search-page harvest mode ───────────────────────────────────────────────
  // On a search-engine results page, do not extract contacts: collect the
  // organic result links (ads and junk hosts dropped) so the worker can queue
  // the real pages. One level deep only — harvested pages never harvest again.
  function harvestSearchLinks(roots, P) {
    const urls = [];
    const seenDomains = new Set();
    anchorsOf(roots).forEach(a => {
      if (urls.length >= 12) return;
      const target = P.decodeSearchLink(a.getAttribute('href') || '', location.hostname);
      if (!target) return;
      try {
        const host = new URL(target).hostname.replace(/^www\./, '');
        if (P.isSearchHost(host) || P.isJunkHost(host)) return;
        if (seenDomains.has(host)) return;      // one page per domain per search
        seenDomains.add(host);
        urls.push(target);
      } catch (e) {}
    });
    return urls;
  }

  // ── Main pass ──────────────────────────────────────────────────────────────
  function extract(plan, adapters) {
    const P = self.EduPlanner;
    const A = self.EduAdapters;

    if (P.isSearchHost(location.hostname)) {
      const roots0 = collectRoots();
      const pageText = textOf(document).slice(0, 6000);
      if (BLOCK_RX.test(pageText)) return { blocked: true, reason: 'block-page' };
      const harvested = harvestSearchLinks(roots0, P);
      return { harvested, leads: [], title: document.title.slice(0, 200) };
    }
    const roots = collectRoots();
    // The <title> often carries the board/subject/city; include it in the
    // signal text (it is not part of body.innerText).
    let text = (document.title + '\n' + roots.map(textOf).join('\n')).slice(0, MAX_TEXT);
    const anchors = anchorsOf(roots);

    // Hard stops first: never read blocked or login-walled surfaces.
    const hasPassword = roots.some(r => { try { return !!r.querySelector('input[type="password"]'); } catch (e) { return false; } });
    if (BLOCK_RX.test(text.slice(0, 6000))) {
      return { blocked: true, reason: 'block-page' };
    }
    if ((hasPassword && text.length < 4000) || LOGIN_RX.test(text.slice(0, 6000))) {
      return { skipped: true, reason: 'login-walled' };
    }

    const adapter = A.matchAdapter(adapters || A.DEFAULT_ADAPTERS, location.hostname);
    const pageName = queryFirstText(roots, adapter.name) || document.title.trim().slice(0, 120);
    const pageRole = queryFirstText(roots, adapter.role);
    const lang = (document.documentElement.getAttribute('lang') || '').slice(0, 10);
    const dir = (document.documentElement.getAttribute('dir') || '').slice(0, 3);

    // Contacts from explicit links (highest trust), then visible text.
    const contacts = new Map(); // id -> {type, value, sourceTag, extra}
    const addContact = (type, value, sourceTag, extra) => {
      if (!value) return;
      const id = type + ':' + value;
      if (!contacts.has(id)) contacts.set(id, Object.assign({ type, value, sourceTag }, extra || {}));
    };

    anchors.forEach(a => {
      const href = a.getAttribute('href') || '';
      if (/^mailto:/i.test(href)) addContact('email', normEmail(href.replace(/^mailto:/i, '').split('?')[0]), 'public-link');
      else if (/^tel:/i.test(href)) addContact('phone', normPhone(href.replace(/^tel:/i, '')), 'public-link');
      else {
        const wp = waPhone(href);
        if (wp) addContact('whatsapp', wp, 'public-link');
        else {
          const soc = socialOf(href);
          if (soc) addContact('social', soc.handle, 'public-link', { platform: soc.platform, url: soc.url });
        }
      }
    });

    // Prefer adapter-scoped contact blocks for text scanning.
    let scanText = '';
    (adapter.contactBlocks || []).forEach(sel => {
      roots.forEach(r => {
        try { r.querySelectorAll(sel).forEach(el => { scanText += '\n' + (el.innerText || ''); }); } catch (e) {}
      });
    });
    scanText = (scanText.trim() ? scanText + '\n' + text : text).slice(0, MAX_TEXT);

    (scanText.match(EMAIL_RX) || []).forEach(e => addContact('email', normEmail(e), 'on-page'));
    let om;
    OBFUS_RX.lastIndex = 0;
    while ((om = OBFUS_RX.exec(scanText)) !== null) {
      addContact('email', normEmail(om[1] + '@' + om[2] + '.' + om[3]), 'on-page');
    }
    (scanText.match(PHONE_RX) || []).forEach(p => addContact('phone', normPhone(p), 'on-page'));

    const signals = tagSignals(text, plan, P);
    const region = regionGuess(text, P);

    // Exclusion words anywhere prominent => tag, let the worker decide.
    const exclHit = (plan.exclusions || []).find(x => text.toLowerCase().includes(x));

    // Assemble candidate leads: one per distinct primary contact.
    const leads = [];
    for (const c of contacts.values()) {
      if (!c.value) continue;
      if (leads.length >= MAX_LEADS_PER_PAGE) break;
      const lead = {
        name: pageName || location.hostname,
        role: pageRole,
        url: location.href.split('#')[0].slice(0, 500),
        domain: location.hostname.replace(/^www\./, ''),
        website: location.origin,
        email: c.type === 'email' ? c.value : '',
        phone: c.type === 'phone' ? c.value : '',
        whatsapp: c.type === 'whatsapp' ? c.value : '',
        social: c.type === 'social' ? c.value : '',
        socialPlatform: c.platform || '',
        socialUrl: c.url || '',
        sourceTag: c.type === 'email' && ROLE_EMAIL_RX.test(c.value) ? 'role' : c.sourceTag,
        snippet: snippetAround(text, c.value, 90) || text.slice(0, 180).replace(/\s+/g, ' ').trim(),
        lang, dir, region,
        signals,
        excluded: exclHit || '',
        foundAt: Date.now()
      };
      leads.push(lead);
    }

    // A page with strong demand signals but no public contact is still a
    // signal worth keeping (website-only touchpoint).
    if (!leads.length && (signals.demand || signals.boards.length || signals.subjects.length)) {
      leads.push({
        name: pageName || location.hostname,
        role: pageRole,
        url: location.href.split('#')[0].slice(0, 500),
        domain: location.hostname.replace(/^www\./, ''),
        website: location.origin,
        email: '', phone: '', whatsapp: '', social: '', socialPlatform: '', socialUrl: '',
        sourceTag: 'on-page',
        snippet: text.slice(0, 180).replace(/\s+/g, ' ').trim(),
        lang, dir, region, signals,
        excluded: exclHit || '',
        foundAt: Date.now()
      });
    }

    return { leads, title: document.title.slice(0, 200) };
  }

  // Ask the worker for the active plan + adapter set, run once, report once.
  try {
    chrome.runtime.sendMessage({ type: 'EDU_GET_CONTEXT' }, (ctx) => {
      let payload;
      try {
        if (chrome.runtime.lastError || !ctx) {
          payload = { skipped: true, reason: 'no-context' };
        } else {
          payload = extract(ctx.plan || { boards: [], subjects: [], codes: [], formats: [], exclusions: [] }, ctx.adapters);
        }
      } catch (e) {
        payload = { skipped: true, reason: 'extract-error: ' + (e && e.message) };
      }
      payload.type = 'EDU_PAGE_RESULT';
      payload.url = location.href.split('#')[0].slice(0, 500);
      try { chrome.runtime.sendMessage(payload).catch(() => {}); } catch (e) {}
      window.__eduPulseBusy = false;
    });
  } catch (e) {
    window.__eduPulseBusy = false;
  }
})();
