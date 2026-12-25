'use strict';

// Leads Sniper locale pack - v4.10.0
//
// Everything in v4.9.0 that silently assumed an English language site or a
// Western address order lives here instead, as data. Loaded by the service
// worker via importScripts and by the popup via a script tag.

(function (root) {

  // ── CONTACT WORDS ───────────────────────────────────────────────────────────
  // Used to recognise a contact or about link by its visible text or its href,
  // in any of the languages below. This is the language-agnostic path: matching
  // a link that actually exists beats guessing URLs.
  const CONTACT_WORDS = [
    // English
    'contact', 'about', 'team', 'staff', 'reach us', 'get in touch', 'enquiries', 'inquiries',
    // German
    'kontakt', 'impressum', 'ueber-uns', 'uber-uns', 'über uns', 'unternehmen',
    // Spanish
    'contacto', 'contactenos', 'contáctenos', 'quienes-somos', 'quiénes somos', 'sobre-nosotros', 'nosotros',
    // French
    'contactez', 'nous-contacter', 'a-propos', 'à propos', 'apropos', 'coordonnees', 'coordonnées',
    // Italian
    'contatti', 'contattaci', 'chi-siamo', 'chi siamo', 'azienda',
    // Portuguese
    'contato', 'contacte', 'fale-conosco', 'fale conosco', 'sobre-nos', 'sobre nós',
    // Dutch
    'over-ons', 'over ons', 'neem-contact',
    // Turkish
    'iletisim', 'iletişim', 'hakkimizda', 'hakkımızda',
    // Polish, Scandinavian, Indonesian, Malay
    'kontakt-os', 'yhteystiedot', 'hubungi', 'tentang'
  ];

  // Blind path guesses, kept short on purpose. Each one is a network request
  // against a site that probably does not have it, so the ordered list stops at
  // the highest-yield handful; the link-following step covers the rest.
  const CONTACT_PATHS = [
    '/contact', '/contact-us', '/kontakt', '/contacto',
    '/contatti', '/contato', '/iletisim', '/about',
    '/about-us', '/impressum'
  ];

  // ── EMAIL OBFUSCATION ───────────────────────────────────────────────────────
  // Words standing in for @ and . so a naive scraper misses the address.
  const AT_WORDS = ['at', 'arroba', 'arobase', 'chiocciola', 'apenstaartje', 'apestaart', 'kukac', 'snabela', 'et', 'ad'];
  const DOT_WORDS = ['dot', 'punkt', 'punto', 'point', 'ponto', 'punt', 'nokta', 'kropka', 'piste', 'prick'];

  function alt(words) {
    return words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  }

  // Case folding that also strips diacritics. Needed because Turkish dotted
  // capital I lowercases to "i" plus a combining dot in a non-Turkish locale,
  // so "İletişim" never matched the plain-ascii word list. Folding both sides
  // fixes that and makes "Über uns", "Contáctenos" and friends match too.
  function fold(s) {
    return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '');
  }

  // Built once from the word lists above, so adding a language is a data edit.
  const OBFUS_RE = new RegExp(
    '([A-Z0-9._%+-]{2,})' +
    '\\s*(?:\\[|\\(|\\{)?\\s*(?:@|\\b(?:' + alt(AT_WORDS) + ')\\b)\\s*(?:\\]|\\)|\\})?\\s*' +
    '([A-Z0-9-]{2,}(?:\\s*(?:\\[|\\()?\\s*(?:\\.|\\b(?:' + alt(DOT_WORDS) + ')\\b)\\s*(?:\\]|\\))?\\s*[A-Z0-9-]{2,})+)',
    'gi'
  );

  const DOT_SPLIT_RE = new RegExp(
    '\\s*(?:\\[|\\()?\\s*(?:\\.|\\b(?:' + alt(DOT_WORDS) + ')\\b)\\s*(?:\\]|\\))?\\s*',
    'gi'
  );

  // ── COUNTRIES ───────────────────────────────────────────────────────────────
  // Dial codes plus national trunk prefix, for turning a locally written phone
  // number into E.164. Name aliases let a country be recognised inside a
  // free-text address.
  const COUNTRIES = [
    { iso: 'PK', dial: '92',  trunk: '0', names: ['pakistan'] },
    { iso: 'IN', dial: '91',  trunk: '0', names: ['india'] },
    { iso: 'AE', dial: '971', trunk: '0', names: ['united arab emirates', 'uae', 'dubai', 'abu dhabi'] },
    { iso: 'SA', dial: '966', trunk: '0', names: ['saudi arabia', 'ksa'] },
    { iso: 'QA', dial: '974', trunk: '',  names: ['qatar'] },
    { iso: 'KW', dial: '965', trunk: '',  names: ['kuwait'] },
    { iso: 'BH', dial: '973', trunk: '',  names: ['bahrain'] },
    { iso: 'OM', dial: '968', trunk: '',  names: ['oman'] },
    { iso: 'US', dial: '1',   trunk: '1', names: ['united states', 'usa', 'u.s.a', 'u.s.'] },
    { iso: 'CA', dial: '1',   trunk: '1', names: ['canada'] },
    { iso: 'GB', dial: '44',  trunk: '0', names: ['united kingdom', 'uk', 'england', 'scotland', 'wales', 'great britain'] },
    { iso: 'IE', dial: '353', trunk: '0', names: ['ireland'] },
    { iso: 'DE', dial: '49',  trunk: '0', names: ['germany', 'deutschland'] },
    { iso: 'FR', dial: '33',  trunk: '0', names: ['france'] },
    { iso: 'ES', dial: '34',  trunk: '',  names: ['spain', 'espana', 'españa'] },
    { iso: 'IT', dial: '39',  trunk: '',  names: ['italy', 'italia'] },
    { iso: 'NL', dial: '31',  trunk: '0', names: ['netherlands', 'holland', 'nederland'] },
    { iso: 'BE', dial: '32',  trunk: '0', names: ['belgium'] },
    { iso: 'PT', dial: '351', trunk: '',  names: ['portugal'] },
    { iso: 'PL', dial: '48',  trunk: '',  names: ['poland', 'polska'] },
    { iso: 'TR', dial: '90',  trunk: '0', names: ['turkey', 'turkiye', 'türkiye'] },
    { iso: 'EG', dial: '20',  trunk: '0', names: ['egypt'] },
    { iso: 'ZA', dial: '27',  trunk: '0', names: ['south africa'] },
    { iso: 'NG', dial: '234', trunk: '0', names: ['nigeria'] },
    { iso: 'KE', dial: '254', trunk: '0', names: ['kenya'] },
    { iso: 'AU', dial: '61',  trunk: '0', names: ['australia'] },
    { iso: 'NZ', dial: '64',  trunk: '0', names: ['new zealand'] },
    { iso: 'SG', dial: '65',  trunk: '',  names: ['singapore'] },
    { iso: 'MY', dial: '60',  trunk: '0', names: ['malaysia'] },
    { iso: 'ID', dial: '62',  trunk: '0', names: ['indonesia'] },
    { iso: 'PH', dial: '63',  trunk: '0', names: ['philippines'] },
    { iso: 'TH', dial: '66',  trunk: '0', names: ['thailand'] },
    { iso: 'VN', dial: '84',  trunk: '0', names: ['vietnam'] },
    { iso: 'BD', dial: '880', trunk: '0', names: ['bangladesh'] },
    { iso: 'LK', dial: '94',  trunk: '0', names: ['sri lanka'] },
    { iso: 'CN', dial: '86',  trunk: '0', names: ['china'] },
    { iso: 'JP', dial: '81',  trunk: '0', names: ['japan'] },
    { iso: 'KR', dial: '82',  trunk: '0', names: ['south korea', 'korea'] },
    { iso: 'BR', dial: '55',  trunk: '0', names: ['brazil', 'brasil'] },
    { iso: 'MX', dial: '52',  trunk: '',  names: ['mexico', 'méxico'] },
    { iso: 'AR', dial: '54',  trunk: '0', names: ['argentina'] },
    { iso: 'RU', dial: '7',   trunk: '8', names: ['russia'] }
  ];

  const COUNTRY_BY_ISO = {};
  COUNTRIES.forEach(c => { COUNTRY_BY_ISO[c.iso] = c; });

  // Country names stripped from an address before the locality is read.
  function countryFromText(text) {
    const t = ' ' + String(text || '').toLowerCase().replace(/[.,]/g, ' ') + ' ';
    let best = null;
    COUNTRIES.forEach(c => {
      c.names.forEach(n => {
        if (t.indexOf(' ' + n + ' ') !== -1) {
          if (!best || n.length > best.len) best = { iso: c.iso, len: n.length };
        }
      });
    });
    return best ? best.iso : '';
  }

  // ── LOCALITY ────────────────────────────────────────────────────────────────
  // v4.9.0 took the last comma segment, which is the city only where addresses
  // run smallest to largest AND the country is omitted. The keyword already
  // carries the city ("bin store in Lahore"), so that is used first and the
  // address is only a fallback.
  const POSTCODE_ONLY_RE = /^[\dA-Z\s-]{3,10}$/i;

  function localityFromKeyword(keyword) {
    const parts = String(keyword || '').split(/\s+in\s+/i);
    if (parts.length < 2) return '';
    return parts.slice(1).join(' in ').trim();
  }

  function localityFromAddress(address) {
    let segs = String(address || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!segs.length) return '';

    // drop a trailing country name
    if (segs.length > 1 && countryFromText(segs[segs.length - 1])) segs.pop();
    // drop trailing segments that are only a postcode
    while (segs.length > 1 && POSTCODE_ONLY_RE.test(segs[segs.length - 1]) && /\d/.test(segs[segs.length - 1])) {
      segs.pop();
    }
    if (!segs.length) return '';

    const last = segs[segs.length - 1];
    return last.replace(/\b[\dA-Z]{2,4}[\s-]?\d{3,4}\b/gi, '').replace(/\s{2,}/g, ' ').trim();
  }

  function localityFor(lead) {
    const fromKw = localityFromKeyword(lead && lead.keyword);
    if (fromKw) return fromKw;
    return localityFromAddress(lead && lead.address);
  }

  // ── PHONE ───────────────────────────────────────────────────────────────────
  // Not a libphonenumber replacement, and it does not claim to validate. It
  // turns the common written forms into E.164 so a column is dialable and a
  // wa.me link can be built; anything it cannot resolve is left empty rather
  // than guessed.
  function toE164(raw, iso) {
    let s = String(raw || '').trim();
    if (!s) return '';
    const hasPlus = /^\s*\+/.test(s);
    s = s.replace(/[^\d]/g, '');
    if (!s) return '';

    if (hasPlus) return s.length >= 7 && s.length <= 15 ? '+' + s : '';

    if (/^00\d{7,}/.test(s)) {
      const t = s.slice(2);
      return t.length >= 7 && t.length <= 15 ? '+' + t : '';
    }

    const c = COUNTRY_BY_ISO[iso];
    if (!c) return '';

    // already carries the country code without a plus
    if (s.indexOf(c.dial) === 0 && s.length >= c.dial.length + 6) {
      return s.length <= 15 ? '+' + s : '';
    }
    // national format with a trunk prefix
    if (c.trunk && s.indexOf(c.trunk) === 0) s = s.slice(c.trunk.length);
    if (s.length < 6 || s.length > 13) return '';
    const out = c.dial + s;
    return out.length <= 15 ? '+' + out : '';
  }

  function countryForLead(lead, defaultIso) {
    const fromAddr = countryFromText((lead && lead.address) || '');
    if (fromAddr) return fromAddr;
    const fromKw = countryFromText((lead && lead.keyword) || '');
    if (fromKw) return fromKw;
    return defaultIso || '';
  }

  const CONTACT_WORDS_FOLDED = [...new Set(CONTACT_WORDS.map(fold))];

  root.LSI18N = {
    CONTACT_WORDS, CONTACT_WORDS_FOLDED, CONTACT_PATHS, AT_WORDS, DOT_WORDS, fold,
    OBFUS_RE, DOT_SPLIT_RE,
    COUNTRIES, COUNTRY_BY_ISO,
    countryFromText, countryForLead,
    localityFromKeyword, localityFromAddress, localityFor,
    toE164
  };

})(typeof self !== 'undefined' ? self : window);
