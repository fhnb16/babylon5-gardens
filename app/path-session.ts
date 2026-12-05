import * as legacy from '../js/pathtrace.js';
import { app, camera, renderer, world, worldGroup } from './state.ts';
import { photoScene, photoImages } from './scene.ts';
import { ride } from './ride.ts';
import { snapshotForPath } from '../pathtracer/scene-snapshot.ts';
import { tracerLightingAt } from '../pathtracer/config.ts';
import { pathSurface } from './boot.ts';
import type { PtDevice } from '../pathtracer/device.ts';
import type { OidnModuleLike } from '../pathtracer/oidn.ts';
import { CONFIG } from './cfg.ts';
import { isMobile } from '../js/controls.js';

/* Вывод пути в цепочку WebGPU (path-output.ts тянет three/webgpu) и
   устройство трассировщика грузятся только при запуске пути: обычному
   классическому запуску они не нужны и в стартовый чанк не попадают. */
type Tracer = typeof import('../pathtracer/index.ts');
type PathOutputModule = typeof import('../backends/three/post/path-output.ts');
let tracer: Tracer | null = null;
let standalone: PtDevice | null = null;
let active: Tracer | null = null;
let overlay: HTMLCanvasElement | null = null;
let sink: ReturnType<PathOutputModule['pathOutput']> | null = null;

/* Веса OIDN: большие (точнее) на ПК, малые на телефонах и в Android-приложении
   (APK везёт только малые). Нет большого файла (404, не скачан) — малые. */
const OIDN_SMALL = 'rt_hdr_alb_nrm_small.tza';
const OIDN_LARGE = 'rt_hdr_alb_nrm.tza';
const oidnUrl = (file: string) => new URL('oidn/' + file, document.baseURI).href;
const oidnWeights = () => oidnUrl(isMobile || window.GardensAndroid ? OIDN_SMALL : OIDN_LARGE);
async function loadOidn(): Promise<OidnModuleLike> {
  const mod: OidnModuleLike = await import('oidn-webgpu');
  return {
    async initUNetFromURL(url, backend, opts) {
      try {
        return await mod.initUNetFromURL(url, backend, opts);
      } catch (e) {
        const small = oidnUrl(OIDN_SMALL);
        if (url === small) throw e;
        console.warn('OIDN: large weights unavailable, using the small ones:', e);
        return await mod.initUNetFromURL(small, backend, opts);
      }
    }
  };
}
let generation = 0;
let scale = 0;
let noise = CONFIG.PATH.noise;
let pathPhase = 0;
export let pathStarting = false;
export let pt: Tracer['pt'] | typeof legacy.pt = legacy.pt;

export const modernPath = () => active;
export const overlayPath = () => overlay;
export const samplesNeeded = () => (active ?? legacy).samplesNeeded();
export const pathClock = () => (active ?? legacy).pathClock();
export function pathLabel() {
  if (active?.pt.error) detach();
  return (active ?? legacy).pathLabel();
}
export const noiseNow = () => (active ?? legacy).noiseNow();
export function pathStep() {
  if (overlay && renderer.domElement.width !== overlay.width) overlay.width = renderer.domElement.width;
  if (overlay && renderer.domElement.height !== overlay.height) overlay.height = renderer.domElement.height;
  return (active ?? legacy).pathStep();
}
export function setNoiseTarget(value: number) {
  noise = value;
  legacy.setNoiseTarget(value);
  tracer?.setNoiseTarget(value);
}
export function setPathScale(value: number) {
  scale = value;
  legacy.setPathScale(value);
  tracer?.setPathScale(value);
}
function pathExposure() {
  return CONFIG.PATH.exposure / CONFIG.PATH.exposureReference;
}
function pathLighting() {
  const lighting = tracerLightingAt(pathPhase);
  lighting.phys.tubeNits *= CONFIG.PATH.sunEmit / CONFIG.PATH.sunEmitReference;
  return lighting;
}
export function setPathExposure() {
  active?.setPathExposure(pathExposure());
}
export function setPathSun() {
  if (active) active.setPathLighting(pathLighting());
  else legacy.updatePathSun();
}
function readCamera() {
  return { position: camera.position.toArray(), orientation: camera.quaternion.toArray(), rotation: worldGroup.rotation.z, fov: camera.fov };
}
function pathCamera(t: Tracer, frame = readCamera()) {
  return { pose: t.stationPose(frame.position, frame.orientation, frame.rotation), fovY: frame.fov };
}
export function pathCameraMoved() {
  if (active) active.pathCameraMoved(pathCamera(active));
  else legacy.pathCameraMoved();
}
function detach() {
  sink?.dispose(); sink = null;
  overlay?.remove(); overlay = null;
}
export function stopPath() {
  generation++;
  pathStarting = false;
  detach();
  (active ?? legacy).stopPath();
  active = null;
  pt = legacy.pt;
}

/** null selects the classic renderer's legacy tracer on a WebGL-only device. */
export async function startModern(onPhase: (msg: string) => void): Promise<boolean | null> {
  if (!photoScene || !world) return false;
  const gen = ++generation;
  pathStarting = true;
  try {
    const shared = pathSurface();
    if (!shared && !navigator.gpu) return null;
    const scene = snapshotForPath(photoScene, world.dynamics.arrays, world.trafficOn, ride.on);
    const frame = readCamera();
    const phase = app.phase;
    let device = shared?.device;
    if (!device) {
      try {
        const { createDevice } = await import('../pathtracer/device.ts');
        if (!standalone || standalone.isLost()) standalone = await createDevice();
        device = standalone;
      } catch { return null; }
    }
    const t = tracer ??= await import('../pathtracer/index.ts');
    const out: PathOutputModule | null = shared ? await import('../backends/three/post/path-output.ts') : null;
    if (gen !== generation) return false;
    active = t;
    pathPhase = phase;
    pt = t.pt;
    t.setNoiseTarget(noise);
    t.setPathScale(scale);
    if (shared && out) sink = out.pathOutput(shared.post, renderer.toneMappingExposure);
    else {
      overlay = t.createOverlayCanvas(renderer.domElement.parentElement!);
      overlay.width = renderer.domElement.width;
      overlay.height = renderer.domElement.height;
    }
    const result = await t.startPath(scene, pathCamera(t, frame), {
      canvas: overlay ?? renderer.domElement, device, presentHdr: sink?.present,
      images: photoImages, lighting: pathLighting(), exposure: pathExposure(), onPhase,
      maxDepth: isMobile ? CONFIG.PATH.mobileBounces : CONFIG.PATH.bounces,
      oidn: { load: loadOidn, weightsUrl: oidnWeights() }
    });
    if (gen === generation && !result) detach();
    return result;
  } finally { if (gen === generation) pathStarting = false; }
}
