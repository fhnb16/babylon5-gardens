import { VERSION } from '../js/version.js';
import { CONFIG } from '../js/config.js';

/* ═══════════════════════════════════════════════════════════════════════════
   КЭШ МИРА В IndexedDB

   Заставка Android TV поднимает страницу с нуля при КАЖДОМ запуске, и
   каждый раз заново считались описание мира (core buildScene) и пиксели
   текстур (core/textures) — секунды на слабом процессоре приставки. Мир
   детерминирован: те же код, зерно, сезон, качество, насыщенность и зелень
   дают байт в байт те же данные. Значит, их можно сохранить.

   • Ключ записи текстуры — код ядра + хеш specKey; полная строка specKey
     лежит в записи и сверяется при чтении: коллизия хеша не подсунет чужие
     пиксели. Ключ описания — код ядра + параметры мира.
   • Код ядра = VERSION + отпечаток исходников core/ (__B5_CORE_HASH__,
     его считает vite.config.ts при сборке). Правка ядра без смены версии
     всё равно даёт новый ключ. В режиме разработки кэш выключен: там
     отпечаток не следит за правками.
   • Каждая запись принадлежит «миру» (meta.world) — последнему, который её
     прочитал или записал. Вытеснение: записи чужого кода удаляются сразу;
     из остальных миров держим текущий и ещё один (самый свежий), пока всё
     влезает в бюджет. Текущий мир сам по себе не больше бюджета: лишнее
     просто не записывается (texturePool решает, что важнее сохранить).
   • Любая ошибка (нет IndexedDB, приватный режим, квота, file://) — тихо
     работаем без кэша. Модуль годится и для worker: ни DOM, ни window.
   ═══════════════════════════════════════════════════════════════════════════ */

declare const __B5_CORE_HASH__: string | undefined;

/** Бюджет кэша, байт (CONFIG.CACHE.budgetMB): два мира LOW (~12 МБ текстур + ~2 МБ описания) */
export const CACHE_BUDGET: number = CONFIG.CACHE.budgetMB * 1024 * 1024;
/** Сколько миров держать: текущий и предыдущий (смена сезона туда-обратно) */
export const CACHE_WORLDS: number = CONFIG.CACHE.worlds;
/** Дольше этого IndexedDB не открывается — работаем без кэша, мс */
const OPEN_TIMEOUT_MS: number = CONFIG.CACHE.openTimeoutMs;

const DB_NAME = 'b5-cache';
const DB_VERSION = 1;
const DATA = 'data';
const META = 'meta';

/** Учёт записи: чья, сколько весит, когда трогали */
export interface CacheMeta { world: string; bytes: number; t: number }

/** Отпечаток кода, который производит кэшируемые данные; '' — кэш недоступен */
export const CODE_ID: string = typeof __B5_CORE_HASH__ === 'string' && __B5_CORE_HASH__
  ? `${VERSION}|${__B5_CORE_HASH__}` : '';

let enabled = CODE_ID !== '' && typeof indexedDB !== 'undefined';
let dbPromise: Promise<IDBDatabase | null> | null = null;

/** Выключить кэш (адрес ?nocache, тесты) или включить его в worker: ключи
    ему присылает главный поток, свой CODE_ID worker не проверяет */
export function setCacheEnabled(on: boolean): void {
  enabled = on && typeof indexedDB !== 'undefined';
}
export const cacheEnabled = (): boolean => enabled;

/** Строковый хеш (cyrb53): короткий ключ вместо specKey в килобайты */
export function hashString(s: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36) + s.length.toString(36);
}

const done = (req: IDBRequest | IDBTransaction): Promise<void> => new Promise((resolve, reject) => {
  if ('oncomplete' in req) {
    req.oncomplete = () => resolve();
    req.onabort = req.onerror = () => reject(req.error ?? new Error('idb: transaction aborted'));
  } else {
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  }
});
const result = <T>(req: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function openDb(): Promise<IDBDatabase | null> {
  if (!enabled) return Promise.resolve(null);
  dbPromise ??= new Promise<IDBDatabase | null>(resolve => {
    let settled = false;
    const finish = (db: IDBDatabase | null): void => {
      if (settled) { db?.close(); return; }
      settled = true;
      if (!db) enabled = false;
      resolve(db);
    };
    const timer = setTimeout(() => finish(null), OPEN_TIMEOUT_MS);
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DATA)) db.createObjectStore(DATA);
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        const db = req.result;
        /* другая вкладка обновляет схему — уступаем ей */
        db.onversionchange = () => { db.close(); dbPromise = null; };
        finish(db);
      };
      req.onerror = req.onblocked = () => { clearTimeout(timer); finish(null); };
    } catch {
      clearTimeout(timer);
      finish(null);
    }
  });
  return dbPromise;
}

/** Прочитать несколько записей одной транзакцией; промах и ошибка — undefined */
export async function cacheGetMany<T>(keys: readonly string[]): Promise<(T | undefined)[]> {
  const miss = keys.map(() => undefined);
  if (!keys.length) return miss;
  try {
    const db = await openDb();
    if (!db) return miss;
    const store = db.transaction(DATA, 'readonly').objectStore(DATA);
    return await Promise.all(keys.map(k => result(store.get(k) as IDBRequest<T | undefined>)));
  } catch (e) {
    console.warn('cache: read failed, working uncached:', e);
    return miss;
  }
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  return (await cacheGetMany<T>([key]))[0];
}

/**
 * Записать записи (значения клонируются синхронно, ещё в этом вызове, если
 * база уже открыта) и отметить прочитанные ключи `touch` как свои для мира.
 */
export async function cachePut(world: string, items: readonly CacheItem[], touch: readonly string[] = []): Promise<void> {
  if (!items.length && !touch.length) return;
  const db = await openDb();
  if (db) await cacheWrite(db, world, items, touch);
}

export interface CacheItem { key: string; value: unknown; bytes: number }

/** Открыть базу (null — работаем без кэша) */
export const cacheOpen = (): Promise<IDBDatabase | null> => openDb();

/**
 * Синхронная часть записи: к возврату значения УЖЕ склонированы (их буферы
 * можно сразу передавать в postMessage), обещание завершается с транзакцией.
 * Ошибки не выбрасывает.
 */
export function cacheWrite(db: IDBDatabase, world: string, items: readonly CacheItem[],
  touch: readonly string[] = []): Promise<void> {
  try {
    const tx = db.transaction([DATA, META], 'readwrite');
    const data = tx.objectStore(DATA), meta = tx.objectStore(META);
    const t = Date.now();
    for (const it of items) {
      data.put(it.value, it.key);
      meta.put({ world, bytes: it.bytes, t } satisfies CacheMeta, it.key);
    }
    for (const k of touch) {
      const req = meta.get(k) as IDBRequest<CacheMeta | undefined>;
      req.onsuccess = () => { if (req.result) meta.put({ ...req.result, world, t }, k); };
    }
    return done(tx).catch(e => { console.warn('cache: write failed:', e); });
  } catch (e) {
    console.warn('cache: write failed:', e);
    return Promise.resolve();
  }
}

/** Сколько байт уже записано за миром */
export async function cacheWorldBytes(world: string): Promise<number> {
  try {
    const db = await openDb();
    if (!db) return 0;
    const all = await readMeta(db.transaction(META, 'readonly').objectStore(META));
    let n = 0;
    for (const [, m] of all) if (m.world === world) n += m.bytes;
    return n;
  } catch {
    return 0;
  }
}

async function readMeta(store: IDBObjectStore): Promise<[string, CacheMeta][]> {
  const out: [string, CacheMeta][] = [];
  await new Promise<void>((resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) { resolve(); return; }
      out.push([String(c.key), c.value as CacheMeta]);
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return out;
}

/**
 * Вытеснение: удалить записи миров чужого кода (ключ мира не начинается с
 * CODE_ID) и всех миров, кроме текущего и самых свежих, пока они влезают в
 * бюджет и их не больше CACHE_WORLDS.
 */
export async function cacheEvict(current: string, budget = CACHE_BUDGET, worlds = CACHE_WORLDS): Promise<void> {
  try {
    const db = await openDb();
    if (!db) return;
    const tx = db.transaction([DATA, META], 'readwrite');
    const data = tx.objectStore(DATA), meta = tx.objectStore(META);
    const all = await readMeta(meta);
    const groups = new Map<string, { bytes: number; t: number; keys: string[] }>();
    for (const [k, m] of all) {
      let g = groups.get(m.world);
      if (!g) { g = { bytes: 0, t: 0, keys: [] }; groups.set(m.world, g); }
      g.bytes += m.bytes;
      g.t = Math.max(g.t, m.t);
      g.keys.push(k);
    }
    const keep = new Set<string>();
    let total = 0;
    const cur = groups.get(current);
    if (cur) { keep.add(current); total = cur.bytes; }
    const rest = [...groups].filter(([w]) => w !== current && w.startsWith(CODE_ID + '|'))
      .sort((a, b) => b[1].t - a[1].t);
    for (const [w, g] of rest) {
      if (keep.size >= worlds || total + g.bytes > budget) break;
      keep.add(w);
      total += g.bytes;
    }
    for (const [w, g] of groups) {
      if (keep.has(w)) continue;
      for (const k of g.keys) { data.delete(k); meta.delete(k); }
    }
    await done(tx);
  } catch (e) {
    console.warn('cache: eviction failed:', e);
  }
}

/** Отложить работу до простоя (запись кэша не должна мешать первым кадрам) */
export function whenIdle(fn: () => void, timeout = 3000): void {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(fn, { timeout });
  else setTimeout(fn, 500);
}
