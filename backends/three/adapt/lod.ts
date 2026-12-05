/* ═══════════════════════════════════════════════════════════════════════════
   LodSetDesc → per-chunk × per-level InstancedMesh, driven by the core's
   classifyLod (legacy js/world.js updateTreeLod):

   · one mesh per chunk and level, named `<level.role>.s<bucket>`, capacity =
     chunk.count, bounding sphere = chunk.sphere (legacy sectorSphere),
     frustumCulled; objects are created chunk-major (lod0, lod1, lod2 of a
     sector, then the next sector) like legacy;
   · before the first classification every instance sits on level 0 (legacy:
     "the world must be whole without a LOD pass");
   · update(camWorld, camStation, force): re-classifies only when the camera
     moved ≥ step in WORLD space since the last pass (legacy throttle), then
     copies matrices/colours into each level mesh and sets count/visible;
   · setFull(on): photo-mode switch — everything on level 0.

   Uploads (wave 6): a level mesh whose content is the same as after the
   previous pass (same count, same instance order) is skipped; otherwise only
   the used prefix (count · itemSize) of its matrix/colour/wind attributes is
   uploaded (addUpdateRange), not the whole chunk capacity.

   addNearSet(meshes) (render option grassNear): other sectored populations
   (grass tufts, blob decals) are drawn only within this set's `near` ring,
   classified on the same passes by the instance's own position (matrix
   translation, station space). Each such mesh gets its own compacted copy of
   its per-instance arrays — the SceneDesc arrays it wrapped stay untouched.
   ═══════════════════════════════════════════════════════════════════════════ */

import * as THREE from 'three';
import { classifyLod, createLodOut, lodNeedsUpdate, type LodOut } from '../../../core/scene/lod.ts';
import type { LodSetDesc } from '../../../core/scene/types.ts';
import { chunkBuckets } from './instancing.ts';

export interface ThreeLod {
  desc: LodSetDesc;
  /** meshes[chunk][level] */
  meshes: THREE.InstancedMesh[][];
  /** all meshes in creation (scene) order */
  objects: THREE.InstancedMesh[];
  /** returns true when a re-classification happened */
  update(camWorld: THREE.Vector3, camStation: THREE.Vector3, force?: boolean): boolean;
  setFull(on: boolean): void;
  readonly full: boolean;
  /** draw these instanced meshes only within the `near` ring (see header) */
  addNearSet(meshes: readonly THREE.InstancedMesh[]): void;
  /** meshes registered with addNearSet */
  readonly near: readonly THREE.InstancedMesh[];
}

/** Mark only the first `count` instances of a per-instance attribute for upload. */
export function uploadPrefix(a: THREE.BufferAttribute, count: number): void {
  a.clearUpdateRanges();
  a.addUpdateRange(0, count * a.itemSize);
  a.needsUpdate = true;
}

/** a[from, from + n) equals b[from, from + n) */
function sameRange(a: Uint32Array, b: Uint32Array, from: number, n: number): boolean {
  for (let i = from; i < from + n; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface NearMesh {
  im: THREE.InstancedMesh;
  /** the wrapped SceneDesc arrays (read only) */
  m: Float32Array;
  c: Float32Array | null;
  w: Float32Array | null;
  /** capacity */
  n: number;
  /** instances drawn by the last pass, and how many */
  idx: Uint32Array;
  prev: Uint32Array;
  prevN: number;
}

/** Own compacted copy of a per-instance attribute; returns the array it wrapped. */
function detach(a: THREE.BufferAttribute): Float32Array {
  const src = a.array as Float32Array;
  a.array = src.slice();
  return src;
}

export function createLod(desc: LodSetDesc, geos: THREE.BufferGeometry[], mats: THREE.Material[]): ThreeLod {
  const nL = desc.levels.length;
  const N = desc.matrices.length / 16;
  const buckets = chunkBuckets(desc.chunks);
  const meshes: THREE.InstancedMesh[][] = [];
  const objects: THREE.InstancedMesh[] = [];
  desc.chunks.forEach((ch, c) => {
    const row: THREE.InstancedMesh[] = [];
    for (let li = 0; li < nL; li++) {
      const im = new THREE.InstancedMesh(geos[li], mats[li], ch.count);
      im.name = desc.levels[li].role + '.s' + buckets[c];
      im.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(ch.count * 3), 3);
      /* per-instance wind (phase, amplitude), reordered with the matrices (tsl/wind.ts) */
      im.userData.b5Wind = new THREE.InstancedBufferAttribute(new Float32Array(ch.count * 2), 2);
      im.count = 0;
      im.boundingSphere = new THREE.Sphere(new THREE.Vector3(ch.sphere[0], ch.sphere[1], ch.sphere[2]), ch.sphere[3]);
      im.frustumCulled = true;
      row.push(im);
      objects.push(im);
    }
    /* level 0 holds the whole chunk until the first pass */
    const im0 = row[0];
    im0.instanceMatrix.array.set(desc.matrices.subarray(ch.start * 16, (ch.start + ch.count) * 16));
    (im0.instanceColor as THREE.InstancedBufferAttribute).array.set(desc.colors.subarray(ch.start * 3, (ch.start + ch.count) * 3));
    (im0.userData.b5Wind as THREE.InstancedBufferAttribute).array.set(desc.wind.subarray(ch.start * 2, (ch.start + ch.count) * 2));
    im0.count = ch.count;
    meshes.push(row);
  });

  const out: LodOut = createLodOut(desc);
  /* the previous pass per chunk × level (sentinel: nothing uploaded yet) */
  const prevCounts = new Uint32Array(out.counts.length).fill(0xffffffff);
  const prevOrder = new Uint32Array(out.order.length);
  const prev = [1e9, 1e9, 1e9];
  const cam = [0, 0, 0];
  let full = false;
  const M = desc.matrices, C = desc.colors, W = desc.wind;
  const nearMeshes: NearMesh[] = [];
  const nearList: THREE.InstancedMesh[] = [];
  const near2 = desc.near * desc.near;

  /* grassNear: compact the instances within the near ring (or all when full) */
  const passNear = (cx: number, cy: number, cz: number): void => {
    for (const nm of nearMeshes) {
      const { im, m, c, w, idx } = nm;
      let k = 0;
      for (let i = 0; i < nm.n; i++) {
        const dx = m[i * 16 + 12] - cx, dy = m[i * 16 + 13] - cy, dz = m[i * 16 + 14] - cz;
        if (full || dx * dx + dy * dy + dz * dz < near2) idx[k++] = i;
      }
      if (k === nm.prevN && sameRange(idx, nm.prev, 0, k)) continue;
      nm.prev.set(idx.subarray(0, k));
      nm.prevN = k;
      const mm = im.instanceMatrix.array as Float32Array;
      const cc = c ? (im.instanceColor as THREE.InstancedBufferAttribute).array as Float32Array : null;
      const wa = w ? im.userData.b5Wind as THREE.InstancedBufferAttribute : null;
      const ww = wa ? wa.array as Float32Array : null;
      for (let i = 0; i < k; i++) {
        const src = idx[i];
        for (let j = 0; j < 16; j++) mm[i * 16 + j] = m[src * 16 + j];
        if (cc && c) { cc[i * 3] = c[src * 3]; cc[i * 3 + 1] = c[src * 3 + 1]; cc[i * 3 + 2] = c[src * 3 + 2]; }
        if (ww && w) { ww[i * 2] = w[src * 2]; ww[i * 2 + 1] = w[src * 2 + 1]; }
      }
      im.count = k;
      if (k) {
        uploadPrefix(im.instanceMatrix, k);
        if (cc) uploadPrefix(im.instanceColor as THREE.InstancedBufferAttribute, k);
        if (wa) uploadPrefix(wa, k);
      }
      im.visible = k > 0;
    }
  };

  const lod: ThreeLod = {
    desc, meshes, objects,
    near: nearList,
    get full() { return full; },
    update(camWorld, camStation, force = false) {
      cam[0] = camWorld.x; cam[1] = camWorld.y; cam[2] = camWorld.z;
      if (!force && !lodNeedsUpdate(prev, cam, desc.step)) return false;
      prev[0] = cam[0]; prev[1] = cam[1]; prev[2] = cam[2];
      classifyLod(desc, [camStation.x, camStation.y, camStation.z], full, out);
      desc.chunks.forEach((ch, c) => {
        for (let li = 0; li < nL; li++) {
          const im = meshes[c][li];
          const ci = c * nL + li;
          const cnt = out.counts[ci];
          const base = li * N + ch.start;
          /* same instances in the same order as the last pass: nothing to copy or upload */
          if (cnt === prevCounts[ci] && sameRange(out.order, prevOrder, base, cnt)) continue;
          prevCounts[ci] = cnt;
          prevOrder.set(out.order.subarray(base, base + cnt), base);
          const mm = im.instanceMatrix.array as Float32Array;
          const ca = im.instanceColor as THREE.InstancedBufferAttribute;
          const cc = ca.array as Float32Array;
          const wa = im.userData.b5Wind as THREE.InstancedBufferAttribute;
          const ww = wa.array as Float32Array;
          for (let i = 0; i < cnt; i++) {
            const src = out.order[base + i];
            for (let j = 0; j < 16; j++) mm[i * 16 + j] = M[src * 16 + j];
            cc[i * 3] = C[src * 3]; cc[i * 3 + 1] = C[src * 3 + 1]; cc[i * 3 + 2] = C[src * 3 + 2];
            ww[i * 2] = W[src * 2]; ww[i * 2 + 1] = W[src * 2 + 1];
          }
          im.count = cnt;
          /* only the used prefix goes to the GPU (an empty level draws nothing) */
          if (cnt) {
            uploadPrefix(im.instanceMatrix, cnt);
            uploadPrefix(ca, cnt);
            uploadPrefix(wa, cnt);
          }
          im.visible = cnt > 0;
        }
      });
      if (nearMeshes.length) passNear(camStation.x, camStation.y, camStation.z);
      return true;
    },
    setFull(on) {
      full = !!on;
      prev[0] = prev[1] = prev[2] = 1e9;       // force the next pass
    },
    addNearSet(list) {
      for (const im of list) {
        const n = im.instanceMatrix.count;
        const wa = im.userData.b5Wind as THREE.InstancedBufferAttribute | undefined;
        nearMeshes.push({
          im, n,
          m: detach(im.instanceMatrix),
          c: im.instanceColor ? detach(im.instanceColor) : null,
          w: wa ? detach(wa) : null,
          idx: new Uint32Array(n), prev: new Uint32Array(n), prevN: -1
        });
        nearList.push(im);
      }
    }
  };
  return lod;
}
