// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — social.js
// Facebook, Instagram, TikTok, YouTube and LinkedIn support, shared by the
// popup, the service worker and the content script.
//
// EduPulse never asks for, reads or stores social passwords, cookies or
// tokens. People sign in on the platform's own site; EduPulse only opens
// links there and saves what they select. Reading a page is opt-in, one page
// per click, and is never available on LinkedIn, whose rules forbid it.
// ═══════════════════════════════════════════════════════════════════════════
(function (root) {
  'use strict';

  const q = s => encodeURIComponent(s);

  // unit: one post or one comment. link: what a permalink to it looks like.
  const PLATFORMS = [
    {
      id: 'facebook', label: 'Facebook', hosts: ['facebook.com', 'fb.com'], home: 'https://www.facebook.com/', scan: true,
      ownHint: 'https://www.facebook.com/yourpage',
      search: s => 'https://www.facebook.com/search/posts/?q=' + q(s),
      groups: s => 'https://www.facebook.com/search/groups/?q=' + q(s),
      unit: '[role="article"], [aria-posinset]',
      link: /comment_id=|\/posts\/|\/permalink|story_fbid=|\/videos\/|\/reel\/|\/photo/
    },
    {
      id: 'instagram', label: 'Instagram', hosts: ['instagram.com'], home: 'https://www.instagram.com/', scan: true,
      ownHint: 'https://www.instagram.com/yourname',
      search: s => 'https://www.instagram.com/explore/search/keyword/?q=' + q(s),
      unit: 'article, ul > li, ul > div[role="button"]',
      link: /\/(?:p|reel)\/[^/]+\/c\/|\/(?:p|reel)\//
    },
    {
      id: 'tiktok', label: 'TikTok', hosts: ['tiktok.com'], home: 'https://www.tiktok.com/', scan: true,
      ownHint: 'https://www.tiktok.com/@yourname',
      search: s => 'https://www.tiktok.com/search?q=' + q(s),
      unit: '[data-e2e="search_top-item"], [data-e2e="search_video-item"], [class*="DivCommentItemContainer"], [class*="DivCommentObjectWrapper"]',
      link: /\/video\/\d+/
    },
    {
      id: 'youtube', label: 'YouTube', hosts: ['youtube.com', 'youtu.be'], home: 'https://www.youtube.com/', scan: true,
      ownHint: 'https://www.youtube.com/@yourchannel',
      search: s => 'https://www.youtube.com/results?search_query=' + q(s),
      unit: 'ytd-comment-view-model, ytd-comment-renderer, ytd-backstage-post-renderer, ytd-video-renderer',
      link: /[?&]lc=|\/watch\?|\/shorts\/|\/post\//
    },
    {
      id: 'linkedin', label: 'LinkedIn', hosts: ['linkedin.com'], home: 'https://www.linkedin.com/', scan: false,
      ownHint: 'https://www.linkedin.com/company/yourpage',
      search: s => 'https://www.linkedin.com/search/results/content/?keywords=' + q(s)
    }
  ];

  function platformOf(urlOrHost) {
    let h = String(urlOrHost || '').toLowerCase();
    try { if (/^https?:/.test(h)) h = new URL(h).hostname; } catch (e) { return null; }
    return PLATFORMS.find(p => p.hosts.some(x => h === x || h.endsWith('.' + x))) || null;
  }

  function isLoginUrl(url) {
    try { return /\/(?:login|accounts\/login|uas\/login|authwall|signup|checkpoint|challenge)\b/i.test(new URL(url).pathname); } catch (e) { return false; }
  }
  // Private conversations are never read or saved.
  function isMessagesUrl(url) {
    try {
      const u = new URL(url);
      return /^(?:web\.whatsapp|(?:www\.)?messenger|mail\.google|outlook\.\w+)\.com$/i.test(u.hostname) ||
        !!platformOf(url) && /^\/(?:messages|messaging|direct|messenger_media)\b/i.test(u.pathname);
    } catch (e) { return false; }
  }

  // facebook.com/profile.php?id=1 is only meaningful with its id.
  const bare = url => String(url || '').trim()
    .replace(/(\/profile\.php)\?(?:[^#]*&)?id=(\d+)[^#]*/i, '$1/$2').toLowerCase()
    .replace(/^https?:\/\/(?:www\.|m\.|web\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  function isOwnUrl(url, ownLink) {
    const own = bare(ownLink), cur = bare(url);
    return !!own && own.includes('/') && (cur === own || cur.startsWith(own + '/'));
  }
  // A saved "my page" link must be a link on that same platform.
  function cleanOwnLink(platform, value) {
    const v = String(value || '').trim();
    if (!v) return '';
    const url = /^https?:\/\//i.test(v) ? v : 'https://' + v;
    const p = platformOf(url);
    return p && p.id === platform.id && bare(url).includes('/') ? url.replace(/^http:/i, 'https:').replace(/#.*$/, '').replace(/\?.*$/, m => { const id = /profile\.php/i.test(url) && m.match(/[?&]id=(\d+)/); return id ? '?id=' + id[1] : ''; }) : null;
  }

  function buildSearches(platform, plan, P) {
    const p = plan || {};
    const first = (ids, dict) => ((ids || []).length ? P.labelOf(dict, ids[0]) : '');
    const subject = first(p.subjects, P.SUBJECTS);
    const board = first(p.boards, P.BOARDS);
    const region = P.REGIONS.find(r => r.id !== 'global' && (p.regions || []).includes(r.id));
    const place = region ? (region.city || region.label) : '';
    const tidy = s => s.replace(/\s+/g, ' ').trim();
    const posts = [
      tidy('looking for ' + subject + ' tutor ' + place),
      tidy('need ' + board + ' ' + subject + ' teacher ' + place),
      tidy('recommend ' + subject + ' tutor ' + place)
    ];
    const out = [...new Set(posts)].map(s => ({ kind: 'posts', text: s, url: platform.search(s) }));
    if (platform.groups) {
      [tidy(place + ' parents'), tidy(place + ' ' + (board || 'school') + ' parents')].forEach(s =>
        out.push({ kind: 'groups', text: s, url: platform.groups(s) }));
    }
    return out;
  }

  // ── One piece of text → one lead ───────────────────────────────────────────
  const URGENT_RX = /\burgent(?:ly)?\b|\basap\b|immediately|right away|this week/i;
  const EXAM_RX = /\b(?:may\s*\/?\s*june|oct(?:ober)?\s*\/?\s*nov(?:ember)?)\b|exams? (?:in|start|coming|next)|mock exams?/i;
  // Short questions people leave under your own posts.
  const INQUIRY_RX = /\b(?:how much|price|prices|pricing|fees?|cost|charges?|rates?|details?|interested|timings?|schedule|how (?:can|do) (?:i|we) (?:join|enrol|enroll|register|contact)|(?:want|like) to (?:join|enrol|enroll|register)|(?:do|can) you (?:teach|offer|have)|is (?:this|it) (?:online|available)|demo class|trial)\b/i;
  const OWNER_RX = /\b(?:our|we|us)\b|\b(?:dm|inbox|message|call|contact) (?:me|us)\b|\blink in bio\b/i;

  // opts: plan, own (page belongs to the user), manual (user selected it),
  //       ageDays, author, context, privateGroup
  function leadFromText(rawText, url, opts, P) {
    const text = String(rawText || '').replace(/[ \t]+/g, ' ').trim().slice(0, 4000);
    const plan = opts.plan || { boards: [], subjects: [], formats: [], regions: [], codes: [], exclusions: [] };
    const c = P.classifyRequest(text, plan);
    let who = c.who, inquiry = false;

    // Applies to every route, including text the user picked by hand.
    if (P.looksLikeMinor(text)) return { skip: 'minors' };
    if (!opts.manual) {
      if (c.kind !== 'request') {
        inquiry = !!opts.own && c.kind === 'none' && text.length <= 400 && INQUIRY_RX.test(text) && !OWNER_RX.test(text);
        if (!inquiry) return { skip: c.kind === 'supply' ? 'supply' : c.kind === 'job' ? 'jobs' : '' };
      }
      if (typeof opts.ageDays === 'number' && opts.ageDays > 180) return { skip: 'old' };
    }
    if (who === 'unclear' && P.mentionsOwnChild(text)) who = 'parent';

    // Everything known, plus any custom chips from the plan.
    const all = (dict, t, ids) => P.uniq(P.tagIds(dict, ids, t).concat(P.matchDict(t, dict)));
    const context = String(opts.context || '');
    const signals = {
      boards: all(P.BOARDS, text, plan.boards), subjects: all(P.SUBJECTS, text, plan.subjects), formats: all(P.FORMATS, text, plan.formats),
      codes: (plan.codes || []).filter(x => text.includes(x)), urgency: [], gaps: [], demand: true
    };
    if (URGENT_RX.test(text)) signals.urgency.push('urgent-words');
    if (EXAM_RX.test(text)) signals.urgency.push('exam-window');
    const regionIn = t => all(P.REGIONS, t, plan.regions).filter(r => r !== 'global')[0] || '';
    const region = regionIn(text) || regionIn(context);
    const wanted = (plan.regions || []).filter(r => r !== 'global');

    if (!opts.manual && !opts.own) {
      const subjects = signals.subjects.length ? signals.subjects : all(P.SUBJECTS, context, plan.subjects);
      if ((plan.subjects || []).length && !subjects.some(s => plan.subjects.includes(s))) return { skip: 'offtopic' };
      if (wanted.length && region && !wanted.includes(region)) return { skip: 'offtopic' };
      signals.subjects = subjects;
    }

    const adult = (who === 'parent' || who === 'school') && !opts.privateGroup;
    const flat = P.redactChild(text).replace(/\s+/g, ' ').trim();
    const clean = adult ? flat : P.maskContacts(flat);
    const found = adult ? P.contactsIn(text, region) : { emails: [], phones: [], whatsapp: '' };
    const platform = platformOf(url);
    let host = '', origin = '';
    try { const u = new URL(url); host = u.hostname.replace(/^www\./, ''); origin = u.origin; } catch (e) {}
    return {
      lead: {
        leadType: 'request', who, inquiry, manual: !!opts.manual, privateGroup: !!opts.privateGroup,
        postId: P.djb2((opts.author || '') + '|' + flat.slice(0, 400).toLowerCase() + (inquiry ? '|' + url : '')),
        ageDays: typeof opts.ageDays === 'number' ? opts.ageDays : null,
        name: clean.slice(0, 100), role: '', url: String(url || '').slice(0, 500), domain: host, website: origin,
        email: found.emails[0] || '', phone: found.phones[0] || '', whatsapp: found.whatsapp,
        social: '', socialPlatform: platform ? platform.id : '', socialUrl: '',
        sourceTag: opts.manual ? 'saved by you' : platform ? platform.label : 'post-link',
        snippet: clean.slice(0, 280), lang: '', dir: '', region, signals,
        excluded: opts.manual ? '' : P.exclusionHit(text, plan.exclusions),
        foundAt: Date.now()
      }
    };
  }

  // ── Reading the visible page (opt-in, never on LinkedIn) ───────────────────
  const INLINE = /^(?:SPAN|A|B|STRONG|I|EM|U|IMG|TIME|SMALL)$/;
  const UI_LINE_RX = /^(?:like|reply|share|comment|follow|send|repost|author|edited|verified(?: account)?|top fan|see (?:more|less|translation)|(?:view|hide|see) .{0,20}repl(?:y|ies)|\d[\d.,]*\s?[km]?(?: (?:likes?|comments?|shares?|replies|views?))?|[·•.|])$/i;

  // Compact ages such as "3d", "2w", "5h", "1mo" beside a post.
  function compactAge(line) {
    const m = String(line).trim().match(/^(\d{1,3})\s?(m|min|h|hr|d|w|mo|y|yr)s?(?:\s*(?:[·•].*|\(edited\)))?$/i);
    if (!m) return null;
    const u = m[2].toLowerCase();
    return Math.round(+m[1] * (u === 'mo' ? 30 : /^(m|h)/.test(u) ? 0 : u === 'd' ? 1 : u === 'w' ? 7 : 365));
  }

  // Text and links that belong to this post only, leaving out nested comments.
  function ownContent(unit, unitSel) {
    let text = '';
    const anchors = [];
    (function walk(node) {
      node.childNodes.forEach(n => {
        if (n.nodeType === 3) { text += n.nodeValue; return; }
        if (n.nodeType !== 1 || /^(?:SCRIPT|STYLE|SVG|NOSCRIPT)$/i.test(n.tagName) || n.hidden) return;
        if (n.matches(unitSel)) return;
        if (n.tagName === 'A' && n.getAttribute('href')) anchors.push(n);
        const block = !INLINE.test(n.tagName);
        if (block) text += '\n';
        walk(n);
        if (block) text += '\n';
      });
    })(unit);
    return { lines: text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean), anchors };
  }

  const KEEP_PARAMS = /^(?:v|lc|story_fbid|id|fbid|comment_id|reply_comment_id|multi_permalinks)$/;
  function cleanLink(href, base) {
    const u = new URL(href, base);
    [...u.searchParams.keys()].forEach(k => { if (!KEEP_PARAMS.test(k)) u.searchParams.delete(k); });
    u.hash = '';
    return u.href;
  }

  function extractPage(doc, pageUrl, plan, own, P) {
    const platform = platformOf(pageUrl);
    if (!platform || !platform.scan) return { skipped: true, reason: 'social-not-allowed' };
    if (isMessagesUrl(pageUrl)) return { skipped: true, reason: 'private-messages' };
    if (isLoginUrl(pageUrl) || doc.querySelector('input[type="password"]')) return { skipped: true, reason: 'login-needed' };
    const visible = String((doc.body && doc.body.innerText) || '');
    if (/temporarily (?:blocked|restricted)|suspicious activity|unusual activity|automated behaviou?r/i.test(visible.slice(0, 3000))) {
      return { skipped: true, reason: 'platform-warning' };
    }
    const privateGroup = platform.id === 'facebook' && /\bprivate group\b/i.test(visible.slice(0, 5000));
    const skippedPosts = { supply: 0, minors: 0, jobs: 0, old: 0, offtopic: 0 };
    const leads = [], seen = new Set();
    const units = [...doc.querySelectorAll(platform.unit)].slice(0, 600);
    const context = doc.title + ' ' + decodeSafe(pageUrl);

    units.forEach(unit => {
      if (leads.length >= 60) return;
      const { lines, anchors } = ownContent(unit, platform.unit);
      const names = new Set(anchors.filter(a => !/^(?:mailto|tel):/i.test(a.getAttribute('href'))).map(a => (a.textContent || '').replace(/\s+/g, ' ').trim()));
      const ages = lines.map(l => { const c = compactAge(l); return c === null && l.length < 30 ? P.ageDays(l) : c; }).filter(a => a !== null);
      // Drop the author's name, timestamps and buttons; keep the message.
      const body = lines.filter(l => !UI_LINE_RX.test(l) && compactAge(l) === null && !(l.length < 30 && P.ageDays(l) !== null) && !(names.has(l) && l.length < 60)).join('\n');
      if (body.length < 4 || body.length > 4000) return;

      const linkEl = anchors.filter(a => platform.link.test(a.getAttribute('href')))
        .sort((a, b) => /comment_id=|[?&]lc=|\/c\//.test(b.getAttribute('href')) - /comment_id=|[?&]lc=|\/c\//.test(a.getAttribute('href')))[0];
      let url = pageUrl.split('#')[0];
      try { if (linkEl) url = cleanLink(linkEl.getAttribute('href'), pageUrl); } catch (e) {}

      const r = leadFromText(body, url, { plan, own, ageDays: ages.length ? ages[0] : null, author: [...names][0] || '', context, privateGroup }, P);
      if (r.skip) { if (skippedPosts[r.skip] !== undefined) skippedPosts[r.skip]++; return; }
      if (!r.lead || seen.has(r.lead.postId)) return;
      seen.add(r.lead.postId);
      leads.push(r.lead);
    });
    return { leads, skippedPosts, scannedPosts: units.length, title: doc.title.slice(0, 200) };
  }

  function decodeSafe(u) { try { return decodeURIComponent(u).replace(/[-_/+.=?&]/g, ' '); } catch (e) { return u; } }

  root.EduSocial = {
    PLATFORMS, platformOf, isLoginUrl, isMessagesUrl, isOwnUrl, cleanOwnLink,
    buildSearches, leadFromText, compactAge, extractPage
  };
})(typeof self !== 'undefined' ? self : window);
