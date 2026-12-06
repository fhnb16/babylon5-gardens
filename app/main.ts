import { $, stage } from './dom.ts';
import { app, renderer, camera, scene, cappedGreen } from './state.ts';

const sceneNow = () => scene;
import { prefs, applyStoredWorld } from './prefs.ts';
import { boot, bootRenderer } from './boot.ts';
import { classifyGpu, pickProfile, probeGpu, tierPrefKey, type GpuTier } from './gpu-tier.ts';
import { showPoster } from './poster.ts';
import { fly } from './flight.ts';
import { tour } from './tour.ts';
import { stopTracing, markPhotoButtons } from './photo-mode.ts';
import { resetDpr, resize } from './perf.ts';
import { loop, clock } from './loop.ts';
import { initCommands } from './commands.ts';
import { parseTvMode } from './tv-mode.ts';
import { startTvMode } from './tv.ts';
import { initHud } from './ui/hud.ts';
import { initTeleportMenu } from './ui/teleport-menu.ts';
import { initSettings } from './ui/settings.ts';
import { initHelp } from './ui/help.ts';
import { initTvOverlay, isOverlayOpen } from './ui/tv-overlay.ts';
import { dispatch, type Action } from './input/actions.ts';
import { initKeyboard } from './input/keyboard.ts';
import { initPointer } from './input/pointer.ts';
import { initTouch } from './input/touch.ts';
import { suspendAudio } from '../js/audio.js';
import { VERSION } from '../js/version.js';
import { trace } from '../js/photo.js';

/* ═══════════════════════════════════════════════════════════════════════════
   ЗАПУСК
   Точка входа (index.html). Порядок: настройки мира из prefs → рендерер
   (WebGPU поднимается асинхронно — его ждём) → сцена (мир строится
   асинхронно) → действия и ввод → интерфейс → размер → цикл.
   ═══════════════════════════════════════════════════════════════════════════ */
declare global {
  interface Window {
    GardensAndroid?: { close(): void; checkUpdates(): void; screenSaverSettings(): void };
    /** первый кадр отрисован — сигнал браузерному тесту */
    __b5ready?: boolean;
    /** отладочный вход: состояние и действия (браузерный тест ТВ-режима) */
    __b5?: { state: () => Record<string, unknown>; dispatch: (a: Action, arg?: number) => boolean };
  }
}

// Регистрируем до асинхронного запуска рендера: событие load может уже пройти.
if (import.meta.env.PROD && !window.GardensAndroid && 'serviceWorker' in navigator) {
  const status = $('offlineStatus');
  status.hidden = false;
  status.textContent = 'Загрузка для работы офлайн…';
  const workers = navigator.serviceWorker;
  const checkReady = () => {
    if (!workers.controller) return;
    const channel = new MessageChannel();
    channel.port1.onmessage = event => {
      if (event.data === 'ready') status.textContent = 'Готово к работе офлайн';
      channel.port1.close();
    };
    workers.controller.postMessage('offline-status', [channel.port2]);
  };
  workers.addEventListener('controllerchange', checkReady);
  checkReady();
  workers.register('sw.js', { type: 'module', updateViaCache: 'none' }).then(reg => {
    const installing = reg.installing;
    installing?.addEventListener('statechange', () => {
      if (installing.state === 'redundant' && !reg.active) status.textContent = 'Офлайн-загрузка не завершена. Откройте приложение ещё раз при наличии сети.';
    });
  }).catch(() => { status.textContent = 'Не удалось подготовить офлайн-режим'; });
}

app.tv = parseTvMode(location.search, prefs.get('tvMode', false));

/* Класс GPU и профиль ТВ решаются до всего остального: от профиля зависят
   мир (пресет, густота зелени) и MSAA канваса, а его задают при создании. */
const gpu = probeGpu();
app.gpu = gpu.renderer;
{
  const byName = classifyGpu(gpu.renderer) ?? (app.tv ? 0 : 2);
  /* класс, повышенный адаптацией по замеру на этом же GPU (perf.ts) */
  const promoted = gpu.renderer ? prefs.get(tierPrefKey(gpu.renderer), -1) : -1;
  app.tier = Math.max(byName, promoted) as GpuTier;
}
app.profile = pickProfile({ search: location.search, tv: app.tv, tier: app.tier });
applyStoredWorld(app, cappedGreen);
performance.mark('b5:start');
/* прошлый кадр под заставкой загрузки: холодный старт заставки ТВ не чёрный */
showPoster();

async function start() {
  if (!gpu.webgl2) {
    /* three r187 требует WebGL2 (GLES 3). Mali-400/450 и прочие GLES2-чипы
       (Mi Box S первого поколения) его не дают — честно говорим об этом. */
    $('loader')?.classList.add('done');
    $('fatal').classList.add('show');
    $('fatal').firstElementChild.innerHTML =
      '<b>Устройство не поддерживается</b><br>Нужен WebGL 2 (OpenGL ES 3.0). '
      + 'Этот графический процессор его не поддерживает.';
    return;
  }
  await bootRenderer();
  /* мир догружается асинхронно (текстуры в workers); цикл ждёт его сам */
  boot().catch(err => {
    console.error(err);
    $('fatal').classList.add('show');
  });
  initCommands();
  initKeyboard();
  initPointer(renderer.domElement, stage, () => fly.on || trace.active,
    () => dispatch('cancel'));
  initTouch();
  initHud();
  markPhotoButtons();
  initTeleportMenu();
  initSettings();
  initHelp();
  if (window.GardensAndroid && !app.tv) {
    /* строка «Обновления» во вкладке «Прочее»: рядом установленная версия,
       чтобы было с чем сверять ответ проверки */
    $('androidUpdateRow').hidden = false;
    $('androidUpdateV').textContent = `установлена ${VERSION} · GitHub Releases`;
    $('androidUpdate').addEventListener('click', () => dispatch('checkUpdates'));
  }
  initTvOverlay();

  resetDpr();
  resize();

  if ('ResizeObserver' in window) new ResizeObserver(resize).observe(stage);
  addEventListener('resize', resize);
  visualViewport?.addEventListener('resize', resize);
  addEventListener('orientationchange', () => setTimeout(resize, 250));
  for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) {
    document.addEventListener(ev, () => setTimeout(resize, 80));
  }
  document.addEventListener('visibilitychange', () => {
    app.paused = document.hidden;
    suspendAudio(app.paused);
    if (!app.paused) clock.update();
  });
  addEventListener('keydown', stopTracing);
  renderer.domElement.addEventListener('webglcontextlost', e => {
    e.preventDefault(); app.paused = true;
    $('fatal').classList.add('show');
    $('fatal').firstElementChild.innerHTML =
      '<b>Графический контекст потерян</b><br>Обновите страницу — сцена соберётся заново.';
  });


  if (app.tv) startTvMode();

  window.__b5 = {
    state: () => ({
      tv: app.tv, flying: fly.on, flights: app.flights, view: app.view,
      tour: tour.on, phaseTo: app.phaseTo, autoCycle: app.autoCycle, held: app.held,
      tourHold: app.tourHold, overlay: isOverlayOpen(),
      tier: app.tier, profile: app.profile, gpu: app.gpu,
      camera: camera.position.toArray()
    }),
    dispatch
  };
  /* Отладочный доступ к three для замеров на устройстве (tools/device-bench.mjs):
     только с ?perf, в обычном запуске наружу ничего не торчит. */
  if (new URLSearchParams(location.search).has('perf')) {
    (window as unknown as { __b5three?: unknown }).__b5three = { renderer, scene: () => sceneNow(), camera };
  }

  loop();
}

start().catch(err => {
  console.error(err);
  $('fatal').classList.add('show');
});
