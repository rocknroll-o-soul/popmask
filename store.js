// store.js — unsaved captures survive the app being closed: IndexedDB `popmask-db`, object store `captures`.
//
// Record: { id, kind, ext, mime, name, createdAt, blob, thumb, saved, size,
//           hq (PNG Blob | null), hqName, hqW, hqH, hqSize }
// Every operation is queued (so a put always lands before a later remove), never rejects, and never blocks the
// caller: when IndexedDB is missing, blocked or full, the app simply keeps working from memory and this logs a
// console.warn. Limits can be overridden from tests with window.__popmaskLimits before the page loads.

export const DB_NAME = 'popmask-db';
export const STORE_NAME = 'captures';
export const LIMITS = {
  maxCount: 10,                  // captures kept
  maxBytes: 300 * 1e6,           // all blobs together
  maxAgeMs: 7 * 24 * 3600e3,     // older than this is pruned on startup
  hqKeep: 3,                     // only this many of the newest photos keep their max-quality PNG
};
try { Object.assign(LIMITS, (typeof window !== 'undefined' && window.__popmaskLimits) || {}); } catch (_) { /* ignore */ }

/**
 * What to throw away. entries: [{id, kind, createdAt, size, hqSize}].
 * Order: too old, then more than maxCount (oldest first), then max-quality PNGs beyond the newest hqKeep photos,
 * then over the size cap: PNGs first (oldest first), then whole captures (oldest first).
 * @returns {{del: any[], dropHq: any[]}}
 */
export function planPrune(entries, limits = LIMITS, now = Date.now()) {
  const del = new Set(), dropHq = new Set();
  const live = [];
  for (const e of entries) {
    if (!Number.isFinite(e.createdAt) || now - e.createdAt > limits.maxAgeMs) del.add(e.id);
    else live.push({ ...e });
  }
  live.sort((a, b) => b.createdAt - a.createdAt); // newest first
  while (live.length > limits.maxCount) del.add(live.pop().id);
  let photos = 0;
  for (const e of live) {
    if (e.kind !== 'photo' || !e.hqSize) continue;
    if (++photos > limits.hqKeep) { dropHq.add(e.id); e.hqSize = 0; }
  }
  let total = live.reduce((s, e) => s + e.size + e.hqSize, 0);
  for (let i = live.length - 1; i >= 0 && total > limits.maxBytes; i--) {
    if (live[i].hqSize) { total -= live[i].hqSize; dropHq.add(live[i].id); live[i].hqSize = 0; }
  }
  while (live.length && total > limits.maxBytes) {
    const e = live.pop();
    total -= e.size + e.hqSize;
    del.add(e.id); dropHq.delete(e.id);
  }
  return { del: [...del], dropHq: [...dropHq] };
}

const meta = (r) => ({ id: r.id, kind: r.kind, createdAt: r.createdAt, size: r.size || (r.blob && r.blob.size) || 0, hqSize: r.hq ? (r.hqSize || r.hq.size || 0) : 0 });

export class CaptureStore {
  constructor() {
    this.dbp = null;          // Promise<IDBDatabase|null>
    this.chain = Promise.resolve();
    this.persistAsked = false;
  }

  /** Open (once). Resolves null when IndexedDB cannot be used. */
  _open() {
    if (this.dbp) return this.dbp;
    this.dbp = new Promise((resolve) => {
      let done = false;
      const fail = (e) => { if (done) return; done = true; console.warn('PopMask: saved captures are kept in memory only (IndexedDB unavailable)', e && e.message ? e.message : e); resolve(null); };
      const timer = setTimeout(() => fail(new Error('opening IndexedDB timed out')), 5000);
      try {
        const idb = window.indexedDB;
        if (!idb) throw new Error('indexedDB is not available');
        const req = idb.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        };
        req.onsuccess = () => {
          const db = req.result;
          if (done) { db.close(); return; }
          done = true; clearTimeout(timer);
          db.onversionchange = () => { db.close(); this.dbp = null; };
          db.onclose = () => { this.dbp = null; };
          resolve(db);
        };
        req.onerror = () => { clearTimeout(timer); fail(req.error); };
        req.onblocked = () => { clearTimeout(timer); fail(new Error('IndexedDB is blocked')); };
      } catch (e) { clearTimeout(timer); fail(e); }
    });
    return this.dbp;
  }

  _enqueue(label, op, fallback) {
    const p = this.chain.then(op).catch((e) => { console.warn(`PopMask: could not ${label}`, e && e.message ? e.message : e); return fallback; });
    this.chain = p;
    return p;
  }

  /** Run fn(objectStore) in one transaction; resolves with the request result fn returns (if any) when the transaction commits. */
  async _tx(mode, fn) {
    const db = await this._open();
    if (!db) return undefined;
    return new Promise((resolve, reject) => {
      let req;
      const tx = db.transaction(STORE_NAME, mode);
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error || (req && req.error) || new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      try { req = fn(tx.objectStore(STORE_NAME)); } catch (e) { try { tx.abort(); } catch (_) { /* ignore */ } reject(e); }
    });
  }

  async _applyPrune() {
    const all = (await this._tx('readonly', (s) => s.getAll())) || [];
    const plan = planPrune(all.map(meta));
    if (!plan.del.length && !plan.dropHq.length) return plan;
    const byId = new Map(all.map((r) => [r.id, r]));
    for (const id of plan.del) await this._tx('readwrite', (s) => s.delete(id));
    for (const id of plan.dropHq) {
      const r = byId.get(id);
      if (!r || !r.hq) continue;
      await this._tx('readwrite', (s) => s.put({ ...r, hq: null, hqSize: 0, hqW: 0, hqH: 0, hqName: '' }));
    }
    return plan;
  }

  _askPersist() {
    if (this.persistAsked) return;
    this.persistAsked = true;
    try { const p = navigator.storage && navigator.storage.persist && navigator.storage.persist(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* ignore */ }
  }

  /** All stored captures, newest first, after pruning. Invalid records are deleted. */
  loadAll() {
    return this._enqueue('load the saved captures', async () => {
      if (!(await this._open())) return [];
      await this._applyPrune();
      const all = (await this._tx('readonly', (s) => s.getAll())) || [];
      const ok = [];
      for (const r of all) {
        const valid = r && r.id !== undefined && (r.kind === 'photo' || r.kind === 'video') && r.blob instanceof Blob && Number.isFinite(r.createdAt);
        if (valid) ok.push(r); else if (r && r.id !== undefined) await this._tx('readwrite', (s) => s.delete(r.id));
      }
      return ok.sort((a, b) => b.createdAt - a.createdAt);
    }, []);
  }

  /** Insert or replace a record, then prune. Resolves with {del, dropHq} (what was pruned), or null. */
  put(rec) {
    return this._enqueue('save the capture', async () => {
      if (!(await this._open())) return null;
      this._askPersist();
      await this._tx('readwrite', (s) => s.put({ saved: false, hq: null, hqName: '', hqW: 0, hqH: 0, hqSize: 0, ...rec, size: rec.blob.size }));
      return this._applyPrune();
    }, null);
  }

  async _update(id, fn) {
    if (!(await this._open())) return null;
    const r = await this._tx('readonly', (s) => s.get(id));
    if (!r) return null;
    const next = fn(r);
    if (!next) return null;
    await this._tx('readwrite', (s) => s.put(next));
    return next;
  }

  /** Attach the max-quality PNG to a stored photo. */
  setHq(id, blob, w, h, name) {
    return this._enqueue('save the max quality photo', async () => {
      const r = await this._update(id, (rec) => ({ ...rec, hq: blob, hqName: name, hqW: w, hqH: h, hqSize: blob.size }));
      return r ? this._applyPrune() : null;
    }, null);
  }

  clearHq(id) {
    return this._enqueue('drop the max quality photo', () => this._update(id, (rec) => (rec.hq ? { ...rec, hq: null, hqName: '', hqW: 0, hqH: 0, hqSize: 0 } : null)), null);
  }

  markSaved(id) {
    return this._enqueue('remember that the capture was saved', () => this._update(id, (rec) => (rec.saved ? null : { ...rec, saved: true })), null);
  }

  remove(id) {
    return this._enqueue('remove the capture', async () => { if (await this._open()) await this._tx('readwrite', (s) => s.delete(id)); }, null);
  }
}
