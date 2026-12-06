import { test, expect, type Page } from '@playwright/test';

/* Бюджет отрисовки по профилям (волна 6). Счётчики, которые не зависят от
   скорости видеокарты, — вызовы отрисовки, треугольники и число программ
   за кадр в одной и той же точке обзора. Защищают от тихого возврата
   дорогих умолчаний: ТВ-профиль обязан оставаться дешевле LOW, а LOW —
   дешевле HIGH; потолки взяты из замеров с запасом.

   Заодно: классический запуск не качает three.webgpu (≈750 КБ, ленивый
   импорт в app/boot.ts), а ТВ-профиль рисует с MSAA канваса. */

type Counts = { calls: number; tris: number; programs: number; antialias: boolean; webgpuChunk: boolean };

/** Потолки: calls / tris (тыс.) / программы. Замер v2.14.1 на Edge (ANGLE
    D3D11), точка обзора 0, без тура: TV0 35/162/21, TV1 35/182/22,
    LOW 86/306/27, HIGH 125/716/28. Запас ~25 % на дрейф раскладки; выход
    за потолок — повод замерить на устройстве (tools/device-bench.mjs). */
const BUDGET: Record<string, { calls: number; ktris: number; programs: number }> = {
  TV0: { calls: 44, ktris: 205, programs: 26 },
  TV1: { calls: 44, ktris: 230, programs: 28 },
  LOW: { calls: 108, ktris: 385, programs: 34 },
  HIGH: { calls: 156, ktris: 900, programs: 35 }
};

const frames = (page: Page, n: number) => page.evaluate(k => new Promise<void>(res => {
  let i = 0;
  const step = () => (++i >= k ? res() : requestAnimationFrame(step));
  requestAnimationFrame(step);
}), n);

type W = {
  __b5ready?: boolean;
  __b5: { state: () => Record<string, unknown>; dispatch: (a: string, arg?: number) => boolean };
  __b5three: { renderer: {
    info: { render: { calls: number; triangles: number }; programs: unknown[] | null };
    getContext: () => WebGL2RenderingContext;
  } };
};

async function measure(page: Page, url: string, quality: string | null): Promise<Counts> {
  if (quality) {
    await page.addInitScript(q => localStorage.setItem('b5.prefs', JSON.stringify({ quality: q })), quality);
  }
  await page.goto(url);
  await page.waitForFunction(() => (window as unknown as W).__b5ready === true, null, { timeout: 90_000 });
  /* тур стоит, камера в точке 0: раскладка LOD одна и та же */
  await page.evaluate(() => {
    const w = window as unknown as W;
    if (w.__b5.state().tour) w.__b5.dispatch('toggleTour');
    w.__b5.dispatch('goToView', 0);
  });
  await page.waitForFunction(() => !(window as unknown as W).__b5.state().flying, null, { timeout: 30_000 });
  await frames(page, 30);
  return page.evaluate(() => {
    const r = (window as unknown as W).__b5three.renderer;
    return {
      calls: r.info.render.calls,
      tris: r.info.render.triangles,
      programs: r.info.programs?.length ?? 0,
      antialias: !!r.getContext().getContextAttributes()?.antialias,
      webgpuChunk: performance.getEntriesByType('resource').some(e => /three\.webgpu/.test(e.name))
    };
  });
}

const CASES: [string, string, string | null][] = [
  ['TV0', './?mode=tv&profile=TV0&perf', null],
  ['TV1', './?mode=tv&profile=TV1&perf', null],
  ['LOW', './?profile=off&perf', 'LOW'],
  ['HIGH', './?profile=off&perf', 'HIGH']
];

test('бюджет отрисовки: ТВ-профили дешевле LOW, LOW дешевле HIGH', async ({ browser }) => {
  test.setTimeout(360_000);
  const got: Record<string, Counts> = {};
  for (const [id, url, quality] of CASES) {
    /* отдельный контекст: свой localStorage и свой кеш ресурсов */
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    got[id] = await measure(page, url, quality);
    console.log(`[perf-budget] ${id}`, got[id]);
    await ctx.close();
  }

  for (const [id] of CASES) {
    const c = got[id], b = BUDGET[id];
    expect(c.calls, `${id}: вызовов отрисовки`).toBeLessThanOrEqual(b.calls);
    expect(c.tris / 1000, `${id}: тыс. треугольников`).toBeLessThanOrEqual(b.ktris);
    expect(c.programs, `${id}: программ`).toBeLessThanOrEqual(b.programs);
    expect(c.calls, `${id}: кадр что-то рисует`).toBeGreaterThan(5);
    expect(c.webgpuChunk, `${id}: классика не грузит three.webgpu`).toBe(false);
  }
  expect(got.TV0.calls).toBeLessThan(got.LOW.calls);
  expect(got.TV0.programs).toBeLessThanOrEqual(got.LOW.programs);
  expect(got.LOW.tris).toBeLessThan(got.HIGH.tris);
  /* ТВ-профиль: прямой рендер в канвас со сглаживанием самого контекста */
  expect(got.TV0.antialias).toBe(true);
  expect(got.HIGH.antialias).toBe(false);
});
