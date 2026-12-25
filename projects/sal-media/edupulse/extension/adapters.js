// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — adapters.js
// Pluggable adapter registry: per-surface CSS selectors used by the content
// script, with safe bundled defaults and an optional remote JSON config
// (https-only, shape-validated, cached 6 hours). Shared by the worker and the
// content script (injected before content.js).
// ═══════════════════════════════════════════════════════════════════════════
(function (root) {
  'use strict';

  // Each adapter: arrays of CSS selectors tried in order. `name`/`role` find
  // the page's subject; `contactBlocks` narrow where contacts are read from
  // first (the whole page is still the fallback); `cards` optionally split a
  // directory page into per-listing scopes.
  const DEFAULT_ADAPTERS = {
    generic: {
      name: ['h1', '[itemprop="name"]', 'meta[property="og:title"]', 'title'],
      role: ['[class*="role"]', '[class*="designation"]', '[class*="subtitle"]', 'h2'],
      contactBlocks: ['[class*="contact"]', '[id*="contact"]', 'footer', 'address', '[class*="about"]'],
      cards: []
    },
    'superprof': {
      name: ['h1', '.profile-name'],
      role: ['.profile-subtitle', 'h2'],
      contactBlocks: ['.profile-description', 'main'],
      cards: ['[class*="announce-card"]', 'article']
    },
    'preply.com': {
      name: ['h1', '[data-qa-id="tutor-name"]'],
      role: ['[data-qa-id="tutor-headline"]', 'h2'],
      contactBlocks: ['main'],
      cards: ['[data-qa-id*="tutor-card"]', 'article']
    },
    'teacheron.com': {
      name: ['h1', '.user-name'],
      role: ['.headline', 'h2'],
      contactBlocks: ['main', '.job-description'],
      cards: ['.job-card', 'article']
    },
    'linkedin.com': {
      name: ['h1'],
      role: ['.text-body-medium', '[class*="headline"]'],
      contactBlocks: ['main', 'section'],
      cards: []
    },
    'facebook.com': {
      name: ['h1', '[role="main"] h2'],
      role: [],
      contactBlocks: ['[role="main"]'],
      cards: ['[role="article"]']
    },
    'google.com': {
      name: ['h1', '[role="heading"][aria-level="1"]'],
      role: ['[class*="category"]'],
      contactBlocks: ['[role="main"]'],
      cards: []
    }
  };

  function isStrArr(v) { return Array.isArray(v) && v.every(x => typeof x === 'string' && x.length <= 300); }

  // Accept only the known shape from a remote config; anything else is dropped
  // so a bad or hostile config can never widen what the content script does.
  function sanitizeAdapter(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = {};
    for (const k of ['name', 'role', 'contactBlocks', 'cards']) {
      if (isStrArr(raw[k])) out[k] = raw[k].slice(0, 12);
    }
    return Object.keys(out).length ? out : null;
  }

  function mergeAdapters(base, remote) {
    const merged = {};
    for (const [host, cfg] of Object.entries(base)) merged[host] = Object.assign({}, cfg);
    if (remote && typeof remote === 'object') {
      for (const [host, raw] of Object.entries(remote)) {
        if (!/^[a-z0-9.-]{1,100}$/i.test(host)) continue;
        const clean = sanitizeAdapter(raw);
        if (clean) merged[host] = Object.assign({}, merged[host] || base.generic, clean);
      }
    }
    return merged;
  }

  function matchAdapter(adapters, hostname) {
    const host = String(hostname || '').toLowerCase();
    let best = null, bestLen = 0;
    for (const key of Object.keys(adapters)) {
      if (key === 'generic') continue;
      if (host === key || host.endsWith('.' + key) || (!key.includes('.') && host.split('.').includes(key))) {
        if (key.length > bestLen) { best = key; bestLen = key.length; }
      }
    }
    return adapters[best || 'generic'] || adapters.generic;
  }

  // Remote config loader (worker-side). https only; 6h cache; bundled
  // defaults always win structure-wise via sanitize+merge.
  const REMOTE_CACHE_KEY = 'adapterRemoteCache';
  const REMOTE_TTL = 6 * 60 * 60 * 1000;

  async function loadRemote(url, localGet, localSet) {
    if (!url || !/^https:\/\//i.test(url)) return null;
    let cached = null;
    try {
      cached = await localGet(REMOTE_CACHE_KEY, null);
      if (cached && cached.url === url && Date.now() - cached.at < REMOTE_TTL) return cached.cfg;
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), 8000);
      const res = await fetch(url, { headers: { accept: 'application/json' }, signal: stop.signal }).finally(() => clearTimeout(timer));
      if (!res.ok) return cached && cached.url === url ? cached.cfg : null;
      const cfg = await res.json();
      await localSet({ [REMOTE_CACHE_KEY]: { url, at: Date.now(), cfg } });
      return cfg;
    } catch (e) {
      // Offline or a bad reply: the last good copy beats none.
      return cached && cached.url === url ? cached.cfg : null;
    }
  }

  root.EduAdapters = { DEFAULT_ADAPTERS, sanitizeAdapter, mergeAdapters, matchAdapter, loadRemote };
})(typeof self !== 'undefined' ? self : window);
