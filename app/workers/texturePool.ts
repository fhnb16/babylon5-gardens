/* ═══════════════════════════════════════════════════════════════════════════
   Texture worker pool: hardwareConcurrency − 1 module workers running
   core/textures, with a synchronous main-thread fallback (no Worker support,
   worker failed to load, or `workers: 0`).

   generate(specs) → Map<specKey, PixelImage>. Specs that share a source
   (hull albedo → hull normal, hull mask → water maps, facade map → facade
   normal …) go to the SAME worker, so each source is drawn once; groups are
   balanced across workers by pixel count (longest first).

   IndexedDB cache (app/cache.ts): with a cache scope (setCacheScope or
   GenerateOptions.scope — the world the batch belongs to) every spec is
   looked up first; only misses are generated. Generated pixels are stored
   when the page is idle, most expensive per byte first, as long as the
   world stays within CACHE_BUDGET; then old worlds are evicted. Record key
   = CODE_ID + hash(specKey); the full specKey is stored and compared on read.
   Any cache error → plain generation.
   ═══════════════════════════════════════════════════════════════════════════ */

import { generateImage, specKey, specSize, clearImageCache } from '../../core/textures/index.ts';
import type { PixelImage } from '../../core/raster/index.ts';
import type { TextureSpec } from '../../core/scene/types.ts';
import type { TextureRequest, TextureResponse } from './textures.worker.ts';
import {
  CACHE_BUDGET, CODE_ID, cacheEnabled, cacheEvict, cacheGetMany, cachePut, cacheWorldBytes, hashString, whenIdle
} from '../cache.ts';

export interface TexturePoolOptions {
  /** number of workers; default max(1, hardwareConcurrency − 1); 0 = synchronous */
  workers?: number;
}

/** The world a batch belongs to (app/scene.ts worldKey) — owner of its cache records. */
export interface CacheScope {
  world: string;
}

export interface GenerateOptions {
  /** drop the workers' memo caches after this batch (last batch of a build) */
  clear?: boolean;
  /** cache scope; default = the pool's (setCacheScope); null = do not use the cache */
  scope?: CacheScope | null;
}

export interface TexturePool {
  /** live workers (0 ⇒ synchronous fallback) */
  readonly workers: number;
  generate(specs: TextureSpec[], opts?: GenerateOptions): Promise<Map<string, PixelImage>>;
  /** default cache scope of later generate() calls (captured when the call starts) */
  setCacheScope(scope: CacheScope | null): void;
  dispose(): void;
}

/** A generated image and what it cost (cache priority). */
interface Timed { img: PixelImage; ms: number }

/** IndexedDB record of one image. */
interface CachedImage { spec: string; width: number; height: number; data: Uint8ClampedArray }

const cacheKeyOf = (key: string): string => `tex|${CODE_ID}|${hashString(key)}`;

/** Key of the spec that has to be drawn first (multi-output collapsed). */
function rootKey(s: TextureSpec): string {
  const a = s.args;
  if (s.gen === 'heightToNormal' && a.src) return rootKey(a.src as TextureSpec);
  if ((s.gen === 'waterRoughness' || s.gen === 'waterNormal') && a.mask) return rootKey(a.mask as TextureSpec);
  const rest: Record<string, unknown> = { ...a };
  delete rest.output;
  return specKey({ gen: s.gen, args: rest });
}

function cost(s: TextureSpec): number {
  try {
    const { width, height } = specSize(s);
    return width * height;
  } catch {
    return 1;
  }
}

function generateSync(specs: TextureSpec[], clear: boolean): Map<string, Timed> {
  const out = new Map<string, Timed>();
  for (const s of specs) {
    const t0 = performance.now();
    const img = generateImage(s);
    out.set(specKey(s), { img, ms: performance.now() - t0 });
  }
  if (clear) clearImageCache();
  return out;
}

function defaultWorkers(): number {
  const hc = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
  return Math.max(1, hc - 1);
}

interface Pending {
  resolve: (images: Map<string, Timed>) => void;
  reject: (err: Error) => void;
  specs: TextureSpec[];
  clear: boolean;
}

/** Store generated images (idle time): most expensive per byte first, within the budget; then evict. */
async function store(scope: CacheScope, made: Map<string, Timed>, hits: string[]): Promise<void> {
  await cachePut(scope.world, [], hits);
  let used = await cacheWorldBytes(scope.world);
  const items: { key: string; value: CachedImage; bytes: number }[] = [];
  const byValue = [...made].sort((a, b) =>
    b[1].ms / Math.max(1, b[1].img.data.byteLength) - a[1].ms / Math.max(1, a[1].img.data.byteLength));
  for (const [key, { img }] of byValue) {
    const bytes = img.data.byteLength;
    if (used + bytes > CACHE_BUDGET) continue;
    used += bytes;
    items.push({ key: cacheKeyOf(key), value: { spec: key, width: img.width, height: img.height, data: img.data }, bytes });
  }
  await cachePut(scope.world, items);
  await cacheEvict(scope.world);
}

export function createTexturePool(opts: TexturePoolOptions = {}): TexturePool {
  const want = opts.workers !== undefined ? Math.max(0, Math.floor(opts.workers)) : defaultWorkers();
  let workers: Worker[] = [];
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let broken = false;
  let defaultScope: CacheScope | null = null;

  /* A worker that fails to load (or crashes) turns the pool synchronous:
     everything in flight is redone on the main thread. */
  const fallBack = (why: unknown): void => {
    if (broken) return;
    broken = true;
    console.warn('texturePool: workers unavailable, generating on the main thread:', why);
    for (const w of workers) w.terminate();
    workers = [];
    for (const [id, p] of pending) {
      pending.delete(id);
      try { p.resolve(generateSync(p.specs, p.clear)); } catch (e) { p.reject(e as Error); }
    }
  };

  if (want > 0 && typeof Worker !== 'undefined') {
    try {
      for (let i = 0; i < want; i++) {
        const w = new Worker(new URL('./textures.worker.ts', import.meta.url), { type: 'module', name: `textures-${i}` });
        w.onmessage = (e: MessageEvent<TextureResponse>): void => {
          const r = e.data;
          const p = pending.get(r.id);
          if (!p) return;
          pending.delete(r.id);
          if (r.error !== undefined) {
            p.reject(new Error(`texture worker: ${r.error}`));
            return;
          }
          const out = new Map<string, Timed>();
          for (const im of r.images) out.set(im.key, { img: { width: im.width, height: im.height, data: im.data }, ms: im.ms });
          p.resolve(out);
        };
        w.onerror = (e: ErrorEvent): void => { e.preventDefault(); fallBack(e.message || e); };
        workers.push(w);
      }
    } catch (e) {
      fallBack(e);
    }
  }

  const send = (w: Worker, specs: TextureSpec[], clear: boolean): Promise<Map<string, Timed>> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, specs, clear });
      const msg: TextureRequest = { id, specs, clear };
      w.postMessage(msg);
    });

  /** Generate (no cache): workers grouped by source, or synchronously. */
  const run = async (list: TextureSpec[], clear: boolean): Promise<Map<string, Timed>> => {
    if (!workers.length || broken) return generateSync(list, clear);

    /* group by root source, then longest-processing-time-first onto workers */
    const groups = new Map<string, { specs: TextureSpec[]; cost: number }>();
    for (const s of list) {
      const k = rootKey(s);
      let g = groups.get(k);
      if (!g) { g = { specs: [], cost: 0 }; groups.set(k, g); }
      g.specs.push(s);
      g.cost += cost(s);
    }
    const load = workers.map(() => ({ specs: [] as TextureSpec[], cost: 0 }));
    for (const g of [...groups.values()].sort((a, b) => b.cost - a.cost)) {
      let best = load[0];
      for (const l of load) if (l.cost < best.cost) best = l;
      best.specs.push(...g.specs);
      best.cost += g.cost;
    }
    const parts = await Promise.all(workers.map((w, i) =>
      load[i].specs.length || clear ? send(w, load[i].specs, clear) : Promise.resolve(new Map<string, Timed>())));
    const out = new Map<string, Timed>();
    for (const p of parts) for (const [k, v] of p) out.set(k, v);
    return out;
  };

  return {
    get workers(): number { return workers.length; },

    setCacheScope(scope) { defaultScope = scope; },

    async generate(specs: TextureSpec[], gopts: GenerateOptions = {}): Promise<Map<string, PixelImage>> {
      const clear = !!gopts.clear;
      const scope = gopts.scope !== undefined ? gopts.scope : defaultScope;
      const cached = !!scope && cacheEnabled();
      /* dedupe by canonical key */
      const uniq = new Map<string, TextureSpec>();
      for (const s of specs) uniq.set(specKey(s), s);
      const out = new Map<string, PixelImage>();
      const hits: string[] = [];
      if (cached) {
        const keys = [...uniq.keys()];
        const recs = await cacheGetMany<CachedImage>(keys.map(cacheKeyOf));
        recs.forEach((r, i) => {
          if (!r || r.spec !== keys[i] || !(r.data instanceof Uint8ClampedArray) ||
            r.data.length !== r.width * r.height * 4) return;
          out.set(keys[i], { width: r.width, height: r.height, data: r.data });
          hits.push(cacheKeyOf(keys[i]));
        });
      }
      const list = [...uniq].filter(([k]) => !out.has(k)).map(([, s]) => s);
      const made = await run(list, clear);
      for (const [k, v] of made) out.set(k, v.img);
      if (cached && scope) whenIdle(() => { void store(scope, made, hits); });
      return out;
    },

    dispose(): void {
      for (const w of workers) w.terminate();
      workers = [];
      for (const [id, p] of pending) {
        pending.delete(id);
        p.reject(new Error('texturePool disposed'));
      }
    }
  };
}
