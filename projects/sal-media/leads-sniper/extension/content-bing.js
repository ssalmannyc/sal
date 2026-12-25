// Leads Sniper - Bing Maps Content Script
// Runs inside bing.com/maps and scrapes the listings panel.
// Primary strategy: Bing embeds structured JSON on each listing anchor in a
// data-entity attribute; we parse that instead of brittle CSS text scraping.
// A DOM fallback covers layouts where data-entity is absent.

(function () {
  'use strict';

  if (window.__lsBingInjected) return;
  window.__lsBingInjected = true;

  let scraping = false;
  let scrollTimer = null;
  let scrapedKeys = new Set();
  let scrollAttempts = 0;
  let noNewStreak = 0;
  let scrollInterval = 1400;
  const SPEED_MAP = { slow: 2200, fast: 1400, ultra: 800 };
  const NO_NEW_LIMIT = 10;    // Bing lists are shorter than Google's; stop sooner
  const SAFETY_TICKS = 300;

  // ── SELECTORS ─────────────────────────────────────────────────────────────
  // [4.9.0] Overridable from the worker's selector config, same as Google.
  const DEFAULT_SEL = {
    cards: ['a[data-entity]', '[data-entity]'],
    cardsFallback: ['.listings-item', '.taskItem', '.b_scard'],
    name: ['h2', '.lc_content h2', '[class*="title" i] b', '.b_dataList b', 'b'],
    scrollable: ['.taskView', '.overlay-taskpane', '.slideContainer']
  };
  let SEL = DEFAULT_SEL;

  function applySelectors(incoming) {
    if (!incoming || typeof incoming !== 'object') { SEL = DEFAULT_SEL; return; }
    const out = {};
    Object.keys(DEFAULT_SEL).forEach(k => {
      const v = incoming[k];
      const okArr = Array.isArray(v) && v.length && v.every(x => typeof x === 'string');
      const okStr = typeof v === 'string' && v.length;
      out[k] = (okArr || okStr) ? v : DEFAULT_SEL[k];
    });
    SEL = out;
  }

  function sel(list) {
    return Array.isArray(list) ? list.join(', ') : String(list || '');
  }

  // ── BLOCK DETECTION ───────────────────────────────────────────────────────
  const BLOCK_RE = /unusual traffic|not a robot|verify you are (?:a )?human|are you human|access denied/i;

  function looksBlockedPage() {
    try {
      if (document.querySelector('iframe[src*="captcha"], #captcha, form#captcha-form')) return true;
      const t = document.body ? (document.body.innerText || '').slice(0, 2500) : '';
      return BLOCK_RE.test(t);
    } catch (e) {
      return false;
    }
  }

  // After the extension reloads, this orphaned script's chrome.runtime calls
  // throw "Extension context invalidated"; a bare call inside the scroll
  // timer would kill the whole interval tick.
  function safeSend(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (e) {}
  }

  function reportBlocked() {
    safeSend({ type: 'BLOCK_DETECTED', source: 'bing' });
  }

  // ── CARDS ─────────────────────────────────────────────────────────────────
  function getListingCards() {
    // data-entity anchors are the canonical Bing Maps listing elements
    const withEntity = document.querySelectorAll(sel(SEL.cards));
    if (withEntity.length > 0) return withEntity;
    // fallback: task-pane list items
    return document.querySelectorAll(sel(SEL.cardsFallback));
  }

  // ── EXTRACT ───────────────────────────────────────────────────────────────
  function cleanStr(s) {
    return (s === null || s === undefined) ? '' : String(s).replace(/\s+/g, ' ').trim();
  }

  // Parse the data-entity JSON blob: {"entity":{"title":...,"address":...}}
  function parseEntityJson(raw) {
    try {
      const j = JSON.parse(raw);
      const e = j.entity || j;
      const name = cleanStr(e.title || e.name);
      if (!name || name.length < 2) return null;
      let rating = null;
      if (e.rating !== undefined && e.rating !== null && e.rating !== '') {
        rating = parseFloat(String(e.rating).replace(',', '.'));
        if (isNaN(rating) || rating < 0 || rating > 5) rating = null;
      }
      let reviews = 0;
      if (e.reviewCount !== undefined && e.reviewCount !== null) {
        reviews = parseInt(String(e.reviewCount).replace(/[^\d]/g, ''), 10) || 0;
      }
      // Website: prefer explicit website fields; e.url is sometimes the
      // business site and sometimes a bing.com entity link, so filter it.
      let website = cleanStr(e.website || e.webSite);
      if (!website && e.url && /^https?:/i.test(e.url) && !/bing\.com/i.test(e.url)) {
        website = cleanStr(e.url);
      }
      return {
        name,
        rating,
        reviews,
        category: cleanStr(e.primaryCategoryName || e.categoryName || e.category),
        address: cleanStr(e.address),
        phone: cleanStr(e.phone),
        status: '',
        open: undefined,
        website,
        mapsUrl: cleanStr(e.entityUrl || '') || window.location.href,
        source: 'bing'
      };
    } catch (err) {
      return null;
    }
  }

  // DOM fallback when no data-entity JSON exists on the card
  function parseDomCard(card) {
    const nameEl = card.querySelector(sel(SEL.name));
    const name = nameEl ? cleanStr(nameEl.textContent) : '';
    if (!name || name.length < 2) return null;
    const text = cleanStr(card.textContent);
    const phoneM = text.match(/\+?\(?\d[\d\s\-().]{6,}\d\)?/);
    const ratingM = text.match(/([0-5](?:[.,]\d)?)\s*(?:stars?|\/\s*5|·)/i);
    return {
      name,
      rating: ratingM ? parseFloat(ratingM[1].replace(',', '.')) : null,
      reviews: 0,
      category: '',
      address: '',
      phone: phoneM ? cleanStr(phoneM[0]) : '',
      status: '',
      open: undefined,
      website: '',
      mapsUrl: window.location.href,
      source: 'bing'
    };
  }

  function extractFromCard(card) {
    try {
      const raw = card.getAttribute ? card.getAttribute('data-entity') : null;
      const lead = raw ? (parseEntityJson(raw) || parseDomCard(card)) : parseDomCard(card);
      if (!lead) return null;
      const key = lead.name + '|' + (lead.address || '');
      if (scrapedKeys.has(key)) return null;
      return lead;
    } catch (e) {
      return null;
    }
  }

  // ── SCRAPE PASS ───────────────────────────────────────────────────────────
  function scrapeVisibleCards() {
    const cards = getListingCards();
    const newLeads = [];
    cards.forEach(card => {
      const data = extractFromCard(card);
      if (data && data.name) {
        scrapedKeys.add(data.name + '|' + (data.address || ''));
        newLeads.push(data);
      }
    });
    if (newLeads.length > 0) {
      safeSend({ type: 'NEW_LEADS', leads: newLeads });
    }
    return newLeads.length;
  }

  // ── SCROLL ────────────────────────────────────────────────────────────────
  function findScrollable() {
    const cards = getListingCards();
    let el = cards.length ? cards[0].parentElement : null;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 40) return el;
      el = el.parentElement;
    }
    return document.querySelector(sel(SEL.scrollable)) || null;
  }

  function scrollPanel() {
    const panel = findScrollable();
    if (panel) panel.scrollBy({ top: 900, behavior: 'auto' });
    else window.scrollBy({ top: 900, behavior: 'auto' });
  }

  // ── START / STOP ──────────────────────────────────────────────────────────
  function startScraping(speed, selectors) {
    // A stale true flag (e.g. after a soft navigation that never delivered
    // STOP_SCRAPING) used to make this bail out and silently stall the whole
    // keyword queue. Restart cleanly instead.
    if (scraping) {
      scraping = false;
      clearInterval(scrollTimer);
    }
    applySelectors(selectors);
    if (looksBlockedPage()) { reportBlocked(); return; }

    scraping = true;
    scrapedKeys.clear();
    scrollAttempts = 0;
    noNewStreak = 0;
    scrollInterval = SPEED_MAP[speed] || 1400;

    safeSend({ type: 'SCRAPING_STARTED' });
    scrapeVisibleCards();

    scrollTimer = setInterval(() => {
      if (!scraping) { clearInterval(scrollTimer); return; }
      if (looksBlockedPage()) {
        scraping = false;
        clearInterval(scrollTimer);
        reportBlocked();
        return;
      }
      const found = scrapeVisibleCards();
      noNewStreak = found > 0 ? 0 : noNewStreak + 1;
      scrollPanel();
      scrollAttempts++;
      if (noNewStreak >= NO_NEW_LIMIT || scrollAttempts >= SAFETY_TICKS) {
        stopScraping();
      }
    }, scrollInterval);
  }

  function stopScraping() {
    scraping = false;
    clearInterval(scrollTimer);
    safeSend({ type: 'SCRAPING_STOPPED', total: scrapedKeys.size });
  }

  // ── MESSAGES ──────────────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'START_SCRAPING') {
      startScraping(msg.speed, msg.selectors);
      sendResponse({ ok: true });
    }
    if (msg.type === 'STOP_SCRAPING') {
      stopScraping();
      sendResponse({ ok: true });
    }
    if (msg.type === 'PING') {
      sendResponse({ ready: true, scraping });
    }
    return true;
  });

})();
