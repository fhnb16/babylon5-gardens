import { defineConfig, build, type Plugin, type ResolvedConfig } from 'vite';
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

/* ═══════════════════════════════════════════════════════════════════════════
   PWA-файлы в корне сборки

   sw.js, manifest.webmanifest и icons/ остаются в КОРНЕ репозитория (тесты
   test.mjs читают их оттуда, а единый источник версии — js/version.js).

   • sw.js собирается ОТДЕЛЬНОЙ сборкой в dist/sw.js: самодостаточный модуль
     со вшитой версией. Общий чанк с приложением недопустим — иначе воркер
     мог бы потянуть код страницы. Смена версии меняет байты sw.js, и браузер
     обновляет воркер сам. Регистрация в app/main.ts относительная ('sw.js'),
     поэтому работает и под подкаталогом (base './', GitHub Pages).
   • manifest.webmanifest и icons/ копируются как есть: ссылки внутри
     манифеста относительные и без хешей, переписывать их нечем. Поэтому их
     <link> в index.html помечаются vite-ignore (до разбора разметки Vite):
     иначе Vite унёс бы манифест в assets/ с хешем, и его ссылки на иконки
     сломались бы.
   ═══════════════════════════════════════════════════════════════════════════ */
const PWA_LINK_RE = /<link\b(?=[^>]*\brel="(?:manifest|icon|apple-touch-icon)")(?![^>]*\bvite-ignore\b)/g;

function pwaFiles(): Plugin {
  let cfg: ResolvedConfig;
  return {
    name: 'b5-pwa-files',
    apply: 'build',
    configResolved(c) { cfg = c; },
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace(PWA_LINK_RE, '<link vite-ignore')
    },
    async closeBundle() {
      const root = cfg.root;
      const outDir = resolve(root, cfg.build.outDir);
      cpSync(resolve(root, 'manifest.webmanifest'), resolve(outDir, 'manifest.webmanifest'));
      if (existsSync(resolve(root, 'icons'))) {
        cpSync(resolve(root, 'icons'), resolve(outDir, 'icons'), { recursive: true });
      }
      const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter(file => file.isFile())
        .map(file => resolve(file.parentPath, file.name).slice(outDir.length + 1).replaceAll('\\', '/'))
        .filter(path => path !== 'sw.js').sort()
        .map(path => [path, 'sha256-' + createHash('sha256').update(readFileSync(resolve(outDir, path))).digest('base64')]);
      const revision = createHash('sha256').update(JSON.stringify(files)).digest('hex');
      await build({
        define: { __PWA_FILES__: JSON.stringify(files), __PWA_REVISION__: JSON.stringify(revision) },
        configFile: false,
        root,
        logLevel: 'warn',
        publicDir: false,
        build: {
          outDir,
          emptyOutDir: false,
          copyPublicDir: false,
          target: 'es2022',
          minify: cfg.build.minify,
          sourcemap: false,
          lib: {
            entry: resolve(root, 'sw.js'),
            formats: ['es'],
            fileName: () => 'sw.js'
          }
        }
      });
    }
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
   Отпечаток ядра для кэша мира (app/cache.ts)

   Описание мира и пиксели текстур целиком определяются кодом core/ и
   параметрами мира. Кэш в IndexedDB помечает записи VERSION и этим
   отпечатком: правка ядра без смены версии тоже сбрасывает кэш. Считается
   только при сборке (в режиме разработки кэш выключен).
   ═══════════════════════════════════════════════════════════════════════════ */
function coreHash(root: string): string {
  const dir = resolve(root, 'core');
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith('.ts') && !f.name.endsWith('.test.ts'))
    .map(f => resolve(f.parentPath, f.name))
    .filter(p => !/[\\/]test[\\/]/.test(p.slice(dir.length)))
    .sort();
  const h = createHash('sha256');
  for (const p of files) h.update(p.slice(dir.length).replaceAll('\\', '/')).update('\0').update(readFileSync(p));
  return h.digest('hex').slice(0, 16);
}

/* ═══════════════════════════════════════════════════════════════════════════
   Чанки и modulepreload

   Классический запуск (по умолчанию, и на Android TV, где заставка
   поднимает страницу с нуля при каждом старте) не должен качать и
   разбирать то, что ему не нужно: WebGPURenderer и узловые материалы
   (three/webgpu, three/tsl), трассировщики (pathtracer/, three-gpu-
   pathtracer), OIDN. Они загружаются динамическим import() и ложатся в
   свои чанки сами. Ручные группы (codeSplitting.groups) НЕ заводим: группа
   тянет за собой зависимости (three.core, three-mesh-bvh), и стартовый
   чанк начинал статически импортировать «ленивый». Фильтр ниже лишь
   страхует: чанк трассировщика (pathtracer-*) index.html не предзагружает.
   ═══════════════════════════════════════════════════════════════════════════ */
const LAZY_CHUNK = /(?:^|\/)pathtracer-[\w-]+\.js$/;

export default defineConfig(({ command }) => ({
  base: './',
  publicDir: 'public',
  define: {
    __B5_CORE_HASH__: JSON.stringify(command === 'build' ? coreHash(import.meta.dirname) : '')
  },
  build: {
    outDir: 'dist',
    target: 'es2022',
    emptyOutDir: true,
    /* three сам по себе ~550 КБ — предупреждение о «большом чанке» тут шум */
    chunkSizeWarningLimit: 1024,
    modulePreload: {
      resolveDependencies: (_file: string, deps: string[], ctx: { hostType: 'html' | 'js' }) =>
        ctx.hostType === 'html' ? deps.filter(d => !LAZY_CHUNK.test(d)) : deps
    }
  },
  worker: {
    format: 'es' as const
  },
  plugins: [pwaFiles()]
}));
