import { CONFIG } from './cfg.ts';
import { $, stage } from './dom.ts';
import { app, renderer, camera, currentQuality, tvProfile, type TvProfile } from './state.ts';
import { prefs } from './prefs.ts';
import { tierPrefKey } from './gpu-tier.ts';
import { isMobile } from '../js/controls.js';
import { resizePost, setSceneScale, postChainOn, postSceneSize } from '../js/photo.js';
import { isClassic, rendererInfo, RENDERER_LABELS } from './boot.ts';

/* ═══════════════════════════════════════════════════════════════════════════
   ПРОИЗВОДИТЕЛЬНОСТЬ: плотность пикселей, адаптация по времени кадра
   ═══════════════════════════════════════════════════════════════════════════ */
/* На ТВ пресет LOW начинается с 1×. Более низкие ступени берём из действующих
   пресетов FSR, чтобы адаптация работала и на экране с devicePixelRatio = 1. */
const tvFractions = (CONFIG.POST.FSR as { v: number }[]).map(item => item.v)
  .filter(v => v > 0 && v < 1).sort((a, b) => a - b);
const tvDprSteps = [...tvFractions, ...CONFIG.DPR_STEPS];
/* Профиль ТВ без ТВ-режима (?profile=TV0) — те же ступени, что и на ТВ */
const dprSteps = (): number[] => app.tv || app.profile ? tvDprSteps : CONFIG.DPR_STEPS;
const screenDpr = () => devicePixelRatio || 1;
/* Допуск сравнения ступени с плотностью экрана: 2 и 2.0000001 — одно и то же */
const STEP_EPS = 1e-3;

/** Наибольшая ступень не выше s (или первая, если все выше) */
const stepAtMost = (s: number, steps: number[]) => {
  let i = 0;
  for (let k = 0; k < steps.length; k++) if (steps[k] <= s + STEP_EPS) i = k;
  return i;
};
/** Ступень, ближайшая к s */
const stepNearest = (s: number, steps: number[]) => {
  let i = 0;
  for (let k = 1; k < steps.length; k++) if (Math.abs(steps[k] - s) < Math.abs(steps[i] - s)) i = k;
  return i;
};

/* Профиль ТВ задаёт масштаб к CSS-пикселю сам: на ТВ devicePixelRatio обычно
   2 (CSS 960×540 на 1080p), и прежний потолок LOW (1×) навсегда запирал
   картинку в 960×540 даже на чипе, который тянет родные 1080p. */
const profileCap = (p: TvProfile) => stepAtMost(Math.min(screenDpr(), p.scaleMax), dprSteps());

export const capForQuality = () => {
  const p = tvProfile();
  if (p) return profileCap(p);
  return Math.min(CONFIG.QUALITY[currentQuality()].dpr, isMobile ? 3 : 4)
    + (app.tv ? tvFractions.length : 0);
};
export const startDpr = () => {
  const p = tvProfile();
  if (p) return Math.min(profileCap(p), stepNearest(p.scaleStart, dprSteps()));
  return app.quality === 'AUTO' && isMobile && !app.tv ? Math.min(2, capForQuality()) : capForQuality();
};
/* Множитель суперсэмплинга применяется ПОВЕРХ плотности экрана. Раньше здесь
   стоял min(devicePixelRatio, шаг) — на обычном мониторе 1× он намертво
   запирал рендер на 1×, и никакого сглаживания сверх MSAA получить было
   нельзя. Адаптив по-прежнему двигает шаг, а не множитель. */
export const renderScale = () => Math.min(
  CONFIG.SSAA_MAX * CONFIG.SHOT.max,
  Math.min(screenDpr(), dprSteps()[app.dprIndex]) * app.ssaa * app.shotBoost);

/** Что сейчас применено: доля разрешения сцены к родной плотности и где она
    считается (внутри цепочки или плотностью канваса) — для счётчика и замеров */
const applied = { frac: 1, inner: false, chain: false };
export const renderFraction = () => applied.frac;

/** Задать плотность пикселей и подстроить растяжение под неё.

    Адаптация плотности в проекте была и раньше: при просадке кадра она
    падала на ступень. Но падала молча — картинка просто размывалась
    билинейно. Теперь та же ступень включает масштабирование с сохранением
    кромок и резкость, а на родной плотности они выключены.

    Это и есть пространственная половина FSR: считать меньше пикселей и
    растянуть с сохранением кромок дешевле, чем считать все. Временные
    варианты (DLSS, XeSS, FSR 2) в браузере недоступны — им нужны либо
    тензорные ядра, либо вычислительные шейдеры WebGPU.

    Два способа считать долю:
    • цепочка постобработки включена (классический рендерер) — канвас
      остаётся в родной плотности, сцена и TAA считаются в буферах доля ×
      канвас, финальный проход растягивает (easu + sharpen, js/photo.js).
      Раньше здесь менялась только плотность канваса, а буферы цепочки
      оставались стартового размера — нагрузка на GPU не падала вовсе;
    • прямой рендер в канвас — уменьшается сам канвас, растягивает
      композитор браузера. Это дешевле любого прохода: на ТВ, где цепочка по
      умолчанию выключена, лишняя запись кадра стоит больше растяжения. */
export const applyDpr = () => {
  /* родная плотность — настоящий devicePixelRatio под потолком пресета или
     профиля, а не min(DPR, 1): иначе на ТВ с DPR 2 «родным» считалось бы
     960×540 */
  const native = Math.min(screenDpr(), dprSteps()[app.dprCap]);
  /* Заданная вручную доля перебивает адаптацию: человек попросил явно. */
  const want = app.fsrFixed > 0 ? native * app.fsrFixed : renderScale();
  /* доля от родной плотности: по ней и решаем, растягивать ли */
  const frac = Math.min(1, want / Math.max(0.001, native));
  const chain = isClassic() && postChainOn();
  const inner = chain && frac < 1;
  renderer.setPixelRatio(inner ? native : want);
  applied.frac = frac; applied.inner = inner; applied.chain = chain;
  if (isClassic()) {
    setSceneScale(inner ? frac : 1);
    /* буфер рисования мог смениться — буферы цепочки следуют за ним */
    resizePost(renderer);
  }
};

/** Начальная ступень плотности под текущий пресет */
export function resetDpr() {
  liveT = 0;
  app.dprCap = capForQuality();
  app.dprIndex = startDpr();
}

/* Размер берём у самого контейнера, а не у окна. При входе в полноэкранный
   режим окно ещё не пересчитано в момент события resize, и рендер оставался
   прежнего размера — отсюда чёрные поля справа и снизу. ResizeObserver
   срабатывает тогда, когда элемент действительно изменился. */
export function resize() {
  const w = stage.clientWidth || innerWidth;
  const h = stage.clientHeight || innerHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  /* плотность и буферы цепочки (resizePost) — там же */
  applyDpr();
}

/* ═══════════════════════════════════════════════════════════════════════════
   ЧАСТОТА ЭКРАНА
   Пороги адаптации — доли частоты экрана (CONFIG.ADAPT.downK/upK), а не
   числа fps: на 50-герцовом ТВ 55 fps недостижимы, и разрешение после
   просадки не возвращалось бы никогда, а на 120 Гц 45 fps — уже провал.
   Частоту меряем на старте, пока собирается мир: медиана интервалов
   requestAnimationFrame по быстрой половине кадров. Медиана всех кадров
   врала бы вниз — сборка мира занимает поток, и часть кадров пропущена;
   быстрее частоты экрана rAF не приходит, поэтому быстрая половина и есть
   частота. До конца замера — прежние 60-герцовые пороги.
   ═══════════════════════════════════════════════════════════════════════════ */
let hz = 0;
/** Измеренная частота экрана, Гц; 0 — ещё не измерена */
export const displayHz = () => hz;
export function probeHz() {
  const gaps: number[] = [];
  let prev = 0;
  const tick = (t: number) => {
    /* скрытая вкладка rAF не крутит: интервал через паузу — не кадр */
    if (prev > 0 && !document.hidden) gaps.push(t - prev);
    prev = document.hidden ? 0 : t;
    if (gaps.length < CONFIG.ADAPT.hzProbe) { requestAnimationFrame(tick); return; }
    gaps.sort((a, b) => a - b);
    const fast = gaps.slice(0, Math.ceil(gaps.length / 2));
    const med = fast[fast.length >> 1];
    if (med > 0) hz = 1000 / med;
  };
  requestAnimationFrame(tick);
}
const downFps = () => hz > 0 ? CONFIG.ADAPT.downK * hz : CONFIG.ADAPT.down;
const upFps = () => hz > 0 ? CONFIG.ADAPT.upK * hz : CONFIG.ADAPT.up;

const rendererLabel = () => {
  const i = rendererInfo();
  return i ? RENDERER_LABELS[i.kind] : '';
};

/* ═══════════════════════════════════════════════════════════════════════════
   ТЕЛЕМЕТРИЯ
   Каждое окно адаптации — строка '[perf] {…}' в консоль: с ?perf / ?bench в
   адресе всегда, в приложении Android (оно пересылает консоль в logcat) —
   каждое PERF_LOG_EVERY-е окно, чтобы лог не забивался. Обычный браузер
   без параметров ничего не пишет.
   ═══════════════════════════════════════════════════════════════════════════ */
/* Каждое какое окно писать в logcat Android без ?perf (окно — CONFIG.ADAPT.window с) */
const PERF_LOG_EVERY: number = CONFIG.ADAPT.logEvery;
/** раз в сколько окон писать; 0 — не писать, −1 — ещё не решено */
let perfLog = -1;
const perfLogEvery = () => {
  if (perfLog < 0) {
    const q = new URLSearchParams(location.search);
    perfLog = q.has('perf') || q.has('bench') ? 1 : window.GardensAndroid ? PERF_LOG_EVERY : 0;
  }
  return perfLog;
};
let windows = 0;

/** Сколько программ шейдеров собрано (только классический рендерер) */
const programCount = () => (renderer.info as unknown as { programs?: unknown[] | null }).programs?.length ?? 0;

/* ═══════════════════════════════════════════════════════════════════════════
   ПОВЫШЕНИЕ КЛАССА GPU ПО ЗАМЕРУ
   Неизвестный мобильный GPU стартует как класс 0 (gpu-tier.ts). Если на
   потолке масштаба профиля кадр не опускается ниже порога подъёма
   CONFIG.GPU_TIER.promoteSec секунд подряд — чип сильнее, чем о нём думали:
   запоминаем класс 1 для этой строки GPU. Действует со следующего запуска
   (main.ts читает prefs до выбора профиля): менять мир на ходу дороже.
   ═══════════════════════════════════════════════════════════════════════════ */
let promoteT = 0, promoted = false;
function promoteTier(fps: number, winT: number) {
  if (promoted || !app.profile || app.tier !== 0 || !app.gpu) return;
  if (app.dprIndex >= app.dprCap && fps >= upFps()) promoteT += winT;
  else promoteT = 0;
  if (promoteT >= CONFIG.GPU_TIER.promoteSec) {
    promoted = true;
    prefs.set(tierPrefKey(app.gpu), 1);
    console.info(`[perf] GPU «${app.gpu}» повышен до класса 1: ${promoteT.toFixed(0)} с на потолке масштаба `
      + `при ${fps.toFixed(0)} fps; профиль сменится при следующем запуске`);
  }
}

/* Средний FPS за секунду прячет рывки: один кадр по 60 мс среди
   шестидесяти по 16 даёт «58 fps», а рукой это чувствуется как провал.
   Поэтому копим и худший кадр окна. */
let frames = 0, winT = 0, upT = 0, worstDt = 0;
/* JS кадра за окно, с. Если он занимает почти весь интервал кадров
   (CONFIG.ADAPT.cpuBound), кадр держит процессор (JS отрисовки на слабой
   ТВ-приставке), а не пиксели: опускать разрешение бесполезно — картинка
   мылилась бы без выигрыша. Сравнивать fps до и после шага ненадёжно: в
   туре сцена меняется быстрее, чем окно успевает что-то показать. */
let cpuT = 0;
/** сколько секунд мир уже рисуется (для разогрева CONFIG.ADAPT.warmSec) */
let liveT = 0;
/** Кадр для адаптации. dt — СЫРОЙ интервал кадра, с (loop.ts): ограниченный
    шаг симуляции (0.05 с) прятал бы провалы ниже 20 fps. */
export function adaptFrame(dt: number, cpu = 0) {
  frames++; winT += dt; cpuT += cpu;
  worstDt = Math.max(worstDt, dt);
  if (winT >= CONFIG.ADAPT.window) {
    const fps = frames / winT;
    const cpuShare = cpuT / winT;
    liveT += winT;
    /* первые секунды — сборка программ и заливка текстур: решения по ним ложные */
    const warm = liveT < CONFIG.ADAPT.warmSec;
    if (warm) upT = 0;
    else if (fps < downFps() && app.dprIndex > 0 && cpuShare < CONFIG.ADAPT.cpuBound) {
      app.dprIndex--; applyDpr(); upT = 0;
    } else if (fps > upFps()) {
      upT += winT;
      if (upT >= CONFIG.ADAPT.upHold && app.dprIndex < app.dprCap) { app.dprIndex++; applyDpr(); upT = 0; }
    } else upT = 0;
    /* Цепочку включают и выключают и мимо applyDpr (фото-режим, forcePost):
       тогда доля считалась бы не тем способом — сверяем раз в окно. */
    if (isClassic() && postChainOn() !== applied.chain) applyDpr();
    promoteTier(fps, winT);

    const r = renderer.info.render;
    const cw = renderer.domElement.width, ch = renderer.domElement.height;
    const sc = isClassic() ? postSceneSize() : null;
    const sw = sc ? sc[0] : cw, sh = sc ? sc[1] : ch;
    if (app.showFps) {
      const worstFps = 1 / Math.max(1e-3, worstDt);
      $('fps').textContent =
        `${fps.toFixed(0)} fps   худший кадр ${(worstDt * 1000).toFixed(0)} мс (${worstFps.toFixed(0)} fps)\n`
        + `рендер ×${renderScale().toFixed(2)}   доля ${(applied.frac * 100).toFixed(0)}%   ${app.aaLabel}   ${rendererLabel()}\n`
        + `канвас ${cw}×${ch}   сцена ${sw}×${sh}\n`
        + `профиль ${app.profile ?? '—'}   класс ${app.tier}   ${hz > 0 ? hz.toFixed(0) + ' Гц' : 'Гц ?'}   программ ${programCount()}   JS ${(cpuShare * 100).toFixed(0)}%\n`
        + `draw ${r.calls}   tri ${(r.triangles / 1000).toFixed(0)}k`;
    }
    const every = perfLogEvery();
    if (every > 0 && windows++ % every === 0) {
      console.info('[perf] ' + JSON.stringify({
        fps: +fps.toFixed(1), worstMs: +(worstDt * 1000).toFixed(1),
        scale: +renderScale().toFixed(3), fraction: +applied.frac.toFixed(3),
        canvas: `${cw}x${ch}`, scene: `${sw}x${sh}`,
        calls: r.calls, triangles: r.triangles, programs: programCount(),
        profile: app.profile, tier: app.tier, gpu: app.gpu, hz: +hz.toFixed(1), cpuShare: +cpuShare.toFixed(2),
        renderer: rendererInfo()?.kind ?? ''
      }));
    }
    frames = 0; winT = 0; worstDt = 0; cpuT = 0;
  }
}
