// ═══════════════════════════════════════════════════════════════════════════
// EduPulse — db.js
// Versioned IndexedDB repository, shared by the service worker (importScripts)
// and the popup (<script src>). Bulk data lives in IndexedDB; small settings
// live in chrome.storage.local via the local* helpers.
// ═══════════════════════════════════════════════════════════════════════════
(function (root) {
  'use strict';

  const DB_NAME = 'edupulse';
  const DB_VERSION = 1;
  const MAX_LOG_ROWS = 600;

  // Store definitions. Adding a store or index later means bumping DB_VERSION;
  // the upgrade handler below is idempotent, so old profiles migrate in place.
  const STORES = {
    runs:        { keyPath: 'id',  indexes: [['status', 'status'], ['createdAt', 'createdAt']] },
    leads:       { keyPath: 'key', indexes: [['runId', 'runId'], ['board', 'board'], ['format', 'format'], ['stage', 'stage'], ['followUpAt', 'followUpAt'], ['score', 'score'], ['domain', 'domain']] },
    dnc_list:    { keyPath: 'key' },
    templates:   { keyPath: 'id' },
    checkpoints: { keyPath: 'id' },
    snapshots:   { keyPath: 'id',  indexes: [['planHash', 'planHash']] },
    logs:        { keyPath: 'id',  autoIncrement: true, indexes: [['ts', 'ts']] },
    trash:       { keyPath: 'key', indexes: [['deletedAt', 'deletedAt']] }
  };

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        const upTx = req.transaction;
        for (const [name, cfg] of Object.entries(STORES)) {
          let store;
          if (!db.objectStoreNames.contains(name)) {
            store = db.createObjectStore(name, { keyPath: cfg.keyPath, autoIncrement: !!cfg.autoIncrement });
          } else {
            store = upTx.objectStore(name);
          }
          (cfg.indexes || []).forEach(([idx, path]) => {
            if (!store.indexNames.contains(idx)) store.createIndex(idx, path);
          });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { try { db.close(); } catch (e) {} dbPromise = null; };
        db.onclose = () => { dbPromise = null; };   // closed by the browser: reopen on next use
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  function reqProm(r) {
    return new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  function txDone(t) {
    return new Promise((resolve, reject) => {
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('transaction aborted'));
    });
  }

  const EduDB = {
    async get(store, key, dflt = null) {
      const db = await open();
      const r = await reqProm(db.transaction(store).objectStore(store).get(key));
      return r === undefined ? dflt : r;
    },

    async getAll(store) {
      const db = await open();
      return (await reqProm(db.transaction(store).objectStore(store).getAll())) || [];
    },

    async getAllByIndex(store, index, value) {
      const db = await open();
      return (await reqProm(db.transaction(store).objectStore(store).index(index).getAll(value))) || [];
    },

    async put(store, value) {
      const db = await open();
      const t = db.transaction(store, 'readwrite');
      t.objectStore(store).put(value);
      await txDone(t);
      return value;
    },

    async bulkPut(store, values) {
      if (!values || !values.length) return 0;
      const db = await open();
      const t = db.transaction(store, 'readwrite');
      const s = t.objectStore(store);
      values.forEach(v => s.put(v));
      await txDone(t);
      return values.length;
    },

    async del(store, key) {
      const db = await open();
      const t = db.transaction(store, 'readwrite');
      t.objectStore(store).delete(key);
      await txDone(t);
    },

    async bulkDel(store, keys) {
      if (!keys || !keys.length) return;
      const db = await open();
      const t = db.transaction(store, 'readwrite');
      const s = t.objectStore(store);
      keys.forEach(k => s.delete(k));
      await txDone(t);
    },

    async clear(store) {
      const db = await open();
      const t = db.transaction(store, 'readwrite');
      t.objectStore(store).clear();
      await txDone(t);
    },

    async count(store) {
      const db = await open();
      return reqProm(db.transaction(store).objectStore(store).count());
    },

    // Keep only the newest `max` rows of a history store.
    async prune(store, field, max) {
      const rows = await this.getAll(store);
      if (rows.length <= max) return;
      rows.sort((a, b) => (b[field] || 0) - (a[field] || 0));
      await this.bulkDel(store, rows.slice(max).map(r => r[STORES[store].keyPath]));
    },

    // Append a log row and prune the store so it never grows unbounded.
    async addLog(entry) {
      const db = await open();
      const t = db.transaction('logs', 'readwrite');
      const s = t.objectStore('logs');
      s.put(Object.assign({ ts: Date.now() }, entry));
      await txDone(t);
      const total = await this.count('logs');
      if (total > MAX_LOG_ROWS + 100) {
        const all = await this.getAll('logs');
        all.sort((a, b) => a.ts - b.ts);
        await this.bulkDel('logs', all.slice(0, all.length - MAX_LOG_ROWS).map(r => r.id));
      }
    },

    // Whole-database backup / restore (used by Export view).
    async exportAll() {
      const out = { __edupulse: true, version: DB_VERSION, exportedAt: new Date().toISOString() };
      for (const name of Object.keys(STORES)) out[name] = await this.getAll(name);
      return out;
    },

    // Everything is checked first and written in one transaction, so a damaged
    // file or a failed write leaves the current data exactly as it was.
    async importAll(data) {
      if (!data || data.__edupulse !== true) throw new Error('Not an EduPulse backup file');
      const names = Object.keys(STORES).filter(n => Array.isArray(data[n]));
      if (!names.length) throw new Error('The backup file is empty');
      const rows = {};
      for (const name of names) {
        const { keyPath, autoIncrement } = STORES[name];
        rows[name] = data[name].map(r => {
          if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('The backup file is damaged (' + name + ')');
          const c = Object.assign({}, r);
          // Autoincrement stores must not carry stale primary keys back in.
          if (autoIncrement) delete c[keyPath];
          else if (typeof c[keyPath] !== 'string' || !c[keyPath]) throw new Error('The backup file is damaged (' + name + ')');
          return c;
        });
      }
      // A run saved mid-flight comes back as paused, never as running.
      (rows.checkpoints || []).forEach(c => { if (c.status === 'running') c.status = 'paused'; });
      const db = await open();
      const t = db.transaction(names, 'readwrite');
      const done = txDone(t);
      let restored = 0;
      try {
        for (const name of names) {
          const s = t.objectStore(name);
          s.clear();
          rows[name].forEach(r => { s.put(r); restored++; });
        }
      } catch (e) {
        try { t.abort(); } catch (e2) {}
        await done.catch(() => {});
        throw e;
      }
      await done;
      return restored;
    },

    // chrome.storage.local wrappers for small settings / flags.
    localGet(key, dflt = null) {
      return new Promise(resolve => {
        try {
          chrome.storage.local.get([key], res => {
            resolve(res && res[key] !== undefined ? res[key] : dflt);
          });
        } catch (e) { resolve(dflt); }
      });
    },

    localGetMany(keys) {
      return new Promise(resolve => {
        try { chrome.storage.local.get(keys, res => resolve(res || {})); }
        catch (e) { resolve({}); }
      });
    },

    localSet(obj) {
      return new Promise(resolve => {
        try { chrome.storage.local.set(obj, () => resolve()); }
        catch (e) { resolve(); }
      });
    },

    localRemove(key) {
      return new Promise(resolve => {
        try { chrome.storage.local.remove(key, () => resolve()); }
        catch (e) { resolve(); }
      });
    },

    STORE_NAMES: Object.keys(STORES)
  };

  root.EduDB = EduDB;
})(typeof self !== 'undefined' ? self : window);
