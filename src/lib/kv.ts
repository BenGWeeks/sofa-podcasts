/** A tiny key-value store on IndexedDB (in this app's own browser profile), or in memory for tests. */

export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

export function memoryKV(): KV {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => structuredClone(map.get(key)) as T | undefined,
    set: async (key, value) => { map.set(key, structuredClone(value)); },
    del: async (key) => { map.delete(key); },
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
    });
  };
  return {
    get: <T>(key: string) => run<T | undefined>('readonly', (s) => s.get(key)),
    set: async (key, value) => { await run('readwrite', (s) => s.put(value, key)); },
    del: async (key) => { await run('readwrite', (s) => s.delete(key)); },
  };
}
