// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — planner.js
// The local rule-based Run Plan compiler (default, no API key) plus the
// optional BYOK expander. Shared by the popup and the service worker.
// ═══════════════════════════════════════════════════════════════════════════
(function (root) {
  'use strict';

  // ── Dictionaries ───────────────────────────────────────────────────────────
  const BOARDS = [
    { id: 'o-level',  label: 'O-Level',       rx: /\bo[\s-]?levels?\b/i },
    { id: 'a-level',  label: 'A-Level',       rx: /\ba[\s-]?levels?\b|\bas\s*\/\s*a2\b|\ba2\s+level\b/i },
    { id: 'igcse',    label: 'IGCSE',         rx: /\bigcse\b/i },
    { id: 'gcse',     label: 'GCSE',          rx: /(?<!i)\bgcse\b/i },
    { id: 'ib-myp',   label: 'IB MYP',        rx: /\bmyp\b/i },
    { id: 'ib-dp',    label: 'IB DP',         rx: /\bib\b|\bdp\b|international baccalaureate/i },
    { id: 'ap',       label: 'AP',            rx: /\bap\b|advanced placement/i },
    { id: 'sat',      label: 'SAT/ACT',       rx: /\bsat\b|\bact prep\b/i },
    { id: 'cambridge',label: 'Cambridge/CAIE',rx: /\bcaie\b|\bcie\b|cambridge/i },
    { id: 'edexcel',  label: 'Edexcel',       rx: /edexcel|pearson/i },
    { id: 'aqa',      label: 'AQA',           rx: /\baqa\b/i },
    { id: 'ocr',      label: 'OCR',           rx: /\bocr\b/i }
  ];

  const SUBJECTS = [
    { id: 'chemistry',   label: 'Chemistry',        rx: /chemistry|\bchem\b/i },
    { id: 'physics',     label: 'Physics',          rx: /physics|\bphy\b/i },
    { id: 'biology',     label: 'Biology',          rx: /biology|\bbio\b/i },
    { id: 'maths',       label: 'Mathematics',      rx: /math(ematic)?s?\b/i },
    { id: 'add-maths',   label: 'Additional Maths', rx: /add(itional)?[\s-]?maths?|further maths?/i },
    { id: 'english',     label: 'English',          rx: /english( language| literature)?\b/i },
    { id: 'cs',          label: 'Computer Science', rx: /computer science|computing|\bict\b|\bcs\b/i },
    { id: 'economics',   label: 'Economics',        rx: /economics|\becon\b/i },
    { id: 'accounting',  label: 'Accounting',       rx: /accounting|accounts\b/i },
    { id: 'business',    label: 'Business',         rx: /business( studies)?\b/i },
    { id: 'urdu',        label: 'Urdu',             rx: /\burdu\b/i },
    { id: 'islamiat',    label: 'Islamiat',         rx: /islamiat|islamic studies/i },
    { id: 'pak-studies', label: 'Pakistan Studies', rx: /pak(istan)?[\s-]?studies/i },
    { id: 'history',     label: 'History',          rx: /history/i },
    { id: 'geography',   label: 'Geography',        rx: /geography/i },
    { id: 'psychology',  label: 'Psychology',       rx: /psychology/i },
    { id: 'sociology',   label: 'Sociology',        rx: /sociology/i },
    { id: 'law',         label: 'Law',              rx: /\blaw\b/i },
    { id: 'statistics',  label: 'Statistics',       rx: /statistics|\bstats\b/i },
    { id: 'french',      label: 'French',           rx: /french/i },
    { id: 'spanish',     label: 'Spanish',          rx: /spanish/i },
    { id: 'arabic',      label: 'Arabic',           rx: /arabic/i }
  ];

  const FORMATS = [
    { id: '1-on-1',      label: '1-on-1 Tutoring',        rx: /\b1[\s-]?(?:on|to|2)[\s-]?1\b|one[\s-]?(?:on|to)[\s-]?one|private tutor/i },
    { id: 'online',      label: 'Online Tutoring',        rx: /\bonline\b|remote|zoom|virtual/i },
    { id: 'group',       label: 'Group Classes',          rx: /group (?:class|classes|cohort|batch|session)|cohorts?\b/i },
    { id: 'academy',     label: 'Local Tuition / Academy',rx: /academ(?:y|ies)|tuition cent(?:er|re)|coaching|in[\s-]?person|home tuition|local tuitions?\b/i },
    { id: 'video-course',label: 'Video Course',           rx: /video courses?|recorded (?:course|video|lecture)s?|course videos?/i },
    { id: 'notes',       label: 'Notes',                  rx: /\bnotes\b/i },
    { id: 'past-papers', label: 'Past Papers',            rx: /past[\s-]?papers?|marking (?:scheme|guide)s?|mark schemes?|yearly papers?/i }
  ];

  const REGIONS = [
    { id: 'pakistan',  label: 'Pakistan',   tz: 'UTC+5 (PKT)',   currency: 'PKR', rx: /pakistan|karachi|lahore|islamabad|rawalpindi/i },
    { id: 'uae',       label: 'UAE',        tz: 'UTC+4 (GST)',   currency: 'AED', rx: /\buae\b|dubai|abu dhabi|sharjah|emirates/i },
    { id: 'saudi',     label: 'Saudi Arabia', tz: 'UTC+3 (AST)', currency: 'SAR', rx: /saudi|riyadh|jeddah|\bksa\b/i },
    { id: 'qatar',     label: 'Qatar',      tz: 'UTC+3 (AST)',   currency: 'QAR', rx: /qatar|doha/i },
    { id: 'uk',        label: 'UK',         tz: 'UTC+0 (GMT)',   currency: 'GBP', rx: /\buk\b|united kingdom|london|britain|england/i },
    { id: 'usa',       label: 'USA',        tz: 'UTC-5 (EST)',   currency: 'USD', rx: /\busa\b|\bu\.s\.?a?\.?\b|united states|america|new york|texas|california/i },
    { id: 'canada',    label: 'Canada',     tz: 'UTC-5 (EST)',   currency: 'CAD', rx: /canada|toronto|vancouver/i },
    { id: 'india',     label: 'India',      tz: 'UTC+5:30 (IST)',currency: 'INR', rx: /india|delhi|mumbai|bangalore/i },
    { id: 'bangladesh',label: 'Bangladesh', tz: 'UTC+6 (BST)',   currency: 'BDT', rx: /bangladesh|dhaka/i },
    { id: 'singapore', label: 'Singapore',  tz: 'UTC+8 (SGT)',   currency: 'SGD', rx: /singapore/i },
    { id: 'malaysia',  label: 'Malaysia',   tz: 'UTC+8 (MYT)',   currency: 'MYR', rx: /malaysia|kuala lumpur/i },
    { id: 'australia', label: 'Australia',  tz: 'UTC+10 (AEST)', currency: 'AUD', rx: /australia|sydney|melbourne/i },
    { id: 'global',    label: 'Global',     tz: 'Any timezone',  currency: '—',   rx: /global(ly)?|worldwide|international(ly)?|any (?:country|region)/i }
  ];

  const TOUCHPOINTS = [
    { id: 'email',    label: 'Email',    rx: /e[\s-]?mail/i },
    { id: 'whatsapp', label: 'WhatsApp', rx: /whats[\s-]?app|\bwa\b/i },
    { id: 'phone',    label: 'Phone',    rx: /phone|mobile|contact number|\btel\b/i },
    { id: 'website',  label: 'Website',  rx: /website|web[\s-]?page|\bsite\b/i },
    { id: 'social',   label: 'Social',   rx: /social|instagram|facebook|linkedin|telegram/i }
  ];

  const LANGS = [
    { id: 'english', label: 'English', rx: /in english|english[\s-]?medium/i },
    { id: 'urdu',    label: 'Urdu',    rx: /in urdu|urdu[\s-]?medium/i },
    { id: 'arabic',  label: 'Arabic',  rx: /in arabic|arabic[\s-]?medium/i }
  ];

  // CIE/Edexcel style syllabus codes: 0450, 0620, 9701, 4024 …
  const CODE_RX = /\b(0[1-9]\d{2}|[4-9]\d{3})\b/g;
  const TARGET_RX = /\b(\d{1,4})\s*(?:leads|contacts|results|prospects|profiles)\b/i;
  const EXCL_RX = /(?:skip|exclude|avoid|no|without|not)\s+((?:[a-z][a-z /&'-]*?)(?:ies|s|rs|es|\b)[a-z]*)/gi;

  const PRESETS = [
    { label: 'A-Level Chemistry (global)', prompt: 'Find parents, schools and educators globally seeking 1-on-1 or online A-Level Chemistry tutors, group cohorts, tuition, video courses, notes or past papers; need email or WhatsApp; skip agencies; 50 leads' },
    { label: 'IGCSE Maths — UAE & Saudi', prompt: 'Online and in-person IGCSE Mathematics (0580) tuition demand in UAE and Saudi Arabia; parents and academies; WhatsApp preferred; exclude recruiters; 40 leads' },
    { label: 'IB DP Physics cohorts', prompt: 'IB DP Physics group classes and video course buyers worldwide; English medium; need website or email; skip agencies and marketplaces' },
    { label: 'O-Level past papers (PK)', prompt: 'Students and academies in Pakistan looking for O-Level past papers, marking schemes and notes for Chemistry 5070 and Physics 5054; WhatsApp; 60 leads' }
  ];

  // ── Helpers ────────────────────────────────────────────────────────────────
  function djb2(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }

  function matchDict(text, dict) {
    const found = [];
    for (const d of dict) if (d.rx.test(text)) found.push(d.id);
    return found;
  }

  function labelOf(dict, id) {
    const hit = dict.find(d => d.id === id);
    return hit ? hit.label : id;
  }

  function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }

  // ── Plan compiler ──────────────────────────────────────────────────────────
  function compilePlan(prompt) {
    const text = String(prompt || '').trim();
    const plan = {
      raw: text,
      boards: matchDict(text, BOARDS),
      subjects: matchDict(text, SUBJECTS),
      codes: uniq((text.match(CODE_RX) || [])),
      formats: matchDict(text, FORMATS),
      regions: matchDict(text, REGIONS),
      languages: matchDict(text, LANGS),
      touchpoints: matchDict(text, TOUCHPOINTS),
      exclusions: [],
      targetCount: 50,
      createdAt: Date.now()
    };

    const tgt = text.match(TARGET_RX);
    if (tgt) plan.targetCount = Math.max(1, Math.min(2000, parseInt(tgt[1], 10)));

    let m;
    EXCL_RX.lastIndex = 0;
    while ((m = EXCL_RX.exec(text)) !== null) {
      m[1].split(/,| and | or /i).forEach(part => {
        const p = part.trim().toLowerCase();
        // Keep short, noun-like exclusions and the classic ones.
        if (p && p.length >= 3 && p.length <= 32 && !/^(the|for|with|need|want)/.test(p)) {
          plan.exclusions.push(p);
        }
      });
    }
    plan.exclusions = uniq(plan.exclusions).slice(0, 12);

    // A requirement with no explicit format means "any offering".
    if (!plan.formats.length) plan.formats = [];
    if (!plan.regions.length && /global|anywhere|any country/i.test(text)) plan.regions = ['global'];

    plan.planHash = hashPlan(plan);
    return plan;
  }

  function hashPlan(plan) {
    const basis = ['boards', 'subjects', 'codes', 'formats', 'regions', 'exclusions']
      .map(k => (plan[k] || []).slice().sort().join(','))
      .join('|');
    return djb2(basis || plan.raw || '');
  }

  function planSummary(plan) {
    const bits = [];
    if (plan.boards.length) bits.push(plan.boards.map(b => labelOf(BOARDS, b)).join('/'));
    if (plan.subjects.length) bits.push(plan.subjects.map(s => labelOf(SUBJECTS, s)).join('/'));
    if (plan.formats.length) bits.push(plan.formats.map(f => labelOf(FORMATS, f)).join('+'));
    if (plan.regions.length) bits.push(plan.regions.map(r => labelOf(REGIONS, r)).join('/'));
    return bits.join(' · ') || 'Untitled plan';
  }

  // ── Optional BYOK expansion (off by default; purely additive) ──────────────
  // Sends ONLY the prompt text to the user's own API key. Extraction, scoring
  // and storage stay 100% client-side regardless of this toggle.
  async function expandWithByok(prompt, apiKey) {
    if (!apiKey) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body: JSON.stringify({
          model: 'claude-haiku-5-5',
          max_tokens: 700,
          messages: [{
            role: 'user',
            content: 'Expand this tutoring-lead requirement into strict JSON with keys boards, subjects, codes, formats, regions, exclusions, touchpoints (arrays of short lowercase slugs) and targetCount (number). Reply with JSON only.\n\nRequirement: ' + prompt
          }]
        })
      });
      if (!res.ok) return null;
      const data = await res.json();
      const textOut = (((data || {}).content || [])[0] || {}).text || '';
      const jsonMatch = textOut.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return null;
      const parsed = JSON.parse(jsonMatch[0]);
      const safeArr = v => Array.isArray(v) ? v.map(x => String(x).toLowerCase().trim()).filter(x => x && x.length <= 40).slice(0, 20) : [];
      return {
        boards: safeArr(parsed.boards),
        subjects: safeArr(parsed.subjects),
        codes: safeArr(parsed.codes),
        formats: safeArr(parsed.formats),
        regions: safeArr(parsed.regions),
        exclusions: safeArr(parsed.exclusions),
        touchpoints: safeArr(parsed.touchpoints),
        targetCount: Number.isFinite(+parsed.targetCount) ? Math.max(1, Math.min(2000, +parsed.targetCount)) : null
      };
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function mergePlans(base, extra) {
    if (!extra) return base;
    const merged = Object.assign({}, base);
    for (const k of ['boards', 'subjects', 'codes', 'formats', 'regions', 'exclusions', 'touchpoints']) {
      merged[k] = uniq((base[k] || []).concat(extra[k] || []));
    }
    if (extra.targetCount) merged.targetCount = extra.targetCount;
    merged.planHash = hashPlan(merged);
    return merged;
  }

  // ── Auto-discovery: turn a Run Plan into search queries + URLs ─────────────
  // Server-rendered engines only (no login, no API): DuckDuckGo HTML and Bing.
  const SEARCH_ENGINES = [
    { host: 'html.duckduckgo.com', build: q => 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q) },
    { host: 'www.bing.com',        build: q => 'https://www.bing.com/search?q=' + encodeURIComponent(q) }
  ];

  // Hosts that search results are full of but that never yield scannable
  // public contacts (walled, or search engines themselves).
  const JUNK_HOSTS = [
    'google.', 'bing.com', 'duckduckgo.com', 'youtube.com', 'youtu.be',
    'wikipedia.org', 'amazon.', 'facebook.com', 'fb.com', 'instagram.com',
    'twitter.com', 'x.com', 'tiktok.com', 'pinterest.', 'linkedin.com',
    'apple.com', 'play.google', 'microsoft.com', 'quora.com'
  ];

  function isJunkHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/^www\./, '');
    return !h || JUNK_HOSTS.some(j => h === j || h.includes(j));
  }

  function isSearchHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return /(^|\.)duckduckgo\.com$|(^|\.)bing\.com$|(^|\.)google\.[a-z.]+$/.test(h);
  }

  // Decode a search-result href into the real target URL (DDG wraps results
  // in /l/?uddg=…, Google in /url?q=…); returns '' for ads and junk.
  function decodeSearchLink(href, baseHost) {
    try {
      const u = new URL(href, 'https://' + (baseHost || 'example.com') + '/');
      if (/duckduckgo\.com$/.test(u.hostname)) {
        if (u.pathname.startsWith('/y.js')) return '';              // ad
        const uddg = u.searchParams.get('uddg');
        if (uddg) return decodeSearchLink(decodeURIComponent(uddg), baseHost);
        return '';
      }
      if (/bing\.com$/.test(u.hostname)) {
        if (u.pathname.startsWith('/aclick') || u.pathname.startsWith('/ck/')) return ''; // ad/redirect
        return '';                                                   // bing-internal
      }
      if (/google\.[a-z.]+$/.test(u.hostname)) {
        const q = u.searchParams.get('q') || u.searchParams.get('url');
        if (u.pathname === '/url' && q && /^https?:\/\//.test(q)) return decodeSearchLink(q, baseHost);
        return '';
      }
      if (!/^https?:$/.test(u.protocol)) return '';
      if (isJunkHost(u.hostname)) return '';
      return u.href.split('#')[0];
    } catch (e) { return ''; }
  }

  function buildDiscoveryQueries(plan) {
    const pick = (ids, dict, n) => (ids || []).slice(0, n).map(id => labelOf(dict, id));
    const boards = plan.boards.length ? pick(plan.boards, BOARDS, 2) : [''];
    const subjects = plan.subjects.length ? pick(plan.subjects, SUBJECTS, 2) : [''];
    const regions = plan.regions.length
      ? pick(plan.regions, REGIONS, 3).filter(r => r !== 'Global')
      : [''];
    if (!regions.length) regions.push('');

    const wantsContent = (plan.formats || []).some(f => ['video-course', 'notes', 'past-papers'].includes(f));
    const wantsTutoring = !plan.formats.length || (plan.formats || []).some(f => ['1-on-1', 'online', 'group', 'academy'].includes(f));

    const intents = [];
    if (wantsTutoring) {
      intents.push('tutor needed contact whatsapp');
      intents.push('"looking for" tutor');
      intents.push('tuition academy contact email');
    }
    if (wantsContent) intents.push('notes past papers buy contact');
    if (!intents.length) intents.push('tutor contact');

    const queries = [];
    for (const r of regions) {
      for (const b of boards) {
        for (const s of subjects) {
          for (const it of intents) {
            const q = [b, s, it, r].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
            if (q && !queries.includes(q)) queries.push(q);
            if (queries.length >= 4) break;
          }
          if (queries.length >= 4) break;
        }
        if (queries.length >= 4) break;
      }
      if (queries.length >= 4) break;
    }

    const urls = [];
    queries.forEach(q => SEARCH_ENGINES.forEach(e => urls.push(e.build(q))));
    return { queries, urls: urls.slice(0, 8) };
  }

  root.EduPlanner = {
    BOARDS, SUBJECTS, FORMATS, REGIONS, TOUCHPOINTS, LANGS, PRESETS,
    compilePlan, hashPlan, planSummary, expandWithByok, mergePlans,
    labelOf, uniq, djb2,
    SEARCH_ENGINES, isJunkHost, isSearchHost, decodeSearchLink, buildDiscoveryQueries
  };
})(typeof self !== 'undefined' ? self : window);
