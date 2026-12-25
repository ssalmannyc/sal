// Leads Sniper - Content Script
// Runs directly inside the Google Maps tab and does real DOM scraping

(function () {
  'use strict';

  // Guard: executeScript can inject this file a second time into the same tab;
  // without this, duplicate listeners double-fire every scrape message.
  if (window.__lsGoogleInjected) return;
  window.__lsGoogleInjected = true;

  let scraping = false;
  let scrollTimer = null;
  let scrapedNames = new Set();
  let scrollAttempts = 0;
  let noNewStreak = 0;
  let scrollInterval = 1200;
  const SPEED_MAP = { slow: 2000, fast: 1200, ultra: 700 };
  const NO_NEW_LIMIT = 20;        // stop only after 20 consecutive scrolls yield nothing new
  const SAFETY_TICKS = 1000;      // runaway guard only (~12-33 min per keyword), not a practical limit

  // ── SELECTORS (Google Maps DOM) ───────────────────────────────────────────
  // [4.9.0] Defaults live here, but the worker may hand down a replacement set
  // loaded from a hosted JSON file. Google changes this markup without warning
  // and a selector refresh should not require shipping a new extension build.
  const DEFAULT_SEL = {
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

  function queryFirst(root, list) {
    const s = sel(list);
    return s ? (root || document).querySelector(s) : null;
  }

  // ── BLOCK DETECTION ───────────────────────────────────────────────────────
  // [4.9.0] A Google interstitial used to look exactly like a finished run:
  // zero cards, no error, onward to the next keyword. Now it stops the queue
  // and says so.
  const BLOCK_RE = /unusual traffic|detected unusual|not a robot|verify you are (?:a )?human|our systems have detected/i;

  function looksBlockedPage() {
    try {
      if (/\/sorry\//.test(location.pathname)) return true;
      if (document.querySelector('iframe[src*="recaptcha"], form#captcha-form, #recaptcha, #captcha')) return true;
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
    safeSend({ type: 'BLOCK_DETECTED', source: 'google' });
  }

  function getResultsPanel() {
    // The left sidebar feed that holds business listing cards
    return queryFirst(document, SEL.feed);
  }

  function getListingCards() {
    // Each business result card in the sidebar
    return document.querySelectorAll(sel(SEL.cards));
  }

  // ── EXTRACT DATA FROM A CARD ──────────────────────────────────────────────
  const PHONE_RE = /^\+?\(?\d[\d\s\-().]{6,}\d\)?$/;
  const STATUS_RE = /^(open 24 hours|open ?24\/7|open|closed|closes|opens|temporarily closed|permanently closed)\b/i;

  // Split one info row on the "·" separator into clean tokens
  function rowTokens(rowEl) {
    return rowEl.textContent
      .split(/[·⋅]/)
      .map(t => t.replace(/\s+/g, ' ').trim())
      .filter(t => t && t.length > 1);
  }

  function extractFromCard(card) {
    try {
      const root = card.closest(sel(SEL.cardRoot)) || card.parentElement;
      if (!root) return null;

      // Skip sponsored / ad cards entirely
      const rootText = root.textContent || '';
      if (/\bSponsored\b/i.test(rootText.slice(0, 120))) return null;

      // Name: headline selectors only; never a bare first <span> (grabs junk)
      const nameEl = queryFirst(root, SEL.name);
      const name = nameEl ? nameEl.textContent.replace(/\s+/g, ' ').trim() : null;
      if (!name || name.length < 2) return null;

      // Rating: the dedicated rating span, else the stars aria-label ("4.6 stars")
      let rating = null;
      const ratingEl = queryFirst(root, SEL.rating);
      if (ratingEl) rating = parseFloat(ratingEl.textContent.replace(',', '.'));
      const starEl = root.querySelector('span[role="img"][aria-label*="star" i], span[aria-label*="star" i]');
      const starLabel = starEl ? (starEl.getAttribute('aria-label') || '') : '';
      if (rating === null || isNaN(rating)) {
        const m = starLabel.match(/([\d.,]+)\s*star/i);
        if (m) rating = parseFloat(m[1].replace(',', '.'));
      }
      if (rating !== null && (isNaN(rating) || rating < 0 || rating > 5)) rating = null;

      // Reviews: the dedicated count span "(1,234)", else "1,234 reviews" in the
      // stars aria-label, else in the card's visible text
      let reviews = null;
      const reviewEl = queryFirst(root, SEL.reviews);
      if (reviewEl) {
        const m = reviewEl.textContent.match(/([\d.,\s]+)/);
        if (m) reviews = parseInt(m[1].replace(/[^\d]/g, ''), 10);
      }
      if (reviews === null || isNaN(reviews)) {
        const m = starLabel.match(/([\d,.]+)\s*reviews?/i) || rootText.match(/([\d,.]+)\s*reviews?/i);
        if (m) reviews = parseInt(m[1].replace(/[^\d]/g, ''), 10);
      }
      if (reviews === null || isNaN(reviews)) reviews = 0;

      // Info rows: leaf .W4Efsd rows only (outer ones duplicate inner text)
      const leafRows = Array.from(root.querySelectorAll(sel(SEL.infoRow)))
        .filter(el => !el.querySelector(sel(SEL.infoRow)))
        .map(rowTokens)
        .filter(r => r.length > 0);

      let category = '', address = '', phone = '', status = '';
      leafRows.forEach(tokens => {
        tokens.forEach((t, idx) => {
          if (!phone && PHONE_RE.test(t)) { phone = t; return; }
          if (STATUS_RE.test(t)) {
            status = status ? status + ' - ' + t : t;
            return;
          }
          if (/^[\d.,]+\(/.test(t) || /^\$+$/.test(t)) return;          // rating/price tokens
          if (/wheelchair|accessible|delivery|takeaway|takeout|dine-in|in-store/i.test(t)) return;
          if (!category && idx === 0 && !/\d/.test(t)) { category = t; return; }
          if (!address && t !== category && t !== name) { address = t; return; }
        });
      });

      // Website link
      const websiteEl = queryFirst(root, SEL.website);
      const website = websiteEl ? websiteEl.href : null;

      // Google Maps place link for verification
      const linkEl = queryFirst(root, SEL.placeLink) ||
                     (card.tagName === 'A' && card.href ? card : null);
      const mapsUrl = linkEl && linkEl.href ? linkEl.href : '';

      const isOpen = /^open/i.test(status) && !/^opens/i.test(status);

      const lead = { name, rating, reviews, category, address, phone, status, open: status ? isOpen : undefined, website, mapsUrl, source: 'google' };
      if (scrapedNames.has(name + '|' + (address || ''))) return null;
      return lead;
    } catch (e) {
      return null;
    }
  }

  // ── SCRAPE VISIBLE CARDS ──────────────────────────────────────────────────
  function scrapeVisibleCards() {
    const cards = getListingCards();
    const newLeads = [];

    cards.forEach(card => {
      const data = extractFromCard(card);
      if (data && data.name) {
        scrapedNames.add(data.name + '|' + (data.address || ''));
        newLeads.push(data);
      }
    });

    if (newLeads.length > 0) {
      safeSend({ type: 'NEW_LEADS', leads: newLeads });
    }

    return newLeads.length;
  }

  // ── AUTO-SCROLL THE RESULTS PANEL ─────────────────────────────────────────
  function scrollPanel() {
    const panel = getResultsPanel();
    if (panel) {
      panel.scrollBy({ top: 1200, behavior: 'auto' });
    } else {
      window.scrollBy({ top: 1200, behavior: 'auto' });
    }
  }

  // ── CHECK IF END OF RESULTS ───────────────────────────────────────────────
  function isEndOfResults() {
    const endMarker = queryFirst(document, SEL.endMarker);
    if (endMarker) {
      const txt = endMarker.textContent.toLowerCase();
      if (txt.includes("you've reached") || txt.includes("end of results") || txt.includes("no more")) return true;
    }
    return false;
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

    // [4.9.0] Refuse to start on an interstitial. Reporting the block is the
    // whole point: the queue stops instead of burning through every remaining
    // keyword against a page that will never return results.
    if (looksBlockedPage()) { reportBlocked(); return; }

    scraping = true;
    scrapedNames.clear();
    scrollAttempts = 0;
    noNewStreak = 0;
    scrollInterval = SPEED_MAP[speed] || 1200;

    safeSend({ type: 'SCRAPING_STARTED' });

    // Immediate first scrape
    scrapeVisibleCards();

    scrollTimer = setInterval(() => {
      if (!scraping) { clearInterval(scrollTimer); return; }

      // A challenge can appear mid-run after enough scrolling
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

      if (isEndOfResults() || noNewStreak >= NO_NEW_LIMIT || scrollAttempts >= SAFETY_TICKS) {
        stopScraping();
      }
    }, scrollInterval);
  }

  function stopScraping() {
    scraping = false;
    clearInterval(scrollTimer);
    safeSend({ type: 'SCRAPING_STOPPED', total: scrapedNames.size });
  }

  // ── LISTEN FOR COMMANDS FROM POPUP ────────────────────────────────────────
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
