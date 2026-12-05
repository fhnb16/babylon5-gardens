/* ═══════════════════════════════════════════════════════════════════════════
   Scene worker (module worker): core buildScene(params) off the main thread.

   in : { id, params: WorldParams, cache?: { key, world } }
   out: { id, desc: SceneDesc, ms, cached }   (typed-array buffers transferred)
        { id, error }                          on failure

   SceneDesc is plain structured-clone-able data by contract
   (core/scene/types.ts), so it crosses postMessage as is; every typed array's
   buffer goes in the transfer list (no copy). With `cache` the worker first
   looks the description up in IndexedDB (app/cache.ts) and, on a miss,
   stores what it built — IDB clones the value synchronously inside put(),
   i.e. here, before the buffers are transferred away and without costing
   the main thread anything.
   ═══════════════════════════════════════════════════════════════════════════ */

import { buildScene } from '../../core/scene/build.ts';
import type { SceneDesc, WorldParams } from '../../core/scene/types.ts';
import { cacheGet, cacheOpen, cachePut, cacheWrite, setCacheEnabled } from '../cache.ts';

export interface SceneRequest {
  id: number;
  params: WorldParams;
  /** IndexedDB record key and the world that owns it; absent = uncached */
  cache?: { key: string; world: string };
}

export type SceneResponse =
  | { id: number; desc: SceneDesc; ms: number; cached: boolean; error?: undefined }
  | { id: number; error: string };

interface WorkerScope {
  onmessage: ((e: MessageEvent<SceneRequest>) => void) | null;
  postMessage(msg: SceneResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

/** Every distinct ArrayBuffer under `v` (typed arrays of the description). */
export function transferables(v: unknown, out = new Set<ArrayBuffer>(), seen = new Set<object>()): ArrayBuffer[] {
  if (v && typeof v === 'object' && !seen.has(v)) {
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      if (v.buffer instanceof ArrayBuffer) out.add(v.buffer);
    } else if (Array.isArray(v)) {
      for (const x of v) transferables(x, out, seen);
    } else {
      for (const k in v) transferables((v as Record<string, unknown>)[k], out, seen);
    }
  }
  return [...out];
}

/** Rough byte size of a description (cache budget): typed arrays + a guess for the rest. */
function sizeOf(desc: SceneDesc): number {
  let n = 0;
  for (const b of transferables(desc)) n += b.byteLength;
  return n + JSON.stringify(desc.materials).length + JSON.stringify(desc.images).length;
}

scope.onmessage = async (e: MessageEvent<SceneRequest>): Promise<void> => {
  const { id, params, cache } = e.data;
  try {
    const t0 = performance.now();
    let desc: SceneDesc | undefined;
    if (cache) {
      setCacheEnabled(true);
      desc = await cacheGet<SceneDesc>(cache.key);
      if (desc) {
        void cachePut(cache.world, [], [cache.key]);
        scope.postMessage({ id, desc, ms: performance.now() - t0, cached: true }, transferables(desc));
        return;
      }
    }
    desc = buildScene(params);
    const ms = performance.now() - t0;
    /* cacheWrite clones synchronously, so the buffers can be transferred
       right after it; the transaction finishes on its own */
    const db = cache ? await cacheOpen() : null;
    if (db && cache) void cacheWrite(db, cache.world, [{ key: cache.key, value: desc, bytes: sizeOf(desc) }]);
    scope.postMessage({ id, desc, ms, cached: false }, transferables(desc));
  } catch (err) {
    scope.postMessage({ id, error: String((err as Error)?.stack || err) });
  }
};
