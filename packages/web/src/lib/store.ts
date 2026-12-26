// 本机存储：草稿和发送历史放在 IndexedDB（不随请求发出）；IndexedDB 不可用时（如部分无痕模式）退回 localStorage。
const DB = 'ccremote';
const STORE = 'kv';
const FALLBACK = 'ccremote.kv.';

let dbp: Promise<IDBDatabase> | null = null;
const memory = new Map<string, unknown>();

function db(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const r = run(d.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result as T);
    r.onerror = () => reject(r.error);
  });
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  try {
    return await tx<T | undefined>('readonly', (s) => s.get(key));
  } catch {
    try {
      const v = localStorage.getItem(FALLBACK + key);
      if (v != null) return JSON.parse(v) as T;
    } catch { /* 浏览器禁用本机存储 */ }
    return memory.get(key) as T | undefined;
  }
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  try {
    await tx('readwrite', (s) => s.put(value, key));
  } catch {
    try { localStorage.setItem(FALLBACK + key, JSON.stringify(value)); }
    catch { memory.set(key, value); }
  }
}

export async function kvDel(key: string): Promise<void> {
  try {
    await tx('readwrite', (s) => s.delete(key));
  } catch {
    memory.delete(key);
    try { localStorage.removeItem(FALLBACK + key); } catch { /* 仅内存 */ }
  }
}

const HISTORY_KEY = 'history';
const HISTORY_MAX = 50;

/** 发送过的提示词，最新的在前，去重 */
export async function pushHistory(text: string): Promise<string[]> {
  const list = (await kvGet<string[]>(HISTORY_KEY)) ?? [];
  const next = [text, ...list.filter((t) => t !== text)].slice(0, HISTORY_MAX);
  await kvSet(HISTORY_KEY, next);
  return next;
}

export async function loadHistory(): Promise<string[]> {
  return (await kvGet<string[]>(HISTORY_KEY)) ?? [];
}

export const draftKey = (sid: string) => `draft:${sid}`;
