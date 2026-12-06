import { CONFIG } from './cfg.ts';
import { app } from './state.ts';
import { tour } from './tour.ts';
import { dispatch } from './input/actions.ts';
import { renderScale, displayHz } from './perf.ts';
import { rendererInfo } from './boot.ts';

/* ═══════════════════════════════════════════════════════════════════════════
   ЗАМЕР (?bench=N)

   Повторяемый замер на устройстве: после первого кадра — разогрев (сборка
   программ, загрузка текстур в GPU, первые решения адаптации), затем
   авто-тур через слой действий (как нажатие OK на пульте) и N секунд СЫРЫХ
   интервалов кадров. Итог — одна строка '[bench] {…}' в консоль (Android
   пересылает её в logcat) и window.__b5bench для браузерного теста.

   В итоге и длительности запуска: метки performance 'b5:*' от 'b5:start'
   (main.ts) — рендерер, описание сцены, текстуры, компиляция, первый кадр.
   ═══════════════════════════════════════════════════════════════════════════ */

/* Числа замера — CONFIG.BENCH { seconds, warmSec } (js/config.js):
   длительность по умолчанию (?bench без числа) и разогрев после первого кадра, с */
const BENCH_DEFAULT_SEC: number = CONFIG.BENCH.seconds;
const BENCH_WARM_SEC: number = CONFIG.BENCH.warmSec;

export interface BenchResult {
  /** кадров в замере */
  frames: number;
  avgMs: number; p50: number; p95: number; p99: number; worstMs: number;
  fps: number;
  /** масштаб рендера к CSS-пикселю в конце замера */
  scaleEnd: number;
  profile: string | null; tier: number; gpu: string;
  /** измеренная частота экрана, Гц (0 — не измерена) */
  hz: number;
  renderer: string;
  /** метки запуска 'b5:*', мс от 'b5:start' */
  startup: Record<string, number>;
}

declare global {
  interface Window {
    /** итог ?bench (bench.ts); появляется по окончании замера */
    __b5bench?: BenchResult;
  }
}

/** Длительность замера из адреса: ?bench=N (с), ?bench — по умолчанию; null — замера нет */
export function parseBench(search: string): number | null {
  const q = new URLSearchParams(search);
  if (!q.has('bench')) return null;
  const n = parseFloat(q.get('bench') ?? '');
  return Number.isFinite(n) && n > 0 ? n : BENCH_DEFAULT_SEC;
}

/** Значение квантиля q (0…1) отсортированного массива */
const quantile = (sorted: number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

/** Длительности этапов запуска по меткам 'b5:*' */
function startupMarks(): Record<string, number> {
  const out: Record<string, number> = {};
  const marks = performance.getEntriesByType('mark').filter(m => m.name.startsWith('b5:'));
  const start = marks.find(m => m.name === 'b5:start');
  if (!start) return out;
  for (const m of marks) out[m.name] = Math.round(m.startTime - start.startTime);
  return out;
}

/* состояние: 'off' — замера нет; иначе разогрев → замер → готово */
let phase: 'init' | 'off' | 'warm' | 'run' | 'done' = 'init';
let seconds = 0, t = 0;
const samples: number[] = [];

/** Кадр для замера (loop.ts, после обычной отрисовки). dt — сырой интервал, с. */
export function benchFrame(dt: number) {
  if (phase === 'init') {
    const n = parseBench(location.search);
    if (n === null) { phase = 'off'; return; }
    seconds = n; phase = 'warm'; t = 0;
    console.info(`[bench] разогрев ${BENCH_WARM_SEC} с, затем замер ${seconds} с в авто-туре`);
  }
  if (phase === 'off' || phase === 'done') return;
  t += dt;
  if (phase === 'warm') {
    if (t < BENCH_WARM_SEC) return;
    /* тур — через слой действий, как с пульта; в ТВ-режиме он уже идёт */
    if (!tour.on) dispatch('toggleTour');
    phase = 'run'; t = 0;
    return;
  }
  samples.push(dt * 1000);
  if (t < seconds) return;
  phase = 'done';
  window.__b5bench = finish();
  console.info('[bench] ' + JSON.stringify(window.__b5bench));
}

function finish(): BenchResult {
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((s, v) => s + v, 0);
  const n = samples.length;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return {
    frames: n,
    avgMs: r2(n ? total / n : 0),
    p50: r2(n ? quantile(sorted, 0.5) : 0),
    p95: r2(n ? quantile(sorted, 0.95) : 0),
    p99: r2(n ? quantile(sorted, 0.99) : 0),
    worstMs: r2(n ? sorted[n - 1] : 0),
    fps: r2(total > 0 ? n / (total / 1000) : 0),
    scaleEnd: r2(renderScale()),
    profile: app.profile, tier: app.tier, gpu: app.gpu,
    hz: r2(displayHz()),
    renderer: rendererInfo()?.kind ?? '',
    startup: startupMarks()
  };
}
