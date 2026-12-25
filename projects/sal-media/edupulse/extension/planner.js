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

  // city: the query term parents actually write; classifieds: where "tutor
  // wanted" posts live in that region.
  const REGIONS = [
    { id: 'pakistan',  label: 'Pakistan',   tz: 'UTC+5 (PKT)',   currency: 'PKR', city: 'Karachi', classifieds: 'olx.com.pk',     rx: /pakistan|karachi|lahore|islamabad|rawalpindi/i },
    { id: 'uae',       label: 'UAE',        tz: 'UTC+4 (GST)',   currency: 'AED', city: 'Dubai',          classifieds: 'dubizzle.com',   rx: /\buae\b|dubai|abu dhabi|sharjah|emirates/i },
    { id: 'saudi',     label: 'Saudi Arabia', tz: 'UTC+3 (AST)', currency: 'SAR', city: 'Riyadh',  classifieds: 'expatriates.com',rx: /saudi|riyadh|jeddah|\bksa\b/i },
    { id: 'qatar',     label: 'Qatar',      tz: 'UTC+3 (AST)',   currency: 'QAR', city: 'Doha',           classifieds: 'qatarliving.com',rx: /qatar|doha/i },
    { id: 'uk',        label: 'UK',         tz: 'UTC+0 (GMT)',   currency: 'GBP', city: 'London',         classifieds: 'gumtree.com',    rx: /\buk\b|united kingdom|london|britain|england/i },
    { id: 'usa',       label: 'USA',        tz: 'UTC-5 (EST)',   currency: 'USD', city: '',               classifieds: 'craigslist.org', rx: /\busa\b|\bu\.s\.?a?\.?\b|united states|america|new york|texas|california/i },
    { id: 'canada',    label: 'Canada',     tz: 'UTC-5 (EST)',   currency: 'CAD', city: 'Toronto',        classifieds: 'kijiji.ca',      rx: /canada|toronto|vancouver/i },
    { id: 'india',     label: 'India',      tz: 'UTC+5:30 (IST)',currency: 'INR', city: 'Delhi',   classifieds: 'olx.in',         rx: /india|delhi|mumbai|bangalore/i },
    { id: 'bangladesh',label: 'Bangladesh', tz: 'UTC+6 (BST)',   currency: 'BDT', city: 'Dhaka',          classifieds: 'bikroy.com',     rx: /bangladesh|dhaka/i },
    { id: 'singapore', label: 'Singapore',  tz: 'UTC+8 (SGT)',   currency: 'SGD', city: 'Singapore',      classifieds: 'locanto.sg',     rx: /singapore/i },
    { id: 'malaysia',  label: 'Malaysia',   tz: 'UTC+8 (MYT)',   currency: 'MYR', city: 'Kuala Lumpur',   classifieds: 'mudah.my',       rx: /malaysia|kuala lumpur/i },
    { id: 'australia', label: 'Australia',  tz: 'UTC+10 (AEST)', currency: 'AUD', city: 'Sydney',         classifieds: 'gumtree.com.au', rx: /australia|sydney|melbourne/i },
    { id: 'global',    label: 'Global',     tz: 'Any timezone',  currency: '—',   city: '',               classifieds: 'locanto.com',    rx: /global(ly)?|worldwide|international(ly)?|any (?:country|region)/i }
  ];

  // Who the user wants to reach. "parents" switches the run to request mode:
  // only individual "tutor wanted" posts are kept, never tutoring businesses.
  const AUDIENCES = [
    { id: 'parents', label: 'Parents requesting a tutor', rx: /\bparents?\b|\bfamil(?:y|ies)\b|\bmums?\b|\bmoms?\b|\bmothers?\b|\bfathers?\b|\bguardians?\b|\bkids?\b|\bchild(?:ren)?\b|\bstudents?\b|\bpupils?\b/i },
    { id: 'schools', label: 'Schools & academies hiring', rx: /\bschools?\b|\bacadem(?:y|ies)\b|\binstitutes?\b/i }
  ];
  const DEMAND_PROMPT_RX = /\bdemand\b|\bbuyers?\b|(?:looking for|seeking|searching for|needing|in need of|who needs?|wants?)\b.{0,80}\b(?:tutor|teacher|tuition|class|lesson|course|notes|papers?)/i;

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

    plan.audience = audienceOf(text);
    plan.planHash = hashPlan(plan);
    return plan;
  }

  function audienceOf(text) {
    const found = matchDict(text, AUDIENCES);
    if (!found.length && DEMAND_PROMPT_RX.test(text)) found.push('parents');
    return found;
  }

  // Plans saved by versions before 1.2.0 have no audience; derive it from the
  // stored prompt so a restored draft or checkpoint runs in the right mode.
  function normalizePlan(plan) {
    if (!plan) return plan;
    if (!Array.isArray(plan.audience)) {
      plan.audience = audienceOf(plan.raw || '');
      plan.planHash = hashPlan(plan);
    }
    return plan;
  }

  function isRequestMode(plan) {
    return !!(plan && (plan.audience || []).includes('parents'));
  }

  // ── Request classifier ─────────────────────────────────────────────────────
  // Decides whether one block of text is somebody asking for a tutor, and who
  // is asking. Returns { kind, who }:
  //   kind 'request' | 'supply' (business/tutor advert, article, testimonial)
  //        | 'job' (school or company vacancy) | 'none'
  //   who  'parent' | 'minor' | 'school' | 'unclear'
  const TEACH = '(?:tutors?|teachers?|tuitions?|tutoring|coach|instructor)';
  const CONTENT = '(?:notes|past[\\s-]?papers?|mark(?:ing)? (?:schemes?|guides?)|(?:video|recorded|online) (?:courses?|lectures?))';
  const ASK = '(?:need(?:s|ed|ing)?|requires?|required|want(?:s|ed)?|looking (?:for|to (?:hire|find))|searching for|seeking|in (?:search|need) of|recommend(?:ations?)?|suggest(?:ions?)?|(?:any(?:one|body)|somebody|someone) (?:know|knows|have|has|here))';
  const wantRx = obj => new RegExp('\\b' + ASK + '\\b[^.!?\\n]{0,90}\\b' + obj + '\\b|\\b' + obj + '\\b[^.!?\\n]{0,40}\\b(?:needed|required|wanted|recommendations?)\\b', 'i');
  const WANT_TEACH_RX = wantRx(TEACH);
  const WANT_CONTENT_RX = wantRx(CONTENT);

  const SUPPLY_RX = new RegExp([
    '\\bwe (?:offer|provide|have|are (?:a|an|the)|speciali[sz]e|help)\\b',
    '\\bour (?:tutors?|teachers?|students|classes|courses|academy|cent(?:er|re)|team|expert|qualified|experienced|private|online)\\b',
    '\\b(?:book|get|claim|schedule|try) (?:a|your|my)?\\s*(?:free )?(?:trial|demo|class|lesson|session|consultation)\\b',
    '\\b(?:find|browse|compare|meet|hire|choose) (?:a|an|the|your|our|from)?\\s*(?:best|top|perfect|right|qualified|private|online|verified|expert|local)*\\s*(?:\\w+ ){0,2}(?:tutors?|teachers?)\\b',
    '\\b(?:best|top|verified|expert|qualified) (?:\\w+ ){0,3}tutors (?:in|for|near)\\b',
    '\\btutors? (?:available|near you)\\b',
    '\\b(?:i am|i\'m|im) (?:a|an) (?:\\w+[ -]){0,4}(?:tutor|teacher|instructor)\\b',
    '\\bi (?:teach|tutor|offer|provide|have been teaching)\\b',
    '\\byears(?:\\W?s?)? (?:of )?(?:teaching )?experience\\b[^.]{0,40}\\b(?:teaching|tutoring|as a)\\b',
    '\\blooking for (?:new |more |serious )?students\\b|\\bbecome a tutor\\b|\\b(?:enrol|enroll|join) (?:now|today|our|us)\\b',
    '\\b(?:are|if|when|whether|do|does) (?:you|your)\\b[^.!\\n]{0,60}\\b(?:need|want|looking|seeking|searching)',
    '\\byour (?:child|son|daughter|kids?|teen|children)\\b',
    '\\bparents? (?:who are |are |often |usually )?(?:looking|seeking|searching)\\b',
    '\\b(?:was|were|had been) (?:looking|searching|seeking)\\b|\\bhighly recommend\\b|\\bthanks to\\b'
  ].join('|'), 'i');
  // "Looking for a chemistry tutor?" is an advert headline unless it is
  // clearly addressed to other people ("can anyone recommend…?").
  const ADVERT_QUESTION_RX = new RegExp('^\\W*(?:looking for|need|searching for|want|seeking)\\b[^.!?\\n]{0,90}\\b' + TEACH + '\\b[^.!?\\n]{0,40}\\?', 'im');
  const JOB_RX = /\b(?:cv|resume|salary|vacanc(?:y|ies)|full[\s-]?time|apply (?:now|today|online)|job description|our school|the school|visa provided|teaching licen[cs]e|qts|pgce)\b/i;
  const PARENT_RX = /\b(?:my|our)\s+(?:[\w-]+\s+){0,4}?(?:son|daughter|child|children|kids?|boy|girl|twins|teenager|ward)\b|\bas a (?:parent|mum|mom|mother|father|dad)\b|\b(?:mum|mom|mother|father|dad|parent|guardian) of\b/i;
  const MINOR_RX = /\b(?:i am|i'm|im)\s+(?:(?:a|an|in|currently|doing|only|taking|giving)\s+)*(?:1[0-7]\b|(?:o|a|as|a2)[\s-]?levels?\b|i?gcse|year\s*\d|grade\s*\d|class\s*\d|(?:\w+\s+){0,2}student\b)|\bmy (?:(?:o|a|as)[\s-]?levels?|i?gcses?|exams?|mocks?|school|parents?|mum|mom|dad)\b|\b(?:1[0-7])\s*(?:m|f|yo|y\/o)\b/i;
  const MINOR_AGE_RX = /\b(?:i am|i'm|im)\s+(?:only\s+)?1[0-7]\b/i;

  function classifyRequest(text, plan) {
    const t = String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/[ \t]+/g, ' ');
    const formats = (plan && plan.formats) || [];
    const contentToo = formats.some(f => ['video-course', 'notes', 'past-papers'].includes(f));
    if (!WANT_TEACH_RX.test(t) && !(contentToo && WANT_CONTENT_RX.test(t))) {
      return { kind: SUPPLY_RX.test(t) ? 'supply' : 'none', who: 'unclear' };
    }
    if (SUPPLY_RX.test(t) || ADVERT_QUESTION_RX.test(t)) return { kind: 'supply', who: 'unclear' };
    if (JOB_RX.test(t)) return { kind: 'job', who: 'school' };
    if (MINOR_AGE_RX.test(t)) return { kind: 'request', who: 'minor' };
    if (PARENT_RX.test(t)) return { kind: 'request', who: 'parent' };
    if (MINOR_RX.test(t)) return { kind: 'request', who: 'minor' };
    return { kind: 'request', who: 'unclear' };
  }

  // Strip a child's name, age and school from text before it is stored.
  function redactChild(text) {
    return String(text || '')
      .replace(/\b((?:[Mm]y|[Oo]ur)\s+(?:[\w-]+\s+){0,3}?(?:son|daughter|child|kid|boy|girl)),?\s+(?:named\s+|called\s+)?[A-Z][a-z]+\b/g, '$1')
      .replace(/\b(?:aged?\s*)?\d{1,2}[\s-]*(?:years?|yrs?)[\s-]*old\b|\baged?\s*:?\s*\d{1,2}\b|\b\d{1,2}\s*(?:yo|y\/o)\b/gi, '[age removed]')
      .replace(/\b(?:at|attends|goes to|studying at|studies at)\s+(?:[A-Z][\w'.-]*\s+){1,5}(?:School|College|Academy|Grammar)\b/g, '[school removed]');
  }

  function looksLikeMinor(text) {
    const t = String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ');
    return MINOR_AGE_RX.test(t) || (!PARENT_RX.test(t) && MINOR_RX.test(t));
  }
  function mentionsOwnChild(text) { return PARENT_RX.test(String(text || '').replace(/\s+/g, ' ')); }

  // Hide emails and phone numbers in text whose author may not be an adult.
  function maskContacts(text) {
    return String(text || '')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}/g, '[contact hidden]')
      .replace(/[A-Za-z0-9._%+-]+\s*[\[(]\s*at\s*[\])]\s*[A-Za-z0-9-]+\s*[\[(]\s*dot\s*[\])]\s*[A-Za-z]{2,24}/gi, '[contact hidden]')
      .replace(/(?:\+|\b)\d[\d\s().-]{6,17}\d\b/g, '[contact hidden]');
  }

  // Age in days from "3 days ago" style text; null when there is no date.
  function ageDays(text) {
    const m = String(text || '').match(/\b(\d{1,3}|an?|one)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|years?|yrs?)\.?\s+ago\b/i);
    if (m) {
      const n = /^\d/.test(m[1]) ? +m[1] : 1;
      const u = m[2].toLowerCase();
      return Math.round(n * (/^(mi|h)/.test(u) ? 0 : /^d/.test(u) ? 1 : /^w/.test(u) ? 7 : /^mo/.test(u) ? 30 : 365));
    }
    return /\byesterday\b/i.test(text) ? 1 : null;
  }

  function hashPlan(plan) {
    const basis = ['boards', 'subjects', 'codes', 'formats', 'regions', 'exclusions', 'audience']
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
    'youtube.com', 'youtu.be', 'wikipedia.org', 'facebook.com', 'fb.com',
    'instagram.com', 'twitter.com', 'x.com', 'tiktok.com', 'linkedin.com',
    'apple.com', 'microsoft.com', 'quora.com', 'bing.com', 'duckduckgo.com'
  ];
  const JUNK_BRANDS = /(^|\.)(?:google|amazon|pinterest)\.[a-z.]{2,6}$/;

  // Tutoring marketplaces and course sellers: competitors, never parents.
  const SUPPLY_HOSTS = [
    'preply.com', 'superprof.com', 'superprof.ae', 'superprof.co.uk', 'superprof.co.in', 'italki.com',
    'wyzant.com', 'tutor.com', 'varsitytutors.com', 'mytutor.co.uk', 'tutorful.co.uk', 'tutorhunt.com',
    'chegg.com', 'cuemath.com', 'vedantu.com', 'byjus.com', 'udemy.com', 'coursera.org',
    'khanacademy.org', 'savemyexams.com', 'brighterly.com', 'apprentus.com', 'apprentus.ae'
  ];

  const hostIn = (hostname, list) => {
    const h = String(hostname || '').toLowerCase().replace(/^www\./, '');
    return list.some(j => h === j || h.endsWith('.' + j));
  };
  function isJunkHost(hostname) {
    return !hostname || hostIn(hostname, JUNK_HOSTS) || JUNK_BRANDS.test(String(hostname).toLowerCase());
  }
  function isSupplyHost(hostname) { return hostIn(hostname, SUPPLY_HOSTS); }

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
        if (uddg) return decodeSearchLink(uddg, baseHost);
        return '';
      }
      if (/bing\.com$/.test(u.hostname)) {
        // Organic results are wrapped as /ck/a?…&u=a1<base64url>; /aclick is an ad.
        const wrapped = u.pathname.startsWith('/ck/') && u.searchParams.get('u');
        if (wrapped && wrapped.startsWith('a1')) {
          const target = atob(wrapped.slice(2).replace(/-/g, '+').replace(/_/g, '/'));
          if (/^https?:\/\//.test(target)) return decodeSearchLink(target, baseHost);
        }
        return '';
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

  // Queries written the way a parent writes, plus site: searches of the places
  // such posts live. Results are limited to the past year where supported.
  function buildRequestQueries(plan) {
    const subject = plan.subjects.length ? labelOf(SUBJECTS, plan.subjects[0]) : '';
    const second = plan.subjects[1] ? labelOf(SUBJECTS, plan.subjects[1]) : '';
    const board = plan.boards.length ? labelOf(BOARDS, plan.boards[0]) : '';
    const regions = REGIONS.filter(r => r.id !== 'global' && (plan.regions || []).includes(r.id)).slice(0, 3);
    if (!regions.length) regions.push({ id: 'global', label: '', city: '', classifieds: '' });
    const formats = plan.formats || [];
    const content = ['past-papers', 'notes', 'video-course'].filter(f => formats.includes(f)).map(f => labelOf(FORMATS, f).toLowerCase());
    const tutoring = !content.length || formats.some(f => ['1-on-1', 'online', 'group', 'academy'].includes(f));
    const thing = tutoring ? 'tutor' : content[0];
    const perRegion = regions.map(r => {
      const named = (String(plan.raw || '').match(r.rx || /$^/) || [''])[0];
      const place = named || r.label;
      return [
        '"looking for" ' + subject + ' ' + thing + ' "my son" OR "my daughter" ' + place,
        board + ' ' + subject + (tutoring ? ' "tutor needed" ' : ' need ' + thing + ' ') + place,
        'site:reddit.com ' + subject + ' ' + thing + ' recommend ' + (r.city || place),
        tutoring ? 'site:teacheron.com ' + subject + ' tutor needed ' + place : '',
        r.classifieds ? 'site:' + r.classifieds + ' ' + subject + ' ' + thing + ' wanted' : '',
        tutoring && content.length ? 'anyone have ' + board + ' ' + subject + ' ' + content[0] + ' ' + place
          : second ? '"looking for" ' + second + ' ' + thing + ' "my child" ' + place : ''
      ];
    });
    const queries = [];
    for (let i = 0; i < 6; i++) {
      perRegion.forEach(list => {
        const q = (list[i] || '').replace(/\s+/g, ' ').trim();
        if (q && queries.length < 6 && !queries.includes(q)) queries.push(q);
      });
    }
    const urls = [];
    queries.forEach(q => {
      urls.push(SEARCH_ENGINES[0].build(q) + '&df=y');
      urls.push(SEARCH_ENGINES[1].build(q));
    });
    return { queries, urls };
  }

  function buildDiscoveryQueries(plan) {
    if (isRequestMode(plan)) return buildRequestQueries(plan);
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
    labelOf, uniq, djb2, AUDIENCES, normalizePlan, isRequestMode,
    classifyRequest, redactChild, maskContacts, looksLikeMinor, mentionsOwnChild, ageDays, isSupplyHost,
    SEARCH_ENGINES, isJunkHost, isSearchHost, decodeSearchLink, buildDiscoveryQueries
  };
})(typeof self !== 'undefined' ? self : window);
