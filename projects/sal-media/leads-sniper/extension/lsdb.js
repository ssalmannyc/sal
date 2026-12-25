'use strict';

// Leads Sniper shared storage layer - v4.9.0
//
// chrome.storage.local carries a 10 MB quota. Enriched leads (three emails,
// three social URLs, address, category per row) pass that at roughly 15k to
// 20k leads, and the failure mode is silent: the set() call simply does not
// persist. This module moves the bulk collections into IndexedDB, which is
// unbounded once the unlimitedStorage permission is granted, and leaves small
// settings in chrome.storage.local where synchronous-ish access is convenient.
//
// Loaded by popup.html via a script tag and by background.js via importScripts,
// so both contexts share one implementation and one database.

(function (root) {

  const DB_NAME = 'leadsniper';
  const DB_VERSION = 1;
  const STORE = 'kv';

  // Collections that live in IndexedDB. Everything else stays in
  // chrome.storage.local.
  const BULK_KEYS = ['leads', 'leadMeta', 'trash'];

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('indexedDB open failed'));
      req.onblocked = () => reject(new Error('indexedDB blocked by another connection'));
    });
    return dbPromise;
  }

  function tx(mode, fn) {
    return openDb().then(db => new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      try {
        result = fn(store);
      } catch (e) {
        reject(e);
        return;
      }
      t.oncomplete = () => resolve(result && result.__req ? result.__req.result : result);
      t.onerror = () => reject(t.error || new Error('indexedDB transaction failed'));
      t.onabort = () => reject(t.error || new Error('indexedDB transaction aborted'));
    }));
  }

  function idbGet(key) {
    return tx('readonly', store => ({ __req: store.get(key) }));
  }

  function idbSet(key, value) {
    return tx('readwrite', store => { store.put(value, key); return true; });
  }

  function idbDel(key) {
    return tx('readwrite', store => { store.delete(key); return true; });
  }

  // ── PUBLIC API ──────────────────────────────────────────────────────────────
  // get/set route bulk collections to IndexedDB and everything else to
  // chrome.storage.local, so callers do not have to care which is which.

  async function get(key, fallback) {
    if (BULK_KEYS.indexOf(key) !== -1) {
      try {
        const v = await idbGet(key);
        return (v === undefined || v === null) ? fallback : v;
      } catch (e) {
        // IndexedDB unavailable (private mode, corrupted profile): fall back to
        // chrome.storage.local rather than losing the feature entirely.
        return await localGet(key, fallback);
      }
    }
    return await localGet(key, fallback);
  }

  async function set(key, value) {
    if (BULK_KEYS.indexOf(key) !== -1) {
      try {
        await idbSet(key, value);
        return true;
      } catch (e) {
        return await localSet(key, value);
      }
    }
    return await localSet(key, value);
  }

  // Convenience for reading several settings keys at once.
  function localGet(key, fallback) {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get(key, res => {
          if (chrome.runtime.lastError) { resolve(fallback); return; }
          const v = res ? res[key] : undefined;
          resolve((v === undefined || v === null) ? fallback : v);
        });
      } catch (e) { resolve(fallback); }
    });
  }

  function localSet(key, value) {
    return new Promise(resolve => {
      try {
        const obj = {};
        obj[key] = value;
        chrome.storage.local.set(obj, () => {
          resolve(!chrome.runtime.lastError);
        });
      } catch (e) { resolve(false); }
    });
  }

  function getMany(keys) {
    return new Promise(resolve => {
      try {
        chrome.storage.local.get(keys, res => resolve(res || {}));
      } catch (e) { resolve({}); }
    });
  }

  // ── MIGRATION ───────────────────────────────────────────────────────────────
  // Moves the bulk collections out of chrome.storage.local once, on first run
  // of v4.9.0. Nothing is removed from chrome.storage.local until the data has
  // been written to IndexedDB AND read back and verified by length, and a
  // separate pre-migration copy is kept in IndexedDB so the original is always
  // restorable.

  async function migrate() {
    const report = { ran: false, moved: [], skipped: [], failed: [], verified: true };

    let already = false;
    try {
      already = (await idbGet('__migrated_v1')) === true;
    } catch (e) {
      // No IndexedDB at all: stay on chrome.storage.local, nothing to do.
      report.failed.push('indexeddb-unavailable');
      return report;
    }
    if (already) return report;

    report.ran = true;
    const local = await getMany(BULK_KEYS);

    for (const key of BULK_KEYS) {
      const value = local[key];
      if (value === undefined || value === null) { report.skipped.push(key); continue; }

      const originalLen = Array.isArray(value) ? value.length : Object.keys(value).length;
      try {
        // 1. keep a restorable pre-migration copy
        await idbSet('__preidb_' + key, value);
        // 2. write the live copy
        await idbSet(key, value);
        // 3. read back and verify before anything is removed
        const back = await idbGet(key);
        const backLen = Array.isArray(back) ? back.length : (back ? Object.keys(back).length : -1);
        if (backLen !== originalLen) {
          report.failed.push(key);
          report.verified = false;
          continue;
        }
        report.moved.push(key + ':' + originalLen);
      } catch (e) {
        report.failed.push(key);
        report.verified = false;
      }
    }

    // Only clear the originals when every key verified. A partial failure
    // leaves chrome.storage.local untouched so nothing can be lost.
    if (report.verified && report.failed.length === 0) {
      const clear = {};
      report.moved.forEach(entry => { clear[entry.split(':')[0]] = undefined; });
      await new Promise(resolve => {
        try {
          chrome.storage.local.remove(Object.keys(clear), () => resolve());
        } catch (e) { resolve(); }
      });
      try { await idbSet('__migrated_v1', true); } catch (e) {}
    }

    return report;
  }

  // Restores the pre-migration copy of a collection. Available for recovery if
  // a migration ever proves to have gone wrong.
  async function restorePreMigration(key) {
    const copy = await idbGet('__preidb_' + key);
    if (copy === undefined || copy === null) return null;
    await idbSet(key, copy);
    return copy;
  }

  async function estimate() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        return { usage: e.usage || 0, quota: e.quota || 0 };
      }
    } catch (e) {}
    return { usage: 0, quota: 0 };
  }

  root.LSDB = {
    get, set, getMany, localGet, localSet,
    del: idbDel, migrate, restorePreMigration, estimate,
    BULK_KEYS
  };

})(typeof self !== 'undefined' ? self : window);
