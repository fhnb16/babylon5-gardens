import { CONFIG } from './cfg.ts';
import { app } from './state.ts';

/* ═══════════════════════════════════════════════════════════════════════════
   ПОСТЕР ЗАСТАВКИ (волна 6, D6)

   Холодный старт заставки ТВ — это секунды сборки мира, и всё это время экран
   чёрный. Поэтому цикл изредка сохраняет кадр (JPEG), а при следующем запуске
   showPoster() кладёт его фоном загрузчика (#loader, cover): вместо чёрного
   — последнее, что показывала заставка, а по готовности мира загрузчик
   плавно гаснет (.done) и открывает живую сцену.

   • posterTick зовётся циклом СРАЗУ после отрисовки кадра, в том же таске:
     буфер WebGL ещё цел, поэтому toBlob видит кадр без preserveDrawingBuffer
     (который на слабых GPU стоит копии буфера каждый кадр). Вызов toBlob
     снимает кадр синхронно, кодирование и запись идут уже асинхронно;
   • только в ТВ-режиме (заставка/киоск): на обычном устройстве постер не нужен;
   • хранилище — Cache Storage: есть в WebView по https://appassets.… и на
     localhost (безопасный контекст), без схемы и квот IndexedDB. Когда его
     нет (file://, старый WebView) — тихо ничего не делаем;
   • всё отказоустойчиво: ни одно исключение или отклонённый промис наружу не
     уходит — постер необязателен, он не должен ломать запуск или кадр.
   ═══════════════════════════════════════════════════════════════════════════ */

/** Имя хранилища и ключ записи (запрос — только ярлык: в сеть он не идёт) */
const CACHE_NAME = 'b5-poster';
const posterKey = () => new URL('./b5-poster.jpg', document.baseURI).href;

/* Числа живут в CONFIG.TV (js/config.js), но эту запись добавляет лид: пока её
   нет, берём значения по умолчанию отсюда. posterFirstSec — когда снять первый
   кадр после первого же отрисованного; posterEverySec — период обновления;
   posterQuality — качество JPEG (0…1). */
const DEFAULT_FIRST_SEC = 20;
const DEFAULT_EVERY_SEC = 180;
const DEFAULT_QUALITY = 0.7;
/** Короче этого — не кадр (пустой/битый blob не кладём) */
const MIN_BLOB_BYTES = 1024;

const firstMs = () => (CONFIG.TV?.posterFirstSec ?? DEFAULT_FIRST_SEC) * 1000;
const everyMs = () => (CONFIG.TV?.posterEverySec ?? DEFAULT_EVERY_SEC) * 1000;
const quality = () => CONFIG.TV?.posterQuality ?? DEFAULT_QUALITY;

/** Последний снятый кадр и признак «ещё не записан в хранилище» */
let last: Blob | null = null;
let dirty = false;
/** Время следующего снимка, мс performance.now(); -1 — первого кадра ещё не было */
let nextAt = -1;
let encoding = false;
let hooked = false;

/** Записать кадр в Cache Storage (замена прежнего). Ошибки глотаем. */
async function save(blob: Blob): Promise<void> {
  try {
    if (typeof caches === 'undefined') return;
    const cache = await caches.open(CACHE_NAME);
    await cache.put(posterKey(), new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } }));
    if (last === blob) dirty = false;
  } catch { /* нет места, нет прав, приватный режим — постер не обязателен */ }
}

/** Вкладка/заставка уходит в фон: запись последнего кадра, если она не успела */
function onVisibility() {
  if (document.visibilityState === 'hidden' && last && dirty) void save(last);
}

/**
 * Зовётся циклом сразу после отрисовки кадра (тот же таск, буфер цел).
 * Снимок — первый через posterFirstSec после первого кадра, дальше каждые
 * posterEverySec.
 */
export function posterTick(canvas: HTMLCanvasElement, now: number): void {
  try {
    if (!app.tv) return;
    if (nextAt < 0) {
      nextAt = now + firstMs();
      if (!hooked) { hooked = true; document.addEventListener('visibilitychange', onVisibility); }
      return;
    }
    if (now < nextAt || encoding || app.paused || document.hidden) return;
    if (!canvas.width || !canvas.height) return;
    nextAt = now + everyMs();
    encoding = true;
    /* toBlob берёт кадр синхронно, прямо здесь; колбэк придёт позже */
    canvas.toBlob(blob => {
      encoding = false;
      if (!blob || blob.size < MIN_BLOB_BYTES) return;
      last = blob; dirty = true;
      void save(blob);
    }, 'image/jpeg', quality());
  } catch {
    encoding = false;
  }
}

/**
 * Зовётся при запуске: показывает сохранённый кадр под заставкой загрузки,
 * пока мир не готов. Читаем как можно раньше — до рендерера и сборки мира.
 */
export function showPoster(): void {
  try {
    if (!app.tv || typeof caches === 'undefined') return;
    const loader = document.getElementById('loader');
    if (!loader) return;
    void caches.open(CACHE_NAME)
      .then(cache => cache.match(posterKey()))
      .then(res => res?.blob())
      .then(blob => {
        /* мир мог собраться раньше, чем прочитался кадр: тогда он уже не нужен */
        if (!blob || blob.size < MIN_BLOB_BYTES || loader.classList.contains('done')) return;
        /* адрес живёт до конца страницы: фон может понадобиться браузеру снова
           (перерисовка, смена размера), а один кадр в сотни КБ — не утечка */
        loader.style.backgroundImage = `url("${URL.createObjectURL(blob)}")`;
        loader.classList.add('poster');
      })
      .catch(() => { /* нет постера — остаётся обычная заставка */ });
  } catch { /* см. выше */ }
}
