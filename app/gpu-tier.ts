/* ═══════════════════════════════════════════════════════════════════════════
   КЛАСС GPU И ПРОФИЛЬ РЕНДЕРА

   AUTO раньше решался одним вопросом «телефон или ТВ?» — и слабая приставка
   на Mali-G31 получала то же, что флагманский телефон. Теперь класс GPU
   берётся из строки UNMASKED_RENDERER_WEBGL (CONFIG.GPU_TIER):
     0 — слабые ТВ-приставки и бюджетные телефоны (Mali-G31/G52, PowerVR GE…),
     1 — средний мобильный класс (Mali-G57+, Adreno 6xx+),
     2 — всё остальное (десктоп).
   Неизвестный мобильный GPU считается классом 0; адаптация повышает его,
   если кадр стабильно укладывается в бюджет (perf.ts, prefs 'gpuTier:<строка>').

   Чистая часть (classifyGpu, pickProfile) не трогает DOM — её проверяет Vitest.
   ═══════════════════════════════════════════════════════════════════════════ */
import { CONFIG } from './cfg.ts';

export type GpuTier = 0 | 1 | 2;
export type ProfileId = 'TV0' | 'TV1';

export interface GpuTierRules {
  tier0: readonly string[];
  tier1: readonly string[];
  mobileHint: readonly string[];
}

const anyMatch = (list: readonly string[], s: string) => list.some(p => new RegExp(p, 'i').test(s));

/** Класс по строке рендерера. Пустая строка (расширение недоступно) — null. */
export function classifyGpu(renderer: string, rules: GpuTierRules = CONFIG.GPU_TIER): GpuTier | null {
  const s = renderer.trim();
  if (!s) return null;
  if (anyMatch(rules.tier0, s)) return 0;
  if (anyMatch(rules.tier1, s)) return 1;
  /* неизвестный мобильный — осторожно, с повышением по замеру */
  if (anyMatch(rules.mobileHint, s)) return 0;
  return 2;
}

/** Ключ prefs, под которым живёт повышенный по замеру класс этого GPU */
export const tierPrefKey = (renderer: string) => `gpuTier:${renderer.trim().slice(0, 80)}`;

/**
 * Профиль рендера. Явный ?profile= в адресе главнее всего ('off' — без
 * профиля); иначе профиль есть только в ТВ-режиме: класс 0 → TV0, выше → TV1.
 */
export function pickProfile(o: { search: string; tv: boolean; tier: GpuTier }): ProfileId | null {
  const want = new URLSearchParams(o.search).get('profile');
  if (want === 'off') return null;
  if (want === 'TV0' || want === 'TV1') return want;
  if (!o.tv) return null;
  return o.tier === 0 ? 'TV0' : 'TV1';
}

export interface GpuProbe {
  webgl2: boolean;
  /** UNMASKED_RENDERER_WEBGL или RENDERER; '' если недоступно */
  renderer: string;
}

/**
 * Пробный контекст: есть ли WebGL2 и что за GPU. Контекст сразу
 * освобождается (WEBGL_lose_context): раньше он оставался жить рядом с
 * основным, а слабым драйверам и один лишний контекст тяжёл.
 */
export function probeGpu(): GpuProbe {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false });
  if (!gl) return { webgl2: false, renderer: '' };
  let renderer = '';
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
  } catch { /* строка — только подсказка */ }
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return { webgl2: true, renderer };
}
