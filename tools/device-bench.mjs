#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════════
   Замер на Android-устройстве через adb + DevTools (CDP) WebView.

   Без сборки APK: страница открывается в любом браузере/приложении на
   WebView, у которого включена отладка (у большинства сборок WebView она
   есть: сокеты @webview_devtools_remote_<pid>). Скрипт пробрасывает сокет,
   находит вкладку по подстроке адреса, при необходимости открывает адрес
   и меряет кадры requestAnimationFrame прямо в странице.

     node tools/device-bench.mjs --url "http://192.168.1.228:4173/?mode=tv" \
          [--pkg acr.browser.lightning] [--open] [--wait 25] [--secs 20] [--serial <id>]

   --open   открыть адрес на устройстве (am start VIEW) и подождать --wait с
   --secs   сколько секунд мерить rAF
   Печатает JSON: fps, средний/перцентили кадра, размер канваса, состояние
   window.__b5 (профиль, класс GPU, строка GPU) и window.__b5bench, если
   страница запущена с ?bench.
   ═══════════════════════════════════════════════════════════════════════════ */
import { execFileSync } from 'node:child_process';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const url = String(args.url || '');
const secs = +(args.secs || 20);
const wait = +(args.wait || 25);
const port = +(args.port || 9333);
const pkg = args.pkg ? String(args.pkg) : '';
const adbArgs = args.serial ? ['-s', String(args.serial)] : [];
const adb = (...a) => execFileSync('adb', [...adbArgs, ...a], { encoding: 'utf8' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!url) { console.error('--url обязателен'); process.exit(2); }

if (args.open) {
  const a = ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', `'${url}'`];
  if (pkg) a.push(pkg);
  adb(...a);
  await sleep(wait * 1000);
}

/* все сокеты отладки WebView; ищем тот, где открыта наша страница */
const sockets = [...adb('shell', 'cat /proc/net/unix').matchAll(/@(webview_devtools_remote_\d+|chrome_devtools_remote)/g)]
  .map(m => m[1]);
let target = null;
for (const s of [...new Set(sockets)]) {
  adb('forward', `tcp:${port}`, `localabstract:${s}`);
  try {
    /* Connection: close — сервер отладки WebView обслуживает одно
       соединение за раз: живой keep-alive от fetch не пускал WebSocket */
    const list = await (await fetch(`http://127.0.0.1:${port}/json`, { headers: { Connection: 'close' } })).json();
    target = list.find(p => p.type === 'page' && p.url && p.url.startsWith(url.split('?')[0])) || null;
  } catch { /* сокет без HTTP */ }
  if (target) break;
}
if (!target) { console.error('Страница не найдена ни в одном сокете отладки WebView'); process.exit(1); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const evaluate = expression => new Promise(res => {
  const id = ++seq;
  pending.set(id, res);
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
});

/* ждём первого кадра мира */
for (let i = 0; i < 120; i++) {
  const r = await evaluate('!!window.__b5ready');
  if (r.result?.result?.value) break;
  await sleep(1000);
}

const probe = `(async () => {
  const dts = [];
  let last = performance.now();
  const end = last + ${secs * 1000};
  await new Promise(done => {
    const tick = t => { dts.push(t - last); last = t; if (t < end) requestAnimationFrame(tick); else done(); };
    requestAnimationFrame(tick);
  });
  dts.shift();
  const s = [...dts].sort((a, b) => a - b);
  const q = p => +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1);
  const avg = dts.reduce((a, b) => a + b, 0) / dts.length;
  const c = document.querySelector('canvas');
  return {
    frames: dts.length, fps: +(1000 / avg).toFixed(1), avgMs: +avg.toFixed(1),
    p50: q(0.5), p95: q(0.95), p99: q(0.99), worstMs: +s[s.length - 1].toFixed(1),
    canvas: c ? [c.width, c.height] : null, dpr: devicePixelRatio,
    css: [innerWidth, innerHeight],
    state: window.__b5?.state?.() ?? null,
    bench: window.__b5bench ?? null,
    fpsHud: document.getElementById('fps')?.textContent ?? null
  };
})()`;
/* --eval "<js>": выполнить в странице перед замером (например, задать
   масштаб через window.__b5.dispatch) и подождать --settle с */
if (args.eval) {
  await evaluate(String(args.eval));
  await sleep(+(args.settle || 4) * 1000);
}

/* Время главного потока (CDP Performance.getMetrics) за тот же отрезок: по
   нему видно, кто держит кадр — JS/движок или GPU. */
const call = (method, params = {}) => new Promise(res => {
  const id = ++seq;
  pending.set(id, res);
  ws.send(JSON.stringify({ id, method, params }));
});
const metrics = async () => Object.fromEntries(((await call('Performance.getMetrics')).result?.metrics ?? [])
  .map(m => [m.name, m.value]));
await call('Performance.enable');
const m0 = await metrics();
const r = await evaluate(probe);
const m1 = await metrics();
const out = r.result?.result?.value ?? r;
const span = (m1.Timestamp - m0.Timestamp) || 1;
const share = k => +(((m1[k] ?? 0) - (m0[k] ?? 0)) / span).toFixed(3);
out.mainThread = {
  /* доля времени потока: 1.0 = поток занят всё время */
  task: share('TaskDuration'), script: share('ScriptDuration'),
  layout: share('LayoutDuration'), recalcStyle: share('RecalcStyleDuration'),
  heapMB: +((m1.JSHeapUsedSize ?? 0) / 1048576).toFixed(1)
};
console.log(JSON.stringify(out, null, 1));

/* --profile N: выборочный профиль CPU на N секунд, верх по собственному
   времени функций (файл:строка). Без него не понять, ЧТО держит кадр. */
if (args.profile) {
  await call('Profiler.enable');
  await call('Profiler.setSamplingInterval', { interval: 500 });
  await call('Profiler.start');
  await sleep(+args.profile * 1000);
  const prof = (await call('Profiler.stop')).result.profile;
  const dt = new Map();
  for (let i = 0; i < prof.samples.length; i++) {
    dt.set(prof.samples[i], (dt.get(prof.samples[i]) ?? 0) + (prof.timeDeltas[i] ?? 0));
  }
  const total = [...dt.values()].reduce((a, b) => a + b, 0) || 1;
  const self = new Map();
  for (const n of prof.nodes) {
    const f = n.callFrame;
    const key = `${f.functionName || '(anon)'}  ${f.url.split('/').pop()}:${f.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + (dt.get(n.id) ?? 0));
  }
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, +(args.top || 30));
  console.log('\nсобственное время, % от отрезка:');
  for (const [k, v] of top) console.log(`${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`);
}
ws.close();
adb('forward', '--remove', `tcp:${port}`);
