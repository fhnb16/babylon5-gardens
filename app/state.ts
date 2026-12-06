import * as THREE from 'three';
import { CONFIG } from './cfg.ts';
import { TAU } from '../core/math/scalar.ts';
import type { ThreeWorld } from '../backends/three/adapt/sceneGraph.ts';
import type { AnyRenderer } from '../backends/three/renderer.ts';
import { isMobile } from '../js/controls.js';
import type { GpuTier, ProfileId } from './gpu-tier.ts';
import type { WorldRenderOptions } from '../backends/three/adapt/render-options.ts';

/* ═══════════════════════════════════════════════════════════════════════════
   ОБЩЕЕ СОСТОЯНИЕ ПРИЛОЖЕНИЯ

   В main.js всё это было переменными модуля. После разбора по app/* их
   читают и пишут разные модули, поэтому состояние собрано в одном месте:

   • сцена (renderer, scene, camera) создаётся один раз в boot.ts (рендерер —\n     одного из трёх видов, см. там же) и
     отдаётся сюда через initScene(). Экспорт через let — живая привязка
     ES-модулей: каждый модуль видит текущее значение по имени, а
     переприсвоить его может только этот файл;
   • мир (world: ThreeWorld из backends/three) пересобирается при смене
     качества, сезона, зерна, насыщенности, зелени — setWorld(). worldGroup
     — его stationGroup: группа, которая вращается вместе со станцией (как
     прежний worldGroup); до первой сборки — пустая группа-заглушка;
   • всё изменяемое по ходу работы — поля объекта app.
   ═══════════════════════════════════════════════════════════════════════════ */
/** классический WebGLRenderer или WebGPURenderer (WebGPU / откат WebGL2) — см. boot.ts */
export let renderer!: AnyRenderer;
export let scene!: THREE.Scene;
export let camera!: THREE.PerspectiveCamera;
export let worldGroup!: THREE.Group;
export let world: ThreeWorld | null = null;

export function initScene(h: {
  renderer: AnyRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera;
  /** заглушка станции до первой сборки (тесты подставляют свою) */
  worldGroup?: THREE.Group;
}) {
  ({ renderer, scene, camera } = h);
  worldGroup = h.worldGroup ?? new THREE.Group();
}

/** Новый мир становится текущим: worldGroup — его вращающаяся группа */
export function setWorld(w: ThreeWorld) {
  world = w;
  worldGroup = w.stationGroup;
}

export const app = {
  /** ТВ-режим: без интерфейса, управление с пульта (см. tv.ts) */
  tv: false,
  /** выбранный пресет качества; 'AUTO' решается по устройству */
  quality: 'AUTO',

  /* Фаза освещения идёт по кругу: 0 день → 1 закат → 2 ночь → снова день.
     Хранится дробной, поэтому переход всегда плавный, а не переключением. */
  phase: 0, phaseTo: 0, daylight: 1,
  autoCycle: false,

  /** угловая скорость станции, рад/с */
  omega: TAU / CONFIG.ROT_PERIOD_DEFAULT,
  omegaSaved: 0,
  /** вкладка скрыта или потерян контекст — цикл стоит целиком */
  paused: false,
  /** пауза по действию togglePause: мир, тур и цикл замирают, кадр рисуется */
  held: false,

  /** последняя точка обзора, куда летели или сели */
  view: 0,
  /** счётчик перелётов — по нему тесты видят, что перелёт начался */
  flights: 0,
  /** стоянка в точке авто-тура, с */
  tourHold: CONFIG.TOUR_HOLD as number,

  /* фото-режим и съёмка */
  cleanView: false, shotPending: false, traceHeld: false,
  /** текущий порог шума: сводка читает его снаружи, регулятор — в настройках */
  noiseWant: 3,

  /* производительность */
  /** класс GPU (gpu-tier.ts): 0 слабый мобильный/ТВ, 1 средний, 2 десктоп */
  tier: 2 as GpuTier,
  /** строка GPU из пробного контекста ('' — неизвестно) */
  gpu: '',
  /** профиль рендера ТВ (CONFIG.TV_PROFILE) или null — обычные пресеты */
  profile: null as ProfileId | null,
  dprIndex: 0, dprCap: 0,
  /** заданная вручную доля масштабирования; 0 — за неё отвечает адаптация */
  fsrFixed: 0,
  ssaa: 1, shotBoost: 1, aaLabel: 'MSAA',
  showFps: false,

  /* то, что настройки сообщают кадру (и каждому новому миру) */
  windBase: 1, mirrorOn: 0,
  /** ветер, который сейчас стоит в шейдере: windBase, а под TAA — 0 */
  windNow: 1,
  glowOn: false, raysOn: false, trafficOn: true,
  /** деревья на полной детализации (фото-режим): переживает пересборку */
  detailFull: false
};

/** Профиль ТВ целиком (CONFIG.TV_PROFILE[app.profile]) или null */
export const tvProfile = (): TvProfile | null =>
  app.profile ? CONFIG.TV_PROFILE[app.profile] as TvProfile : null;

/** Пресет мира. AUTO: профиль ТВ → его мир; телефон или слабый GPU → LOW;
    иначе HIGH. Явный выбор человека главнее профиля. */
export const currentQuality = (): string => {
  if (app.quality !== 'AUTO') return app.quality;
  const p = tvProfile();
  if (p) return p.world;
  return isMobile || app.tv || app.tier < 2 ? 'LOW' : 'HIGH';
};

/** Опции рисования мира из профиля (backends/three/adapt/render-options.ts).
    Без профиля — undefined: ПК-пресеты рисуются в точности как раньше. */
export function worldRenderOptions(): WorldRenderOptions | undefined {
  const p = tvProfile();
  if (!p) return undefined;
  const o: WorldRenderOptions = {
    lights: p.lights, ripple: p.ripple, mirror: p.mirror !== 0, spars: p.spars,
    crownsOpaque: p.crownsOpaque, grassNear: p.grassNear, singlePass: true,
    mergeSectors: true
  };
  return { ...o, ...renderOverrides() };
}

/** ?ro=spars:0,lights:3 — подбор профиля на устройстве без пересборки
    (tools/device-bench.mjs). Числа — как есть, 0/1 у флагов — нет/да. */
function renderOverrides(): Partial<WorldRenderOptions> {
  const raw = new URLSearchParams(location.search).get('ro');
  if (!raw) return {};
  const out: Record<string, number | boolean> = {};
  for (const kv of raw.split(',')) {
    const [k, v] = kv.split(':');
    if (!k || v === undefined) continue;
    out[k] = k === 'lights' ? +v : v === '1';
  }
  return out as Partial<WorldRenderOptions>;
}

/** Густота зелени с потолком профиля (без профиля — как есть) */
export const cappedGreen = (k: number): number => {
  const p = tvProfile();
  return p ? Math.min(k, p.greenMax) : k;
};

export interface TvProfile {
  world: string; msaa: number; lights: number; greenMax: number; mirror: number;
  ripple: boolean; spars: boolean; crownsOpaque: boolean; grassNear: boolean;
  scaleStart: number; scaleMax: number;
}
