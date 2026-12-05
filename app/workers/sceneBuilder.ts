/* ═══════════════════════════════════════════════════════════════════════════
   Scene builder: core buildScene(params) in a module worker
   (scene.worker.ts), so the main thread stays free while the description is
   built (hundreds of ms on a TV box CPU). One worker, kept for rebuilds.

   build(params, cache?) → SceneDesc, or null when the worker is unavailable
   (no Worker support, failed to load, crashed): the caller then builds on
   the main thread. Errors thrown by buildScene itself are rethrown.
   ═══════════════════════════════════════════════════════════════════════════ */

import type { SceneDesc, WorldParams } from '../../core/scene/types.ts';
import type { SceneRequest, SceneResponse } from './scene.worker.ts';

export interface SceneBuilder {
  build(params: WorldParams, cache?: SceneRequest['cache']): Promise<SceneDesc | null>;
  dispose(): void;
}

interface Pending { resolve: (d: SceneDesc | null) => void; reject: (e: Error) => void }

export function createSceneBuilder(): SceneBuilder {
  let worker: Worker | null = null;
  let broken = typeof Worker === 'undefined';
  const pending = new Map<number, Pending>();
  let nextId = 1;

  /* a worker that fails to load or crashes: everything in flight goes back
     to the caller (null ⇒ build on the main thread), later calls too */
  const fallBack = (why: unknown): void => {
    if (broken) return;
    broken = true;
    console.warn('sceneBuilder: worker unavailable, building on the main thread:', why);
    worker?.terminate();
    worker = null;
    for (const [id, p] of pending) { pending.delete(id); p.resolve(null); }
  };

  const spawn = (): Worker | null => {
    if (worker || broken) return worker;
    try {
      const w = new Worker(new URL('./scene.worker.ts', import.meta.url), { type: 'module', name: 'scene' });
      w.onmessage = (e: MessageEvent<SceneResponse>): void => {
        const r = e.data;
        const p = pending.get(r.id);
        if (!p) return;
        pending.delete(r.id);
        if (r.error !== undefined) p.reject(new Error(`scene worker: ${r.error}`));
        else p.resolve(r.desc);
      };
      w.onerror = (e: ErrorEvent): void => { e.preventDefault(); fallBack(e.message || e); };
      worker = w;
    } catch (e) {
      fallBack(e);
    }
    return worker;
  };

  return {
    build(params, cache) {
      const w = spawn();
      if (!w) return Promise.resolve(null);
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        const msg: SceneRequest = { id, params, ...(cache ? { cache } : {}) };
        w.postMessage(msg);
      });
    },
    dispose() {
      worker?.terminate();
      worker = null;
      for (const [id, p] of pending) { pending.delete(id); p.resolve(null); }
    }
  };
}
