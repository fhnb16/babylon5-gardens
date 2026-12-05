import { describe, it, expect } from 'vitest';
import { classifyGpu, pickProfile, tierPrefKey } from '../app/gpu-tier.ts';
import { CONFIG } from '../js/config.js';

/* Класс GPU решает AUTO и профиль ТВ: слабая приставка не должна получить
   то же, что флагманский телефон, а десктоп — урезанный ТВ-профиль. */
describe('classifyGpu', () => {
  const cases: [string, number | null][] = [
    ['Mali-G31', 0],                                  // NSPanel Pro, Mi Box S 2-го поколения
    ['Mali-G31 MP2', 0],
    ['Mali-G52 MC2', 0],
    ['Mali-450 MP', 0],                               // GLES2: до класса дело не дойдёт (нет WebGL2)
    ['PowerVR Rogue GE8300', 0],
    ['Adreno (TM) 506', 0],
    ['Mali-G57 MC2', 1],
    ['Mali-G68 MC4', 1],
    ['Mali-G610 MC6', 1],
    ['Adreno (TM) 640', 1],
    ['PowerVR B-Series BXM-8-256', 1],
    ['Mali-G999 future', 1],
    ['Mali-Z1 unknown', 0],                           // неизвестный мобильный — осторожно
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)', 2],
    ['ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)', 2],
    ['Apple GPU', 2],                                 // Safari на Mac маскирует строку так же
    ['', null],
  ];
  for (const [s, want] of cases) {
    it(`${s || '(empty)'} → ${want}`, () => expect(classifyGpu(s)).toBe(want));
  }
  it('rules come from CONFIG.GPU_TIER', () => {
    expect(classifyGpu('Mali-G31', { tier0: [], tier1: ['Mali-G31'], mobileHint: [] })).toBe(1);
    expect(CONFIG.GPU_TIER.promoteSec).toBeGreaterThan(0);
  });
});

describe('pickProfile', () => {
  it('no profile outside TV mode', () => {
    expect(pickProfile({ search: '', tv: false, tier: 0 })).toBeNull();
  });
  it('TV: tier 0 → TV0, higher → TV1', () => {
    expect(pickProfile({ search: '?mode=tv', tv: true, tier: 0 })).toBe('TV0');
    expect(pickProfile({ search: '?mode=tv', tv: true, tier: 1 })).toBe('TV1');
    expect(pickProfile({ search: '?mode=tv', tv: true, tier: 2 })).toBe('TV1');
  });
  it('?profile= wins', () => {
    expect(pickProfile({ search: '?profile=TV0', tv: false, tier: 2 })).toBe('TV0');
    expect(pickProfile({ search: '?profile=off', tv: true, tier: 0 })).toBeNull();
    expect(pickProfile({ search: '?profile=bogus', tv: true, tier: 1 })).toBe('TV1');
  });
  it('profiles exist in CONFIG and point at real world presets', () => {
    for (const id of ['TV0', 'TV1']) {
      const p = CONFIG.TV_PROFILE[id as 'TV0' | 'TV1'];
      expect(p).toBeTruthy();
      expect(Object.keys(CONFIG.QUALITY)).toContain(p.world);
      expect(p.scaleStart).toBeLessThanOrEqual(p.scaleMax);
      expect(CONFIG.QUALITY[p.world as 'LOW'].lights).toBeGreaterThanOrEqual(p.lights);
    }
  });
  it('pref key is bounded', () => {
    expect(tierPrefKey('x'.repeat(300)).length).toBeLessThan(100);
  });
});
