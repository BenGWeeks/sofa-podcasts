/** A tiny key-value store on IndexedDB (in this app's own browser profile), or in memory for tests. */

export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  /** Everything whose key starts with `prefix`, by the rest of its key. */
  list<T>(prefix: string): Promise<Record<string, T>>;
  /** Save and delete together: all of it, or none. */
  change(save: Record<string, unknown>, remove?: string[]): Promise<void>;
  /**
   * Save `value` only if what is saved now passes `expected` (read and written in one
   * transaction, so nothing can come between). Says whether it was saved.
   */
  swap(key: string, expected: (now: unknown) => boolean, value: unknown): Promise<boolean>;
}

export function memoryKV(): KV {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => structuredClone(map.get(key)) as T | undefined,
    set: async (key, value) => { map.set(key, structuredClone(value)); },
    del: async (key) => { map.delete(key); },
    list: async <T>(prefix: string) => Object.fromEntries([...map].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), structuredClone(v) as T])),
    change: async (save, remove = []) => {
      const copy = structuredClone(save);
      for (const key of remove) map.delete(key);
      for (const [key, value] of Object.entries(copy)) map.set(key, value);
    },
    swap: async (key, expected, value) => {
      if (!expected(structuredClone(map.get(key)))) return false;
      map.set(key, structuredClone(value));
      return true;
    },
  };
}

export function idbKV(name = 'sofa-podcasts', store = 'kv'): KV {
  let dbp: Promise<IDBDatabase> | null = null;
  const db = () => dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const tx = (await db()).transaction(store, mode);
    return new Promise<T>((resolve, reject) => {
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req.result as T);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      // Every write is asked for by now. Without this, one made while the page is closing is undone:
      // the browser would wait for a page that is gone to say that it has finished.
      if (mode === 'readwrite') tx.commit();
    });
  };
  return {
    get: <T>(key: string) => run<T | undefined>('readonly', (s) => s.get(key)),
    set: async (key, value) => { await run('readwrite', (s) => s.put(value, key)); },
    del: async (key) => { await run('readwrite', (s) => s.delete(key)); },
    list: async <T>(prefix: string) => {
      const out: Record<string, T> = {};
      await run('readonly', (s) => {
        const req = s.openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
        req.addEventListener('success', () => {
          const cursor = req.result;
          if (!cursor) return;
          out[String(cursor.key).slice(prefix.length)] = cursor.value as T;
          cursor.continue();
        });
        return req;
      });
      return out;
    },
    change: async (save, remove = []) => {
      const entries = Object.entries(save);
      if (!entries.length && !remove.length) return;
      await run('readwrite', (s) => {
        let last!: IDBRequest;
        for (const key of remove) last = s.delete(key);
        for (const [key, value] of entries) last = s.put(value, key);
        return last;
      });
    },
    swap: async (key, expected, value) => {
      const tx = (await db()).transaction(store, 'readwrite');
      const s = tx.objectStore(store);
      return new Promise<boolean>((resolve, reject) => {
        let queued = false;
        // Said only once the transaction has committed, with the write in it (or with nothing to write).
        tx.oncomplete = () => resolve(queued);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Not saved'));
        const now = s.get(key);
        now.onsuccess = () => {
          try {
            // The check and the write in one transaction: nothing can come between them. The
            // write is queued here, before anything ends the transaction.
            if (expected(now.result)) { s.put(value, key); queued = true; }
          } catch (e) { tx.abort(); reject(e); return; }
          // Every request is queued now: commit (see run, for a page that is closing).
          tx.commit?.();
        };
      });
    },
  };
}
