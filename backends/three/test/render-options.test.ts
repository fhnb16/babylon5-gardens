/* ═══════════════════════════════════════════════════════════════════════════
   Render options (adapt/render-options.ts, wave 6 TV profiles) and the
   upload/allocation changes that came with them — classic flavour, no GPU:

   · no options / {} / every switch explicitly on → the hull program source,
     defines and cache key are exactly the legacy ones (pinned FNV hashes of
     the patched ShaderLib.physical source, three 0.187.0);
   · TV0 options → one axis light carrying the whole row's brightness, a hull
     variant without ripple and mirror (defines + distinct cache key), far
     crowns on the opaque mid level, tufts/blobs only within the near ring;
   · LOD passes upload only the used prefix and skip unchanged levels;
   · traffic / lift meshes of one key share a single instanceMatrix attribute.
   ═══════════════════════════════════════════════════════════════════════════ */

import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { buildScene, defaultParams } from '../../../core/scene/build.ts';
import { lightingAt } from '../../../core/lighting/phases.ts';
import { createThreeWorld, type ThreeWorld, type ThreeWorldOptions } from '../adapt/sceneGraph.ts';
import type { WorldRenderOptions } from '../adapt/render-options.ts';

const stub = { capabilities: { getMaxAnisotropy: () => 8 } };
const TV0: WorldRenderOptions = { lights: 1, ripple: false, mirror: false, spars: true, crownsOpaque: true, grassNear: true };

const fnv = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
};

function world(quality: 'LOW' | 'HIGH', opts: ThreeWorldOptions = {}): ThreeWorld {
  return createThreeWorld(buildScene(defaultParams(quality)), stub, { textures: 'none', collider: false, ...opts });
}

/** the hull program as three would compile it: source after onBeforeCompile, defines, cache key */
function hullProgram(w: ThreeWorld): { vs: string; fs: string; defines: string; key: string } {
  const m = w.materials.get('w.hull') as THREE.MeshStandardMaterial;
  const lib = THREE.ShaderLib.physical;
  const s = { uniforms: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader } as unknown as THREE.WebGLProgramParametersWithUniforms;
  m.onBeforeCompile(s, {} as THREE.WebGLRenderer);
  return { vs: s.vertexShader, fs: s.fragmentShader, defines: JSON.stringify(m.defines), key: m.customProgramCacheKey() };
}

const meshesOf = (w: ThreeWorld, role: string): THREE.InstancedMesh[] => (w.objects.get(role) ?? []) as THREE.InstancedMesh[];
const drawn = (list: THREE.InstancedMesh[]): number => list.reduce((a, m) => a + (m.visible ? m.count : 0), 0);
const capacity = (list: THREE.InstancedMesh[]): number => list.reduce((a, m) => a + m.instanceMatrix.count, 0);

/** camera at teleport-like height over the floor, station rotation 0 */
const camAt = (x: number, y: number, z: number): THREE.PerspectiveCamera => {
  const c = new THREE.PerspectiveCamera(62, 16 / 9, 0.2, 1000);
  c.position.set(x, y, z);
  c.updateMatrixWorld(true);
  return c;
};

describe('render options: default is untouched', () => {
  test('hull program: no options, {} and all-on are the legacy source (pinned hashes)', () => {
    const progs = [undefined, {}, { ripple: true, mirror: true, spars: true }].map(render => {
      const w = world('LOW', render ? { render } : {});
      const p = hullProgram(w);
      w.dispose();
      return p;
    });
    for (const p of progs) expect(p).toEqual(progs[0]);
    /* captured from the pre-wave-6 patch (three 0.187.0 ShaderLib.physical) */
    expect(fnv(progs[0].vs)).toBe('aae0c087');
    expect(fnv(progs[0].fs)).toBe('6827a81c');
    expect(progs[0].key).toBe('b5-hull-ra');
    expect(progs[0].defines).toBe('{"STANDARD":""}');
  });

  test('no options: every axis light, the alpha-tested far crowns, full tufts/blobs', () => {
    const w = world('LOW');
    const sc = buildScene(defaultParams('LOW'));
    expect(w.lights.points.length).toBe(sc.rasterLights.pointZ.length);
    expect(w.lights.perLightScale).toBe(sc.rasterLights.perLightScale);
    expect((w.materials.get('w.crowns.lod2') as THREE.Material).alphaTest).toBe(0.5);
    w.update(0, camAt(0, 45, 0));
    for (const role of ['tufts', 'blob']) expect(drawn(meshesOf(w, role))).toBe(capacity(meshesOf(w, role)));
    w.dispose();
  });
});

describe('render options: TV0', () => {
  test('lights: the middle axis light carries the whole row', () => {
    const base = world('LOW'), tv = world('LOW', { render: TV0 });
    base.applyLighting(lightingAt(0));
    tv.applyLighting(lightingAt(0));
    expect(tv.lights.points.length).toBe(1);
    const zs = base.lights.points.map(l => l.position.z);
    expect(tv.lights.points[0].position.z).toBe(zs[(zs.length - 1) >> 1]);
    const sum = (w: ThreeWorld): number => w.lights.points.reduce((a, l) => a + l.intensity, 0);
    expect(sum(tv)).toBeCloseTo(sum(base), 9);
    /* the scene holds exactly world.lights.points (app/palette.ts counts them) */
    const inScene: THREE.PointLight[] = [];
    tv.sceneGroup.traverse(o => { if ((o as THREE.PointLight).isPointLight) inScene.push(o as THREE.PointLight); });
    expect(inScene.length).toBe(tv.lights.points.length);
    inScene.forEach((l, i) => expect(l).toBe(tv.lights.points[i]));
    base.dispose(); tv.dispose();
  });

  test('hull variant: no ripple / mirror code, defines present, cache key differs', () => {
    const base = world('LOW'), tv = world('LOW', { render: TV0 });
    const p0 = hullProgram(base), p1 = hullProgram(tv);
    expect(p1.key).not.toBe(p0.key);
    expect(p1.key).toBe('b5-hull-noripple-nomirror-ra');
    expect(JSON.parse(p1.defines)).toEqual({ STANDARD: '', B5_HULL_NO_RIPPLE: '', B5_HULL_NO_MIRROR: '' });
    expect(p0.fs).toMatch(/rip \+= vec2/);
    expect(p1.fs).not.toMatch(/rip \+= vec2|uMirror > 0\.001|texture2D\( map, huv \)/);
    /* still the rest of the patch: mask, foam, truss shadow, city glow, wet roughness */
    for (const s of ['hullMask = texture2D( uMask', 'uSparShade * zt *', 'totalEmissiveRadiance += uCityGlow',
      'roughnessFactor = mix( roughnessFactor, mix( 0.045, 0.20, wFar )']) expect(p1.fs).toContain(s);
    /* spars: false drops the truss loop; mirror without ripple keeps a flat water normal */
    const ns = world('LOW', { render: { spars: false, ripple: false } });
    const p2 = hullProgram(ns);
    expect(p2.fs).not.toContain('uSparShade * zt *');
    expect(p2.fs).toContain('uMirror > 0.001');
    expect(p2.fs).toContain('float amp = 0.0;');
    expect(p2.key).toBe('b5-hull-noripple-nospars-ra');
    for (const w of [base, tv, ns]) w.dispose();
  });

  test('crownsOpaque: the far level draws the opaque mid crown, names unchanged', () => {
    const base = world('LOW'), tv = world('LOW', { render: TV0 });
    const far = (w: ThreeWorld): THREE.InstancedMesh[] => w.lods[0].meshes.map(row => row[2]);
    const mid = (w: ThreeWorld): THREE.InstancedMesh[] => w.lods[0].meshes.map(row => row[1]);
    expect(far(tv).map(m => m.name)).toEqual(far(base).map(m => m.name));
    for (const [i, m] of far(tv).entries()) {
      expect(m.material).toBe(mid(tv)[i].material);
      expect(m.geometry).toBe(mid(tv)[i].geometry);
      const mat = m.material as THREE.Material;
      expect([mat.alphaTest, mat.transparent, mat.side, mat.alphaToCoverage]).toEqual([0, false, THREE.FrontSide, false]);
    }
    expect(tv.materials.has('w.crowns.lod2')).toBe(false);
    base.dispose(); tv.dispose();
  });

  test('grassNear: tufts and blobs only within the near ring; photo mode draws all', () => {
    const w = world('LOW', { render: TV0 });
    const lod = w.lods[0];
    const sc = buildScene(defaultParams('LOW'));
    const blobs = sc.meshes.find(m => m.role === 'blob')!.instances!.matrices;
    const cam = camAt(0, 45, 0);
    w.update(0, cam);
    const camS = cam.position.clone();
    const near2 = lod.desc.near * lod.desc.near;
    for (const role of ['tufts', 'blob']) {
      const list = meshesOf(w, role);
      for (const m of list) expect(lod.near.includes(m)).toBe(true);
      const n = drawn(list);
      expect(n).toBeGreaterThan(0);
      expect(n).toBeLessThan(capacity(list) / 2);
      for (const m of list) {
        const a = m.instanceMatrix.array as Float32Array;
        for (let i = 0; i < m.count; i++) {
          const d2 = (a[i * 16 + 12] - camS.x) ** 2 + (a[i * 16 + 13] - camS.y) ** 2 + (a[i * 16 + 14] - camS.z) ** 2;
          expect(d2).toBeLessThan(near2);
        }
      }
    }
    /* the SceneDesc arrays stay untouched (the meshes compact their own copies) */
    expect(blobs).toEqual(buildScene(defaultParams('LOW')).meshes.find(m => m.role === 'blob')!.instances!.matrices);
    w.setDetailFull(true, cam);
    for (const role of ['tufts', 'blob']) expect(drawn(meshesOf(w, role))).toBe(capacity(meshesOf(w, role)));
    w.dispose();
  });
});

describe('uploads', () => {
  test('LOD passes upload only the used prefix and skip unchanged levels', () => {
    const w = world('HIGH');
    const lod = w.lods[0];
    const cam = camAt(0, 45, 0);
    w.update(0, cam);
    let checked = 0;
    for (const row of lod.meshes) {
      for (const m of row) {
        if (!m.count) { expect(m.visible).toBe(false); continue; }
        expect(m.instanceMatrix.updateRanges).toEqual([{ start: 0, count: m.count * 16 }]);
        expect(m.instanceColor!.updateRanges).toEqual([{ start: 0, count: m.count * 3 }]);
        expect((m.userData.b5Wind as THREE.BufferAttribute).updateRanges).toEqual([{ start: 0, count: m.count * 2 }]);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
    /* a forced pass from the same spot changes nothing: no new uploads */
    const versions = lod.objects.map(m => m.instanceMatrix.version);
    w.setDetailFull(false, cam);
    expect(lod.objects.map(m => m.instanceMatrix.version)).toEqual(versions);
    /* moving the camera re-uploads only the levels whose instances changed */
    cam.position.set(0, 45, 60);
    w.update(0, cam);
    const changed = lod.objects.filter((m, i) => m.instanceMatrix.version !== versions[i]).length;
    expect(changed).toBeGreaterThan(0);
    expect(changed).toBeLessThan(lod.objects.length);
    w.dispose();
  });

  test('dynamics: the meshes of a key share one instanceMatrix (one upload per frame)', () => {
    const w = world('LOW');
    for (const k of ['traffic', 'lifts'] as const) {
      const list = w.dynamics.meshes[k];
      if (!list.length) continue;
      expect(new Set(list.map(m => m.instanceMatrix)).size).toBe(1);
      expect(list[0].instanceMatrix.array).toBe(w.dynamics.arrays[k]);
    }
    expect(w.dynamics.meshes.lifts.length).toBeGreaterThan(1);
    const v0 = w.dynamics.meshes.lifts[0].instanceMatrix.version;
    w.update(0.1, camAt(0, 45, 0));
    expect(w.dynamics.meshes.lifts[0].instanceMatrix.version).toBe(v0 + 1);
    w.dispose();
  });
});
