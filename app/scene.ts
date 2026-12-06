import * as THREE from 'three';
import { CONFIG } from './cfg.ts';
import {
  app, renderer, scene, camera, world, worldGroup, setWorld, currentQuality, worldRenderOptions
} from './state.ts';
import { applyPalette } from './palette.ts';
import { ride } from './ride.ts';
import { buildScene } from '../core/scene/build.ts';
import type { QualityId, SceneDesc, WorldParams } from '../core/scene/types.ts';
import { TEX } from '../core/textures/ids.ts';
import { specKey } from '../core/textures/index.ts';
import { lightingAt } from '../core/lighting/phases.ts';
import { createThreeWorld, type ThreeWorld } from '../backends/three/adapt/sceneGraph.ts';
import { fillTexture } from '../backends/three/adapt/textures.ts';
import { loadNodeMaterials } from '../backends/three/materials/load.ts';
import { isWebGPURenderer } from '../backends/three/renderer.ts';
import { createTexturePool, type CacheScope, type TexturePool } from './workers/texturePool.ts';
import { createSceneBuilder, type SceneBuilder } from './workers/sceneBuilder.ts';
import { CODE_ID, cacheEnabled } from './cache.ts';
import { setCollider } from '../js/controls.js';
import { postChainOn } from '../js/photo.js';

/* ═══════════════════════════════════════════════════════════════════════════
   МИР: core buildScene(params) → backends/three createThreeWorld.

   Пересборка при смене качества, сезона, зерна, насыщенности, зелени.
   Порядок (заставка Android TV поднимает страницу с нуля при каждом запуске,
   поэтому всё, что можно, ушло из главного потока и с первого кадра):

   1. описание мира строит worker (app/workers/scene.worker.ts), он же
      берёт его из кэша IndexedDB (app/cache.ts); worker недоступен —
      строим здесь же, синхронно;
   2. createThreeWorld, пиксели текстур — пул workers, тоже через кэш;
   3. прогрев: текстуры заливаются в GPU, программы шейдеров компилируются
      асинхронно (compileAsync, KHR_parallel_shader_compile) — новый мир
      ещё не на экране, рисуется прежний (при запуске — заставка);
   4. подмена. Запрос, который успел устареть (настройку крутанули ещё раз),
      выбрасывается после каждого ожидания.

   Карты воды для фото-режима (TEX.waterRough / waterNormal) ни один
   материал растра не использует: они считаются по требованию —
   preparePhotoWater() перед запуском прежнего трассировщика пути.

   Метки для замера запуска (app/bench.ts): 'b5:scene-desc', 'b5:textures',
   'b5:compiled' — один раз, на первой сборке.
   ═══════════════════════════════════════════════════════════════════════════ */
let pool: TexturePool | null = null;
let builder: SceneBuilder | null = null;
export let photoScene: SceneDesc | null = null;
/** мир, к которому относятся photoScene и его записи в кэше */
let photoScope: CacheScope | null = null;
export const photoImages = (specs: Parameters<TexturePool['generate']>[0]) =>
  pool!.generate(specs, { clear: true, scope: photoScope });
let generation = 0;

/** Сколько мс подряд заливать текстуры в GPU при пересборке, пока прежний
    мир на экране; дальше уступаем кадр (при запуске — всё сразу) */
const UPLOAD_SLICE_MS: number = CONFIG.CACHE.uploadSliceMs;
/** Кадр может и не прийти (вкладка скрыта) — не ждём его дольше, мс */
const FRAME_WAIT_MS: number = CONFIG.CACHE.frameWaitMs;

/** Параметры мира из CONFIG, который правят настройки (и prefs при запуске) */
export function worldParams(): WorldParams {
  return {
    seed: CONFIG.SEED >>> 0,
    quality: currentQuality() as QualityId,
    season: CONFIG.SEASON,
    saturation: CONFIG.SATURATION,
    greenK: CONFIG.GREEN_K
  };
}

/** Кэш включён: только в сборке (там есть отпечаток ядра), не при ?nocache */
const useCache = (): boolean =>
  import.meta.env.PROD && cacheEnabled() && !new URLSearchParams(location.search).has('nocache');

/** Ключ мира в кэше: код ядра + все параметры, от которых зависит генерация */
const worldKey = (p: WorldParams): string =>
  `${CODE_ID}|${p.seed}|${p.season}|${p.quality}|${p.saturation}|${p.greenK}`;

const marked = new Set<string>();
function markOnce(name: string): void {
  if (marked.has(name)) return;
  marked.add(name);
  performance.mark?.(name);
}

const nextFrame = (): Promise<void> => new Promise(resolve => {
  const t = setTimeout(resolve, FRAME_WAIT_MS);
  requestAnimationFrame(() => { clearTimeout(t); resolve(); });
});

/** Описание мира: worker (с кэшем), при его отказе — здесь же */
async function sceneDesc(params: WorldParams): Promise<SceneDesc> {
  builder ??= createSceneBuilder();
  const world = useCache() ? worldKey(params) : null;
  try {
    const d = await builder.build(params, world ? { key: `desc|${world}`, world } : undefined);
    if (d) return d;
  } catch (e) {
    console.warn('scene: worker failed, building on the main thread:', e);
  }
  /* запасной путь — как было до worker: по текущим настройкам. Если они
     успели смениться, этот запрос всё равно устарел и будет выброшен */
  return buildScene(worldParams());
}

/** Ключ мира для кэша текстур — по тому, из чего описание построено на самом деле */
const scopeOf = (desc: SceneDesc): CacheScope | null => useCache() ? { world: worldKey(desc.params) } : null;

/** То, что настройки уже сказали прежнему миру (до прогрева и ещё раз при подмене) */
function configure(next: ThreeWorld): void {
  next.stationGroup.rotation.z = worldGroup.rotation.z;
  next.mirror = app.mirrorOn;
  next.windUniforms.uWind.value = app.windNow;
  next.setTraffic(app.trafficOn);
  next.setLiftInside(ride.on);
}

/* ─── прогрев ───
   Классический WebGLRenderer: compileAsync по временной сцене с туманом и
   светом нового мира. Ключ программы three — набор параметров (число
   источников, туман, цветовое пространство вывода…), а не сами объекты,
   поэтому после переезда групп в настоящую сцену те же программы берутся из
   кэша. Параметры зависят и от цели рендера: в буфер цепочки js/photo.js
   (сглаживание, свечение, лучи) идёт линейный вывод без тонмаппинга, на
   канвас — sRGB с ACES; цель берём ту же, что возьмёт кадр.

   WebGPURenderer: только заливка текстур. Его кэш узлов завязан на саму
   сцену (lightsNode, окружение) и на цель прохода RenderPipeline (MRT
   скорости для TAA), компиляция по временной сцене собрала бы другие
   варианты шейдеров — зря потраченная работа. */
let warmTarget: THREE.WebGLRenderTarget | null = null;

/** Кадр классического пути идёт через цепочку js/photo.js (рендер сцены в
    буфер HalfFloat)? Спрашиваем саму цепочку: прогрев к этому моменту
    всегда после initSettings (сборка мира асинхронна), а подпись
    сглаживания в app.aaLabel — текст для человека, не состояние. */
const classicViaPost = (): boolean => postChainOn();

async function warmUp(next: ThreeWorld, staging: THREE.Scene, boot: boolean): Promise<void> {
  let t0 = performance.now();
  for (const id of next.textures.ids()) {
    const t = next.textures.get(id);
    if (!t || t.version === 0) continue;
    renderer.initTexture(t);
    if (!boot && performance.now() - t0 > UPLOAD_SLICE_MS) {
      await nextFrame();
      t0 = performance.now();
    }
  }
  if (isWebGPURenderer(renderer)) return;
  const gl = renderer;
  const prev = gl.getRenderTarget();
  if (classicViaPost()) {
    warmTarget ??= new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    gl.setRenderTarget(warmTarget);
  } else gl.setRenderTarget(null);
  /* compile() внутри compileAsync синхронный: цель можно вернуть сразу */
  let ready: Promise<unknown>;
  try { ready = gl.compileAsync(staging, camera); } finally { gl.setRenderTarget(prev); }
  await ready;
}

/** Пересобрать мир. true — новый мир на месте, false — запрос устарел. */
export async function rebuild(): Promise<boolean> {
  const my = ++generation;
  const boot = !world;
  const desc = await sceneDesc(worldParams());
  if (my !== generation) return false;
  markOnce('b5:scene-desc');

  pool ??= createTexturePool();
  const scope = scopeOf(desc);
  /* область кэша пул запоминает в начале generate(), а его вызывает
     createThreeWorld синхронно — чужая пересборка её не перебьёт */
  pool.setCacheScope(scope);
  const nodeMaterials = isWebGPURenderer(renderer) ? await loadNodeMaterials() : undefined;
  if (my !== generation) return false;
  const next = createThreeWorld(desc, renderer, {
    textures: 'pool', pool,
    render: worldRenderOptions(),
    ...(nodeMaterials ? { nodeMaterials } : {})
  });
  try {
    await next.ready;
  } catch (e) {
    next.dispose();
    throw e;
  }
  if (my !== generation) { next.dispose(); return false; }
  markOnce('b5:textures');

  /* прогрев во временной сцене: прежний мир (или заставка) пока на экране */
  const staging = new THREE.Scene();
  staging.fog = next.fog;
  staging.background = next.background;
  staging.add(next.stationGroup, next.sceneGroup);
  configure(next);
  next.applyLighting(lightingAt(app.phase));
  next.stationGroup.updateMatrixWorld(true);
  next.setDetailFull(app.detailFull, camera);
  next.update(0, camera);
  try {
    await warmUp(next, staging, boot);
  } catch (e) {
    /* не вышло — программы соберутся на первом кадре, как раньше */
    console.warn('scene: warm-up failed:', e);
  }
  if (my !== generation) { next.dispose(); return false; }
  markOnce('b5:compiled');

  /* станция продолжает вращаться с того же угла (за прогрев она повернулась) */
  configure(next);
  world?.dispose();
  scene.add(next.stationGroup, next.sceneGroup);
  scene.fog = next.fog;
  scene.background = next.background;
  setWorld(next);
  photoScene = desc;
  photoScope = scope;

  applyPalette(app.phase);
  /* раскладку деревьев зовём сразу: до неё уровни детализации пусты */
  next.stationGroup.updateMatrixWorld(true);
  next.setDetailFull(app.detailFull, camera);
  /* камера сталкивается с корпусом: рельеф холмов настоящий */
  setCollider(next.collider);
  return true;
}

/**
 * Карты воды для прежнего трассировщика пути (js/pathtrace.js подменяет ими
 * шероховатость и рябь корпуса). Растр их не использует, поэтому при сборке
 * мира они не считаются: здесь — при первом запуске пути в этом мире.
 */
export async function preparePhotoWater(): Promise<void> {
  const w = world, desc = photoScene;
  if (!w || !desc) return;
  const want: [THREE.DataTexture, SceneDesc['images'][string]][] = [];
  for (const id of [TEX.waterRough, TEX.waterNormal]) {
    const d = desc.images[id];
    const t = d ? w.textures.get(id) : null;
    if (!t || t.version > 0) continue;
    if (d.data) fillTexture(t, { width: d.width, height: d.height, data: d.data });
    else want.push([t, d]);
  }
  if (!want.length) return;
  pool ??= createTexturePool();
  const px = await pool.generate(want.map(([, d]) => d.source), { clear: true, scope: photoScope });
  if (world !== w) return;
  for (const [t, d] of want) {
    const im = px.get(specKey(d.source));
    if (im) fillTexture(t, im);
  }
}

/** Ветер в шейдере: запоминается и для следующего мира */
export function setWind(v: number) {
  app.windNow = v;
  if (world) world.windUniforms.uWind.value = v;
}

/** Деревья на полной детализации (фото-режим) */
export function setDetailFull(on: boolean) {
  app.detailFull = on;
  world?.setDetailFull(on, camera);
}
