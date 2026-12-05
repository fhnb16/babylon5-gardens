import * as THREE from 'three';
import { CONFIG } from './config.js';
import { renderScreenRaySurfaces } from '../backends/three/post/contactShadows.ts';
/* SMAA берём готовым проходом three. Своя копия таблиц и шейдеров прожила
   недолго и дважды подвела: сперва я забыл перенести `defines`, и шейдер не
   компилировался, потом разошлась версия зависимости. Здесь всё это чинится
   вместе с three. Путь `three/addons/…` — официальный псевдоним примеров
   в карте exports пакета (r187), а не путь внутрь его каталогов. */
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';

/* ═══════════════════════════════════════════════════════════════════════════
   ТРАССИРОВКА ДЛЯ ФОТО-РЕЖИМА

   Что здесь считается лучами: затенение. Для каждого пикселя из его точки
   выпускается пучок лучей по косинусному распределению в полусфере вокруг
   нормали, и каждый проверяется на пересечение со сценой через буфер
   глубины. За кадр — RAYS лучей, кадры накапливаются, результат сходится.

   Заодно каждый кадр смещается на долю пикселя, поэтому накопление даёт
   ещё и полноценное сглаживание: кроны перестают рябить на краях.

   Ограничение честное: лучи видят только то, что попало на экран. Объект за
   спиной камеры тени не отбросит. Полный трассировщик здесь дал бы результат
   хуже, а не лучше: главный источник — прямая труба на оси, её мягкая тень
   и так считается аналитически и точно.
   ═══════════════════════════════════════════════════════════════════════════ */

export const trace = { active: false, sample: 0, total: 0, debug: 0, rays: 8 };
/* 0 — обычный кадр, 1 — затенение, 2 — переотражённый свет,
   3 — отражения, 4 — шероховатость из альфы кадра */
export const DEBUG_NAMES = ['кадр', 'затенение', 'переотражения', 'отражения',
  'прямой свет', 'шероховатость', 'куда попал луч'];
export function setTraceDebug(v) {
  trace.debug = v;
  if (aoMat) { aoMat.uniforms.uDebug.value = v; trace.sample = 0; }
}

let R = null, S = null, C = null;                    // renderer, scene, camera
let rtNormal, rtBeauty, accum = [], quad, aoMat, showMat, qCam, qScene;
let hidden = [], savedWind = 1, normalMat = null;
const traceSize = new THREE.Vector2();

/* Гальтоново-подобная последовательность для субпиксельного смещения:
   равномернее случайной и не даёт «комков» при малом числе кадров */
function halton(index, base) {
  let f = 1, r = 0, i = index;
  while (i > 0) { f /= base; r += f * (i % base); i = Math.floor(i / base); }
  return r;
}

const VERT = `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }
`;

const AO_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tBeauty, tNormal, tDepth, tPrev;
  uniform mat4 uProj, uProjInv;
  uniform vec2 uRes;
  uniform float uRadius, uIntensity, uSeed, uBlend, uBias, uFogD, uBounce, uReflect, uRefStep, uRefGrow, uMirrorMin;
  uniform float uAoNear, uAoFar, uDebug;
  uniform vec3 uSunA, uSunB, uSunU, uSunV;   // труба-солнце в видовых координатах
  uniform float uSunR, uShadow, uAmbient, uShadowStep, uShadowGrow;
  uniform mat4 uInvView;                     // видовые → мировые
  uniform sampler2D tHull;                   // альбедо корпуса
  uniform float uHullR, uHullL, uWorldRot, uSunGlow;

  vec3 viewPos( vec2 uv, float d ) {
    vec4 c = uProjInv * vec4( uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0 );
    return c.xyz / c.w;
  }
  float hash( vec3 p ) {
    return fract( sin( dot( p, vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 );
  }

  void main() {
    vec4 beauty = texture2D( tBeauty, vUv );
    vec3 col = beauty.rgb;
    float rough = beauty.a;                 // шероховатость записана материалами
    float d = texture2D( tDepth, vUv ).x;
    float ao = 1.0;
    vec3 gi = vec3( 0.0 );
    vec3 refl = vec3( 0.0 );
    float vis = 1.0;

    if ( d < 1.0 ) {
      vec3 P = viewPos( vUv, d );
      vec3 N = normalize( texture2D( tNormal, vUv ).xyz * 2.0 - 1.0 );
      /* базис вокруг нормали для косинусного распределения */
      vec3 up = abs( N.z ) < 0.9 ? vec3( 0.0, 0.0, 1.0 ) : vec3( 1.0, 0.0, 0.0 );
      vec3 T = normalize( cross( up, N ) );
      vec3 B = cross( N, T );

      /* радиус в пикселях: если меньше пары пикселей, все лучи попадут в тот
         же тексель и дадут только шум */
      float pxR = uRadius / max( 0.001, -P.z ) * uProj[1][1] * uRes.y * 0.5;
      float occ = 0.0;
      vec3 bounce = vec3( 0.0 );
      for ( int i = 0; i < RAYS; i ++ ) {
        if ( pxR < 3.0 ) break;
        vec3 seed = vec3( vUv * uRes, uSeed + float( i ) * 1.618 );
        float u = hash( seed );
        float phi = hash( seed + 17.0 ) * 6.28318531;
        float len = 0.15 + 0.85 * hash( seed + 41.0 );

        float sr = sqrt( u );
        vec3 dir = T * ( sr * cos( phi ) ) + B * ( sr * sin( phi ) )
                 + N * sqrt( max( 0.0, 1.0 - u ) );
        vec3 Sp = P + dir * uRadius * len;

        vec4 cp = uProj * vec4( Sp, 1.0 );
        vec2 suv = ( cp.xy / cp.w ) * 0.5 + 0.5;
        if ( suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0 ) continue;

        float sd = texture2D( tDepth, suv ).x;
        if ( sd >= 1.0 ) continue;
        vec3 hit = viewPos( suv, sd );
        float dz = hit.z - Sp.z;                 // вид: −z вперёд, ближе = больше
        /* Затенение обязано быть МЕСТНЫМ. Прежняя модель (радиус / дальность)
           давала 10% затемнения даже от объекта в полутора сотнях метров —
           по всему кадру это складывалось в равномерную дымку, а не в тени.
           Считаем только тех, кто ближе двух радиусов. */
        /* Окно приёма шире радиуса давало чёрные ореолы: дом в 15–28 м перед
           дальним фоном попадал в него и затемнял фон вокруг своего силуэта.
           Принимаем только то, что ближе радиуса, и гасим уже с половины. */
        if ( dz > uBias && dz < uRadius ) {
          float w = 1.0 - smoothstep( uRadius * 0.5, uRadius, dz );
          occ += w;
          /* Луч не просто «загорожен» — он принёс свет с той поверхности.
             Это и есть переотражение: трава подкрашивает стену зелёным,
             ночная улица — тёплым. Тот же пучок лучей, лишняя выборка цвета. */
          bounce += texture2D( tBeauty, suv ).rgb * w;
        }
      }
      ao = 1.0 - clamp( occ / float( RAYS ) * uIntensity, 0.0, 1.0 );
      gi = bounce / float( RAYS ) * uBounce;

      /* ─── ПРЯМОЙ СВЕТ ЛУЧАМИ ───
         Источник задан аналитически — труба радиусом uSunR на оси станции.
         Поэтому теневой луч идёт к НАСТОЯЩЕЙ точке на ней, а не к выдуманной:
         каждая выборка берёт случайную точку по длине и по обхвату трубы.
         Отсюда и мягкая полутень — она следует из размеров источника, а не
         подобрана. Растеризатор здесь не помощник: в three точечный источник
         без карты теней просто светит сквозь всё, и теней от солнца в кадре
         не было вовсе. */
      float lit = 0.0, wsum = 0.0;
      for ( int i = 0; i < RAYS; i ++ ) {
        vec3 sd3 = vec3( vUv * uRes, uSeed + float( i ) * 2.399 );
        float along = hash( sd3 );
        float ang = hash( sd3 + 5.0 ) * 6.28318531;
        vec3 L = mix( uSunA, uSunB, along )
               + ( uSunU * cos( ang ) + uSunV * sin( ang ) ) * uSunR;

        vec3 toL = L - P;
        float dist = length( toL );
        vec3 dir = toL / dist;
        float ndl = dot( N, dir );
        if ( ndl <= 0.0 ) continue;              // источник за поверхностью
        wsum += ndl;

        /* Марш к источнику. Шаг стартует МЕЛКИМ и не зависит от расстояния до
           солнца: раньше он был долей этого расстояния и начинался с 0.9
           юнита — выше большинства крон. Ближние преграды, которые и дают
           видимую тень, просто перешагивались, и свет читался как растровый. */
        float blocked = 0.0;
        float st = uShadowStep;
        float travel = st * ( 0.5 + hash( sd3 + 11.0 ) );
        for ( int s = 0; s < SHADOW_STEPS; s ++ ) {
          vec3 sp = P + dir * travel;
          vec4 cp = uProj * vec4( sp, 1.0 );
          vec2 suv = ( cp.xy / cp.w ) * 0.5 + 0.5;
          if ( suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0 ) break;
          float sdp = texture2D( tDepth, suv ).x;
          if ( sdp < 1.0 ) {
            vec3 hp2 = viewPos( suv, sdp );
            float gap2 = hp2.z - sp.z;
            /* преграда between точкой и источником — но не бесконечно
               толстая: за экраном её толщину знать неоткуда */
            if ( gap2 > uBias && gap2 < uRadius * 6.0 ) { blocked = 1.0; break; }
          }
          travel += st;
          st *= uShadowGrow;
          if ( travel > dist ) break;
        }
        lit += ndl * ( 1.0 - blocked );
      }
      if ( wsum > 0.0 ) vis = lit / wsum;

      /* ─── Отражения: пересечение с настоящими телами ───
         Отражать здесь может только то, что есть в цилиндре: труба-солнце и
         борт станции. Оба — цилиндры вдоль оси, и луч пересекается с ними
         ФОРМУЛОЙ, а не маршем по экрану. Экранный марш давал чёрные пятна
         там, где луч уходил за кадр, хотя борт в той стороне есть. */
      /* Зеркалить должно только по-настоящему гладкое. Прежний порог 0.25 с
         линейным весом давал металлу с шероховатостью 0.45 больше половины
         зеркала, а фасадам треть — колонны и дома блестели хромом. Четвёртая
         степень от нормированной гладкости оставляет отражение почти одной
         воде: вода 24%, металл и фасады — ноль. */
      float smoothness = pow( clamp( ( 1.0 - rough - uMirrorMin ) /
        max( 1e-4, 1.0 - uMirrorMin ), 0.0, 1.0 ), 4.0 );
      if ( smoothness > 0.02 ) {
        vec3 V = normalize( P );
        vec3 Rd = reflect( V, N );

        /* в мировые координаты: тела заданы там */
        vec3 wo = ( uInvView * vec4( P, 1.0 ) ).xyz;
        vec3 wd = normalize( ( uInvView * vec4( Rd, 0.0 ) ).xyz );

        vec3 hitCol = vec3( 0.0 );
        float got = 0.0;

        /* Сперва марш по экрану: только он видит фермы, деревья и дома —
           всё, что стоит между водой и бортом. Аналитика их не знает, и
           одной ею река выходила чёрной с белой полосой солнца. */
        vec3 mp = P;
        float mst = uRefStep * ( 0.6 + 0.8 * hash( vec3( vUv * uRes, uSeed ) ) );
        for ( int i = 0; i < REF_STEPS; i ++ ) {
          mp += Rd * mst;
          vec4 mc = uProj * vec4( mp, 1.0 );
          vec2 muv = ( mc.xy / mc.w ) * 0.5 + 0.5;
          if ( muv.x < 0.0 || muv.x > 1.0 || muv.y < 0.0 || muv.y > 1.0 ) break;
          float md = texture2D( tDepth, muv ).x;
          if ( md < 1.0 ) {
            vec3 mh = viewPos( muv, md );
            float mg = mh.z - mp.z;
            if ( mg > 0.0 && mg < mst * 2.0 && mh.z < P.z
                 && length( muv - vUv ) * uRes.y > 2.0 ) {
              vec2 me = abs( muv - 0.5 ) * 2.0;
              /* у кромки кадра гасим и уступаем место аналитике */
              got = smoothstep( 0.0, 0.14, 1.0 - max( me.x, me.y ) );
              hitCol = texture2D( tBeauty, muv ).rgb;
              break;
            }
          }
          mst *= uRefGrow;
        }

        /* труба-солнце: ближний корень, луч идёт снаружи внутрь */
        vec3 farCol = vec3( 0.0 );
        float farGot = 0.0;
        float a = dot( wd.xy, wd.xy );
        if ( a > 1e-6 ) {
          float b = 2.0 * dot( wo.xy, wd.xy );
          float c0 = dot( wo.xy, wo.xy ) - uSunR * uSunR;
          float disc = b * b - 4.0 * a * c0;
          if ( disc > 0.0 ) {
            float tS = ( -b - sqrt( disc ) ) / ( 2.0 * a );
            if ( tS > 0.02 && abs( wo.z + wd.z * tS ) < uHullL * 0.5 ) {
              farCol = vec3( 1.0, 0.94, 0.78 ) * uSunGlow;
              farGot = 1.0;
            }
          }

          /* борт станции: дальний корень, мы внутри цилиндра */
          if ( farGot < 0.5 ) {
            float cH = dot( wo.xy, wo.xy ) - uHullR * uHullR;
            float dH = b * b - 4.0 * a * cH;
            if ( dH > 0.0 ) {
              float tH = ( -b + sqrt( dH ) ) / ( 2.0 * a );
              vec3 hw = wo + wd * tH;
              if ( tH > 0.02 && abs( hw.z ) < uHullL * 0.5 ) {
                /* Цвет берём из альбедо корпуса по UV точки попадания.
                   Мир вращается — угол снимаем поворотом назад. */
                float th = atan( hw.x, hw.y ) - uWorldRot;
                /* развёртка корпуса: u = θ/2π (v2.12.0; было 0.5 − θ/2π —
                   корпус под углом π − θ, та же ошибка, что в отражении воды) */
                float uu = fract( th / 6.28318531 );
                float vv = hw.z / uHullL + 0.5;
                farCol = texture2D( tHull, vec2( uu, vv ) ).rgb;
                farGot = 1.0;
              }
            }
          }
        }

        /* Экранное попадание в приоритете, аналитика добирает остаток:
           там, где луч ушёл за кадр, борт цилиндра всё равно есть. */
        vec3 mix2 = hitCol * got + farCol * farGot * ( 1.0 - got );
        float any = max( got, farGot );
        if ( any > 0.001 ) {
          float fres = pow( 1.0 - max( 0.0, dot( -V, N ) ), 4.0 );
          refl = mix2 * smoothness * ( 0.05 + 0.95 * fres ) * uReflect;
        }
      }

      /* Затенение — местный эффект. На дальнем плане цвет уже определяется
         туманом, и умножать его на AO нельзя: картинка сереет и теряет
         контраст. Гасим ровно тем же законом, что и туман сцены. */
      /* Контактное затенение — эффект вблизи. На дальнем плане радиус
         проецируется в доли пикселя, и остаётся только низкочастотный мусор:
         на корпусе он читается как пятна. Гасим по расстоянию, а туман
         добавляет второе затухание — там цвет и так им определяется. */
      float dist = length( P );
      float near = 1.0 - smoothstep( uAoNear, uAoFar, dist );
      float fogAmt = exp( - ( dist * uFogD ) * ( dist * uFogD ) );
      float k = near * fogAmt;
      ao = mix( 1.0, ao, k );
      gi *= k;
      refl *= k;
    }

    /* Отражённый свет красится в цвет самой поверхности — так и работает
       диффузное переотражение. Зеркальная составляющая добавляется поверх. */
    /* В тени остаётся только рассеянный свет полусферы — его доля uAmbient.
       Так теневой луч и превращается в освещение: не в тёмное пятно поверх
       картинки, а в отсутствие прямого света. */
    float shade = mix( 1.0, mix( uAmbient, 1.0, vis ), uShadow );
    vec3 cur = col * ao * shade + col * gi + refl;

    /* Отладка: показать ТОЛЬКО вклад лучей, без исходной картинки. Накопление
       идёт как обычно, поэтому видно и схождение, и что именно посчитано. */
    if ( uDebug > 0.5 ) {
      if ( uDebug < 1.5 )      cur = vec3( ao );
      else if ( uDebug < 2.5 ) cur = gi * 4.0;
      else if ( uDebug < 3.5 ) cur = refl * 4.0;
      else if ( uDebug < 4.5 ) cur = vec3( vis );
      else if ( uDebug < 5.5 ) cur = vec3( d < 1.0 ? 1.0 : 0.0 ) * vec3( 1.0 - rough );
      else {
        /* куда попал отражённый луч: зелёный — нашёл цель, красный — ушёл
           за экран, чёрный — поверхность не отражает */
        float sm = 1.0 - rough;
        cur = sm > 0.25
          ? ( length( refl ) > 0.0001 ? vec3( 0.1, 0.9, 0.2 ) : vec3( 0.9, 0.15, 0.1 ) )
          : vec3( 0.0 );
      }
    }
    /* Первый кадр начинает историю, в том числе после смены размера. */
    if ( uBlend < 1.0 ) cur = mix( texture2D( tPrev, vUv ).rgb, cur, uBlend );
    gl_FragColor = vec4( cur, 1.0 );
  }
`;

/* При рендере в буфер three не применяет ни тонмаппинг, ни перевод в sRGB —
   это делается только при выводе на канвас. Значит, любой постпроцесс обязан
   выполнить их сам. Общий кусок для трассировки и для FXAA. */
export const TONEMAP_GLSL = `
  vec3 aces( vec3 x ) {
    const mat3 inM = mat3(
      0.59719, 0.07600, 0.02840,
      0.35458, 0.90834, 0.13383,
      0.04823, 0.01566, 0.83777 );
    const mat3 outM = mat3(
       1.60475, -0.10208, -0.00327,
      -0.53108,  1.10813, -0.07276,
      -0.07367, -0.00605,  1.07602 );
    vec3 v = inM * x;
    vec3 a = v * ( v + 0.0245786 ) - 0.000090537;
    vec3 b = v * ( 0.983729 * v + 0.4329510 ) + 0.238081;
    return clamp( outM * ( a / b ), 0.0, 1.0 );
  }
  vec3 toScreen( vec3 linear, float exposure ) {
    vec3 c = aces( linear * exposure );
    return mix( c * 12.92, 1.055 * pow( max( c, vec3( 0.0 ) ), vec3( 0.41666 ) ) - 0.055,
                step( 0.0031308, c ) );
  }
`;

const SHOW_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tAccum;
  uniform float uExposure;
  ${TONEMAP_GLSL}
  void main() {
    gl_FragColor = vec4( toScreen( texture2D( tAccum, vUv ).rgb, uExposure ), 1.0 );
  }
`;

function makeTargets(w, h) {
  const depth = new THREE.DepthTexture(w, h);
  depth.format = THREE.DepthFormat;
  depth.type = THREE.UnsignedIntType;
  rtNormal = new THREE.WebGLRenderTarget(w, h, {
    depthTexture: depth, depthBuffer: true,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter
  });
  /* Цвет и глубина берутся из одной субпиксельной выборки. Сглаживание
     набирается смещением камеры, без отдельного MSAA-буфера цвета. */
  rtBeauty = new THREE.WebGLRenderTarget(w, h, {
    type: hdrTypeFor(R), depthBuffer: true,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter
  });
  accum = [0, 1].map(() => new THREE.WebGLRenderTarget(w, h, {
    type: hdrTypeFor(R), depthBuffer: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter
  }));
}

function dispose() {
  for (const t of [rtNormal, rtBeauty, ...accum]) t?.dispose();
  rtNormal?.depthTexture?.dispose();
  accum = [];
  quad?.geometry.dispose();
  aoMat?.dispose(); showMat?.dispose(); normalMat?.dispose();
  normalMat = null;
  quad = aoMat = showMat = qScene = qCam = null;
}

/** Прозрачное в буфер нормалей не пускаем: пятна теней и пылинки записали бы
    глубину прямо над землёй и залили бы кадр ложным затенением. */
function hideTransparent(root) {
  hidden = [];
  root.traverse(o => {
    const m = o.material;
    if (o.visible && m && (Array.isArray(m) ? m[0]?.transparent : m.transparent)) {
      hidden.push(o); o.visible = false;
    }
  });
}
const restoreTransparent = () => { for (const o of hidden) o.visible = true; hidden = []; };

/** Параметры трассировки для текущего устройства */
export function tracePlan(mobile) {
  const P = CONFIG.PHOTO;
  return mobile
    ? { rays: P.mobileRays, samples: P.mobileSamples,
        refSteps: P.mobileRefSteps, shadowSteps: P.mobileShadowSteps }
    : { rays: P.rays, samples: P.samples,
        refSteps: P.refSteps, shadowSteps: P.shadowSteps };
}

export function startTrace(renderer, scene, camera, windUniform, mobile = false) {
  if (trace.active) return;
  R = renderer; S = scene; C = camera;
  const P = CONFIG.PHOTO;
  const plan = tracePlan(mobile);

  /* Плотность пикселей задаёт main: во время съёмки он поднимает её до
     масштаба снимка, и буферы здесь просто повторяют текущий размер. */
  renderer.getDrawingBufferSize(traceSize);
  makeTargets(traceSize.x, traceSize.y);

  /* мир должен замереть: любое движение обнуляет накопленное */
  savedWind = windUniform.value;
  windUniform.value = 0;

  qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  qScene = new THREE.Scene();
  aoMat = new THREE.ShaderMaterial({
    defines: { RAYS: plan.rays, REF_STEPS: plan.refSteps, SHADOW_STEPS: plan.shadowSteps },
    vertexShader: VERT, fragmentShader: AO_FRAG,
    uniforms: {
      tBeauty: { value: rtBeauty.texture }, tNormal: { value: rtNormal.texture },
      tDepth: { value: rtNormal.depthTexture }, tPrev: { value: accum[1].texture },
      uProj: { value: new THREE.Matrix4() }, uProjInv: { value: new THREE.Matrix4() },
      uRes: { value: traceSize },
      uRadius: { value: P.radius }, uIntensity: { value: P.intensity },
      uBias: { value: P.bias }, uSeed: { value: 0 }, uBlend: { value: 1 },
      uFogD: { value: 0 }, uBounce: { value: P.bounce },
      uReflect: { value: P.reflect }, uRefStep: { value: P.refStep },
      uRefGrow: { value: P.refGrow },
      uMirrorMin: { value: P.mirrorMin },
      uAoNear: { value: P.aoNear }, uAoFar: { value: P.aoFar },
      uDebug: { value: 0 },
      uSunA: { value: new THREE.Vector3() }, uSunB: { value: new THREE.Vector3() },
      uSunU: { value: new THREE.Vector3() }, uSunV: { value: new THREE.Vector3() },
      uSunR: { value: CONFIG.SUN.r }, uShadow: { value: P.shadow },
      uShadowStep: { value: P.shadowStep }, uShadowGrow: { value: P.shadowGrow },
      uAmbient: { value: 0.22 },
      uInvView: { value: new THREE.Matrix4() },
      tHull: { value: null }, uHullR: { value: CONFIG.R },
      uHullL: { value: CONFIG.L }, uWorldRot: { value: 0 },
      uSunGlow: { value: P.sunGlow }
    }
  });
  showMat = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: SHOW_FRAG,
    uniforms: { tAccum: { value: accum[0].texture }, uExposure: { value: renderer.toneMappingExposure } }
  });
  /* DoubleSide обязателен: корпус станции рисуется изнанкой, и односторонний
     материал не записал бы землю в буфер глубины — лучи проходили бы сквозь
     пол, и затенения на земле не было бы вовсе. */
  normalMat = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });

  quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), aoMat);
  quad.frustumCulled = false;
  qScene.add(quad);

  trace.active = true;
  trace.sample = 0;
  trace.total = plan.samples;
  trace.rays = plan.rays;
}

/** Один шаг накопления. Возвращает долю готовности 0…1 */
export function traceStep() {
  if (!trace.active) return 1;
  R.getDrawingBufferSize(traceSize);
  const { x: w, y: h } = traceSize;
  /* При повороте экрана или смене DPR все проходы переходят на одну
     сетку пикселей. История прежнего ракурса больше не совпадает с ней. */
  if (rtBeauty.width !== w || rtBeauty.height !== h) {
    for (const target of [rtNormal, rtBeauty, ...accum]) target.setSize(w, h);
    trace.sample = 0;
  }
  const n = trace.sample;

  /* набрали нужное — дальше только показываем, не жжём кадры впустую */
  if (n >= trace.total) {
    showAccum(accum[(n - 1) % 2 === 0 ? 0 : 1]);
    return 1;
  }

  /* субпиксельное смещение — оно же даёт сглаживание */
  C.setViewOffset(w, h, halton(n + 1, 2) - 0.5, halton(n + 1, 3) - 0.5, w, h);
  C.updateProjectionMatrix();

  /* нормали и глубина */
  /* Туман и фон не трогаем: MeshNormalMaterial их не читает, а переключение
     scene.fog заставляло three держать по два варианта программы на каждый
     материал и менять их каждый кадр. */
  hideTransparent(S);
  S.overrideMaterial = normalMat;
  R.setRenderTarget(rtNormal);
  R.render(S, C);
  S.overrideMaterial = null;
  restoreTransparent();

  /* сам кадр — в линейном пространстве, без тонмаппинга */
  R.setRenderTarget(rtBeauty);
  renderScreenRaySurfaces(S, () => R.render(S, C));

  /* Труба-солнце в видовых координатах. Ось станции неподвижна относительно
     вращения мира (вращение идёт вокруг неё же), поэтому достаточно перевести
     её концы камерой. uSunU и uSunV — перпендикуляры для обхвата трубы. */
  const SUN = CONFIG.SUN;
  _sunP.set(0, 0, -SUN.len / 2).applyMatrix4(C.matrixWorldInverse);
  aoMat.uniforms.uSunA.value.copy(_sunP);
  _sunP.set(0, 0, SUN.len / 2).applyMatrix4(C.matrixWorldInverse);
  aoMat.uniforms.uSunB.value.copy(_sunP);
  _sunAxis.subVectors(aoMat.uniforms.uSunB.value, aoMat.uniforms.uSunA.value).normalize();
  _sunU.set(1, 0, 0).cross(_sunAxis);
  if (_sunU.lengthSq() < 1e-6) _sunU.set(0, 1, 0).cross(_sunAxis);
  _sunU.normalize();
  _sunV.crossVectors(_sunAxis, _sunU).normalize();
  aoMat.uniforms.uSunU.value.copy(_sunU);
  aoMat.uniforms.uSunV.value.copy(_sunV);
  aoMat.uniforms.uAmbient.value = ambientShare;
  aoMat.uniforms.uInvView.value.copy(C.matrixWorld);
  aoMat.uniforms.uWorldRot.value = traceWorldRot;
  aoMat.uniforms.tHull.value = hullAlbedo;

  /* трассировка затенения и накопление */
  const src = accum[n % 2 === 0 ? 1 : 0], dst = accum[n % 2 === 0 ? 0 : 1];
  aoMat.uniforms.tPrev.value = src.texture;
  aoMat.uniforms.uProj.value.copy(C.projectionMatrix);
  aoMat.uniforms.uProjInv.value.copy(C.projectionMatrixInverse);
  aoMat.uniforms.uSeed.value = n * 7.31;
  aoMat.uniforms.uDebug.value = trace.debug;
  aoMat.uniforms.uFogD.value = S.fog ? S.fog.density : 0;
  aoMat.uniforms.uBlend.value = 1 / (n + 1);
  quad.material = aoMat;
  R.setRenderTarget(dst);
  R.render(qScene, qCam);

  /* Показать накопленное — через ту же постобработку, что и обычный кадр:
     иначе включение трассировки выключало бы свечение и лучи. */
  showAccum(dst);

  C.clearViewOffset();
  trace.sample = Math.min(n + 1, trace.total);
  return trace.sample / trace.total;
}

/* ═══════════════════════════════════════════════════════════════════════════
   FXAA — альтернатива суперсэмплингу для слабых устройств

   Сглаживает по контрасту яркости постфильтром: дёшево, но замыливает мелкие
   детали (разметку дорог, окна фасадов, решётку ферм). Суперсэмплинг честнее,
   зато стоит квадрат масштаба. Выбор за пользователем.

   Кадр идёт через буфер, поэтому тонмаппинг здесь свой — тот же, что у
   трассировки. Сглаживать нужно именно экранные значения: по линейному HDR
   контраст яркости считается неверно.
   ═══════════════════════════════════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════════════════════════════════
   ШУМОПОДАВИТЕЛЬ

   Двусторонний фильтр: усредняет соседей, но взвешивает их по близости
   ЦВЕТА. Зерно, у которого соседи похожи, сглаживается; кромка, где соседи
   резко отличаются, остаётся. Обычное размытие стёрло бы и то и другое.

   Это не замена выборкам: деталей, которых ещё нет, он не создаст. Зато
   картинка становится чище, и снимок можно делать раньше.
   ═══════════════════════════════════════════════════════════════════════════ */
const DENOISE_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  uniform sampler2D tGuide;      // нормаль в RGB, глубина в альфе
  uniform vec2 uRes;
  uniform float uSigma, uRadius, uHasGuide;
  uniform float uNormalW, uDepthW;

  void main() {
    vec3 c0 = texture2D( tSrc, vUv ).rgb;
    vec4 g0 = texture2D( tGuide, vUv );
    float l0 = dot( c0, vec3( 0.2126, 0.7152, 0.0722 ) );

    vec3 sum = vec3( 0.0 );
    float wsum = 0.0;
    for ( int y = -DENOISE_R; y <= DENOISE_R; y ++ ) {
      for ( int x = -DENOISE_R; x <= DENOISE_R; x ++ ) {
        vec2 off = vec2( float( x ), float( y ) ) * uRadius / uRes;
        vec2 uv2 = vUv + off;
        vec3 c = texture2D( tSrc, uv2 ).rgb;

        /* ядро по расстоянию — то самое «à-trous»: при растущем шаге веса
           остаются прежними, а охват удваивается */
        float w = exp( -float( x * x + y * y ) * 0.08 );

        if ( uHasGuide > 0.5 ) {
          vec4 g = texture2D( tGuide, uv2 );
          /* Нормаль: соседи с другой ориентацией — другая поверхность.
             Степень делает переход резким, и грань не размазывается. */
          float dn = max( 0.0, dot( g0.xyz, g.xyz ) );
          w *= pow( dn, uNormalW );
          /* Глубина: разрыв означает другой предмет. Допуск растёт с
             расстоянием — на дальнем плане шаг глубины между соседними
             пикселями сам по себе больше. */
          float dd = abs( g0.a - g.a ) / max( 1.0, g0.a * uDepthW );
          w *= exp( -dd * dd );
        }

        /* и по яркости самого кадра — от одиночных выбросов */
        float dl = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ) - l0;
        w *= exp( -dl * dl / max( 1e-5, uSigma ) );

        sum += c * w;
        wsum += w;
      }
    }
    gl_FragColor = vec4( sum / max( 1e-5, wsum ), 1.0 );
  }
`;

/* ═══════════════════════════════════════════════════════════════════════════
   РЕЗКОСТЬ ПРИ РАСТЯЖЕНИИ

   Считать путь в доле разрешения дёшево, но растянутая картинка мылится.
   Темпоральный апскейл тут не поможет: он берёт данные из предыдущих кадров
   со смещённой выборкой, а трассировка уже делает ровно это — четыреста
   выборок с дрожанием внутри пикселя. Новой информации взять неоткуда.

   Потерянные высокие частоты не вернуть, но оставшиеся можно подчеркнуть.
   Контрастно-адаптивная резкость поднимает перепад там, где он есть, и не
   трогает ровные места: там подъём дал бы только шум.
   ═══════════════════════════════════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════════════════════════════════
   МАСШТАБИРОВАНИЕ С СОХРАНЕНИЕМ КРОМОК

   Из семейства DLSS/XeSS/FSR в WebGL переносится только FSR 1.0: остальные
   требуют либо драйвера с тензорными ядрами, либо вычислительных шейдеров
   WebGPU. FSR 1.0 чисто пространственный и состоит из двух проходов —
   масштаба и резкости. Резкость у нас уже была; здесь недостающая половина.

   Билинейное растяжение усредняет четыре соседних текселя одинаково и
   размывает кромку. Здесь вес каждого соседа падает с расстоянием по
   квадратичному ядру, а направление кромки определяется по перепаду яркости:
   вдоль кромки соседи берутся охотнее, поперёк — почти не берутся.

   Это не отдельный проход, а функция easu(), встроенная в финальный проход
   (FXAA_FRAG): отдельный полноэкранный проход растяжения стоил бы ещё одной
   записи и чтения всего кадра — на ТВ-чипе, упёртом в пропускную способность
   памяти, это дороже самого растяжения. Прежде здесь был отдельный проход,
   но его материал так и не создавался, и кадр просто растягивался билинейно.
   ═══════════════════════════════════════════════════════════════════════════ */
const UPSCALE_FRAG = `
  float lum( vec3 c ) { return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ); }

  /* Кроме самого отсчёта отдаёт то, что нужно резкости, из тех же выборок:
     границы ближних четырёх текселей (minC/maxC) и среднее внешнего кольца из
     восьми (ringC). Лишних обращений к памяти резкость не делает. */
  vec3 easu( sampler2D tSrc, vec2 uv, vec2 srcRes, out vec3 minC, out vec3 maxC, out vec3 ringC ) {
    vec2 px = 1.0 / srcRes;
    vec2 sp = uv * srcRes - 0.5;
    vec2 base = ( floor( sp ) + 0.5 ) * px;
    vec2 f = fract( sp );

    /* Двенадцать текселей крестом 4×3: по четырём диагональ не из чего
       восстановить, и наклонные кромки выходили ступеньками. Именно такую
       окрестность берёт EASU. */
    vec3 b = texture2D( tSrc, base + px * vec2( 0.0, -1.0 ) ).rgb;
    vec3 c = texture2D( tSrc, base + px * vec2( 1.0, -1.0 ) ).rgb;
    vec3 e = texture2D( tSrc, base + px * vec2( -1.0, 0.0 ) ).rgb;
    vec3 fq = texture2D( tSrc, base ).rgb;
    vec3 g = texture2D( tSrc, base + px * vec2( 1.0, 0.0 ) ).rgb;
    vec3 h = texture2D( tSrc, base + px * vec2( 2.0, 0.0 ) ).rgb;
    vec3 i = texture2D( tSrc, base + px * vec2( -1.0, 1.0 ) ).rgb;
    vec3 j = texture2D( tSrc, base + px * vec2( 0.0, 1.0 ) ).rgb;
    vec3 k = texture2D( tSrc, base + px * vec2( 1.0, 1.0 ) ).rgb;
    vec3 l = texture2D( tSrc, base + px * vec2( 2.0, 1.0 ) ).rgb;
    vec3 n = texture2D( tSrc, base + px * vec2( 0.0, 2.0 ) ).rgb;
    vec3 o = texture2D( tSrc, base + px * vec2( 1.0, 2.0 ) ).rgb;

    /* Направление кромки. Перепад считается по яркости в обе стороны от
       центра: где он резче, туда весы и склоняются. */
    float lb = lum( b ), lc = lum( c ), le = lum( e ), lf = lum( fq );
    float lg = lum( g ), lh = lum( h ), li = lum( i ), lj = lum( j );
    float lk = lum( k ), ll = lum( l ), ln = lum( n ), lo = lum( o );

    vec2 dir = vec2( 0.0 );
    float len = 0.0;
    /* четыре подокна 2×2 — как в EASU, по одному на каждый угол */
    for ( int q = 0; q < 4; q ++ ) {
      float c0, c1, c2, c3, c4;
      if ( q == 0 ) { c0 = lf; c1 = lb; c2 = le; c3 = lg; c4 = lj; }
      else if ( q == 1 ) { c0 = lg; c1 = lc; c2 = lf; c3 = lh; c4 = lk; }
      else if ( q == 2 ) { c0 = lj; c1 = lf; c2 = li; c3 = lk; c4 = ln; }
      else { c0 = lk; c1 = lg; c2 = lj; c3 = ll; c4 = lo; }

      float dx = c2 - c3;                 // перепад по горизонтали
      float dy = c1 - c4;                 // по вертикали
      float lenq = clamp( abs( dx ) + abs( dy ), 0.0, 1.0 );
      lenq = 1.0 - lenq;
      lenq = lenq * lenq;
      dir += vec2( dx, dy );
      len += lenq;
    }
    len *= 0.25;

    /* Вдоль кромки соседи берутся охотнее, поперёк почти не берутся: на этом
       и держится резкость наклонных границ. dir — градиент, то есть
       направление ПОПЁРЕК кромки; вдоль неё — переставленные компоненты.
       Раньше сжатие весов шло по самому градиенту, и кромка размывалась
       поперёк — ровно наоборот задуманному. */
    float dl = length( dir ) + 1e-5;
    vec2 d = dir / dl;
    float stretch = mix( 1.0, 0.28, clamp( dl * 2.0, 0.0, 1.0 ) );
    vec2 w = mix( vec2( 1.0 ), vec2( stretch ), abs( d.yx ) );

    vec2 t = f * f * ( 3.0 - 2.0 * f );
    t = mix( vec2( 0.5 ), t, mix( vec2( 1.0 ), w, 1.0 - len ) );

    minC = min( min( fq, g ), min( j, k ) );
    maxC = max( max( fq, g ), max( j, k ) );
    ringC = ( b + c + e + h + i + l + n + o ) * 0.125;

    vec3 top = mix( fq, g, t.x );
    vec3 bot = mix( j, k, t.x );
    return mix( top, bot, t.y );
  }
`;

/* Резкость при растяжении — тоже функция финального прохода, а не проход.
   Нерезкая маска строится по уже прочитанным текселям растяжения: центр
   против среднего внешнего кольца. Результат зажат в границы ближних четырёх
   текселей, как в RCAS: подъём не выходит за то, что было в окрестности, и
   ореолов вокруг кромок (особенно вокруг HDR-трубы) не даёт. */
const SHARP_FRAG = `
  vec3 sharpen( vec3 c, vec3 ring, vec3 lo, vec3 hi, float amount ) {
    /* Насколько окрестность вообще контрастна. На ровном месте размах близок
       к нулю, и подъём там только вытащил бы зерно. */
    float mn = lum( lo ), mx = lum( hi );
    float contrast = clamp( ( mx - mn ) * 4.0, 0.0, 1.0 );
    /* классическая нерезкая маска, но сила следует контрасту */
    return clamp( c + ( c - ring ) * amount * contrast, lo, hi );
  }
`;

/* glslSmartDeNoise — тот, что лежит в самой библиотеке трассировщика.
   Работает только по цвету: направляющих не знает, поэтому детали мылит, но
   на вид мягче и стоит один проход. Оставлен как выбор: на гладких сценах
   его результат приятнее. */
const SMART_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  uniform vec2 uRes;
  uniform float uSigma, uKSigma, uThreshold;

  void main() {
    float radius = round( uKSigma * uSigma );
    float radQ = radius * radius;
    float invSigmaQx2 = 0.5 / ( uSigma * uSigma );
    float invSigmaQx2PI = 0.15915494 * invSigmaQx2;
    float invThresholdSqx2 = 0.5 / ( uThreshold * uThreshold );
    float invThresholdSqrt2PI = 0.39894228 / uThreshold;

    vec3 c0 = texture2D( tSrc, vUv ).rgb;
    float zBuff = 0.0;
    vec3 aBuff = vec3( 0.0 );
    vec2 size = uRes;

    for ( float x = -SMART_R; x <= SMART_R; x ++ ) {
      for ( float y = -SMART_R; y <= SMART_R; y ++ ) {
        vec2 d = vec2( x, y );
        if ( dot( d, d ) > radQ ) continue;
        float blurFactor = exp( -dot( d, d ) * invSigmaQx2 ) * invSigmaQx2PI;
        vec3 walk = texture2D( tSrc, vUv + d / size ).rgb;
        vec3 dC = walk - c0;
        float deltaFactor = exp( -dot( dC, dC ) * invThresholdSqx2 )
          * invThresholdSqrt2PI * blurFactor;
        zBuff += deltaFactor;
        aBuff += deltaFactor * walk;
      }
    }
    gl_FragColor = vec4( aBuff / max( 1e-5, zBuff ), 1.0 );
  }
`;

/* Временное накопление: кадр смешивается с предыдущим по скользящему
   среднему. Стоит копейки и не трогает детали вовсе, но работает только на
   неподвижной камере — движение оставляет шлейф. В фото-режиме камера как
   раз неподвижна. */
const EMA_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc, tPrev;
  uniform float uAlpha, uHasPrev;
  void main() {
    vec3 c = texture2D( tSrc, vUv ).rgb;
    vec3 p = texture2D( tPrev, vUv ).rgb;
    gl_FragColor = vec4( uHasPrev > 0.5 ? mix( c, p, uAlpha ) : c, 1.0 );
  }
`;

const FXAA_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tScene, tGlow, tRays;
  uniform vec2 uRes, uSrcRes;
  uniform float uExposure, uGlow, uRays, uFxaa, uUp, uSharp;
  ${TONEMAP_GLSL}
  ${UPSCALE_FRAG}
  ${SHARP_FRAG}

  /* Свечение и лучи складываются с яркостью сцены ДО тонмаппинга —
     так ведёт себя рассеяние света в оптике. */
  vec3 sceneAt( vec2 uv ) {
    vec3 c = texture2D( tScene, uv ).rgb * uExposure;
    c += texture2D( tGlow, uv ).rgb * uGlow;
    c += texture2D( tRays, uv ).rgb * uRays;
    return c;
  }
  vec3 fetch( vec2 uv ) { return toScreen( sceneAt( uv ), 1.0 ); }
  float luma( vec3 c ) { return dot( c, vec3( 0.299, 0.587, 0.114 ) ); }

  void main() {
    /* Кадр посчитан в доле разрешения: растягиваем с сохранением кромок и
       подчёркиваем резкостью прямо здесь, в выводе на канвас. FXAA поверх
       растяжения не идёт: ему нужны растянутые соседи, то есть ещё восемь
       растяжений на пиксель. Сглаживание в этом режиме даёт TAA или MSAA
       буфера сцены — до растяжения, как и положено для FSR. */
    if ( uUp > 0.5 ) {
      vec3 lo, hi, ring;
      vec3 up = easu( tScene, vUv, uSrcRes, lo, hi, ring );
      vec3 hdr = sharpen( up, ring, lo, hi, uSharp ) * uExposure;
      hdr += texture2D( tGlow, vUv ).rgb * uGlow;
      hdr += texture2D( tRays, vUv ).rgb * uRays;
      gl_FragColor = vec4( toScreen( hdr, 1.0 ), 1.0 );
      return;
    }

    vec3 rgbM = fetch( vUv );
    /* Без FXAA выходим сразу: каждая fetch() — три чтения текстуры и ACES,
       и четыре соседа раньше считались впустую до этой проверки. */
    if ( uFxaa < 0.5 ) {
      gl_FragColor = vec4( rgbM, 1.0 );
      return;
    }
    vec2 rcp = 1.0 / uRes;
    float lM  = luma( rgbM );
    float lNW = luma( fetch( vUv + vec2( -1.0, -1.0 ) * rcp ) );
    float lNE = luma( fetch( vUv + vec2(  1.0, -1.0 ) * rcp ) );
    float lSW = luma( fetch( vUv + vec2( -1.0,  1.0 ) * rcp ) );
    float lSE = luma( fetch( vUv + vec2(  1.0,  1.0 ) * rcp ) );

    float lMin = min( lM, min( min( lNW, lNE ), min( lSW, lSE ) ) );
    float lMax = max( lM, max( max( lNW, lNE ), max( lSW, lSE ) ) );
    /* ровный участок не трогаем — иначе фильтр мылит всё подряд */
    if ( lMax - lMin < max( 0.0312, lMax * 0.125 ) ) {
      gl_FragColor = vec4( rgbM, 1.0 );
      return;
    }

    vec2 dir = vec2( -( ( lNW + lNE ) - ( lSW + lSE ) ), ( lNW + lSW ) - ( lNE + lSE ) );
    float red = max( ( lNW + lNE + lSW + lSE ) * 0.25 * 0.125, 0.0078 );
    float rcpDir = 1.0 / ( min( abs( dir.x ), abs( dir.y ) ) + red );
    dir = clamp( dir * rcpDir, -8.0, 8.0 ) * rcp;

    vec3 rgbA = 0.5 * ( fetch( vUv + dir * ( 1.0 / 3.0 - 0.5 ) )
                      + fetch( vUv + dir * ( 2.0 / 3.0 - 0.5 ) ) );
    vec3 rgbB = rgbA * 0.5 + 0.25 * ( fetch( vUv + dir * -0.5 ) + fetch( vUv + dir * 0.5 ) );
    float lB = luma( rgbB );
    gl_FragColor = vec4( ( lB < lMin || lB > lMax ) ? rgbA : rgbB, 1.0 );
  }
`;

/* ═══════════════════════════════════════════════════════════════════════════
   СВЕЧЕНИЕ И ЛУЧИ ОТ ОСИ

   Оба берут одну и ту же выборку ярких мест и стоят на ней вдвоём: свечение
   размывает её крестом, лучи растягивают от источника. Считать яркое дважды
   незачем, поэтому проход общий.

   Работают ДО тонмаппинга, в линейном HDR: свечение — физически рассеяние
   света в оптике, оно складывается с яркостью сцены, а не с готовой картинкой.
   ═══════════════════════════════════════════════════════════════════════════ */
const BRIGHT_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tScene;
  uniform float uThreshold, uExposure;
  void main() {
    vec3 c = texture2D( tScene, vUv ).rgb * uExposure;
    float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
    gl_FragColor = vec4( c * smoothstep( uThreshold, uThreshold * 2.0, l ), 1.0 );
  }
`;

/* Размытие — единственный проход цепочки на mediump: взвешенное среднее не
   выходит за самое яркое из входных значений, а они уже лежат в
   полуплавающем буфере, то есть в пределах половинной точности. Координаты
   выборки остаются highp: на mediump шаг в пиксель на 1080p теряется в
   округлении. Остальное (HDR-сцена, ACES, перепроецирование глубины)
   остаётся highp — там значения или матрицы на половинную точность не
   рассчитаны. На тайловых мобильных GPU mediump вдвое дешевле по АЛУ. */
const BLUR_FRAG = `
  precision mediump float;
  varying highp vec2 vUv;
  uniform sampler2D tSrc;
  uniform highp vec2 uDir;
  void main() {
    /* пятиточечный гаусс: веса 6/4/1 из биномиальных коэффициентов */
    vec3 c = texture2D( tSrc, vUv ).rgb * 0.375;
    c += ( texture2D( tSrc, vUv + uDir ).rgb + texture2D( tSrc, vUv - uDir ).rgb ) * 0.25;
    c += ( texture2D( tSrc, vUv + uDir * 2.0 ).rgb + texture2D( tSrc, vUv - uDir * 2.0 ).rgb ) * 0.0625;
    gl_FragColor = vec4( c, 1.0 );
  }
`;

const RAYS_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tSrc;
  uniform vec2 uSun;
  uniform float uDensity, uDecay;
  void main() {
    vec2 dir = ( uSun - vUv ) * uDensity / float( RAY_STEPS );
    vec2 uv = vUv;
    float w = 1.0;
    vec3 sum = vec3( 0.0 );
    for ( int i = 0; i < RAY_STEPS; i ++ ) {
      uv += dir;
      sum += texture2D( tSrc, uv ).rgb * w;
      w *= uDecay;
    }
    gl_FragColor = vec4( sum / float( RAY_STEPS ), 1.0 );
  }
`;

/* ═══════════════════════════════════════════════════════════════════════════
   TAA — накопление по кадрам с перепроецированием

   Обычное накопление здесь бесполезно: мир непрерывно вращается, и без
   поправки история размажется. Но вращение — жёсткий поворот вокруг оси Z,
   и его можно точно отменить: точка, которая сейчас в P, кадр назад была в
   Rz(−Δ)·P. По ней и берётся история.

   Отбраковка по соседям гасит остальное: всё, что подвинулось иначе
   (машины, лифт, качающиеся кроны), выпадает за диапазон окружающих
   пикселей и заменяется текущим кадром. Ветер при TAA приглушается — иначе
   лес тянется шлейфом.
   ═══════════════════════════════════════════════════════════════════════════ */
const TAA_FRAG = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D tCur, tHist, tDepth;
  uniform mat4 uInvVP, uPrevVP;
  uniform float uBlend, uClamp, uHasHist;
  uniform vec2 uRes;

  void main() {
    vec3 cur = texture2D( tCur, vUv ).rgb;
    float d = texture2D( tDepth, vUv ).x;

    /* окно соседей: по нему отбраковывается устаревшая история */
    vec3 lo = cur, hi = cur;
    for ( int y = -1; y <= 1; y ++ ) {
      for ( int x = -1; x <= 1; x ++ ) {
        vec3 c = texture2D( tCur, vUv + vec2( float( x ), float( y ) ) / uRes ).rgb;
        lo = min( lo, c ); hi = max( hi, c );
      }
    }
    vec3 mid = ( lo + hi ) * 0.5;
    lo = mid + ( lo - mid ) * uClamp;
    hi = mid + ( hi - mid ) * uClamp;

    /* где этот пиксель был кадр назад */
    vec4 w = uInvVP * vec4( vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0 );
    vec4 pc = uPrevVP * vec4( w.xyz / w.w, 1.0 );
    vec2 hUv = ( pc.xy / pc.w ) * 0.5 + 0.5;

    float valid = uHasHist
      * step( 0.0, hUv.x ) * step( hUv.x, 1.0 )
      * step( 0.0, hUv.y ) * step( hUv.y, 1.0 );
    vec3 hist = clamp( texture2D( tHist, hUv ).rgb, lo, hi );
    gl_FragColor = vec4( mix( cur, hist, uBlend * valid ), 1.0 );
  }
`;

/* ═══════════════════════════════════════════════════════════════════════════
   SMAA — три прохода по референсной реализации

   Кромки → веса → смешивание. Второй проход и есть весь смысл алгоритма: по
   двум таблицам он узнаёт, какую долю пикселя закрасить при данной паре длин
   соседних кромок. Без таблиц это выродилось бы в MLAA, который проигрывает
   даже FXAA.

   Работает по ЭКРАННЫМ значениям, как и FXAA: контраст яркости по линейному
   HDR считается неверно. Поэтому перед SMAA кадр тонмаппится в отдельный
   буфер, а после — просто выводится.
   ═══════════════════════════════════════════════════════════════════════════ */
let smaaOn = false, smaaRT = [], smaaPass = null;

let fxOn = false, fxRT = null, fxMat = null, fxQuad = null, fxScene = null, fxCam = null;
let taaMat = null, taaRT = [], taaIdx = 0, taaHas = 0;
const prevVP = new THREE.Matrix4(), curVP = new THREE.Matrix4();
const deltaRot = new THREE.Matrix4(), cleanVP = new THREE.Matrix4();
let prevRot = 0, taaFrame = 0;
let glowOn = false, raysOn = false;
let brRT = null, blRT = null, rayRT = null;
let brMat = null, blurMat = null, rayMat = null;
const sunUV = new THREE.Vector2(0.5, 0.5);
let sunVisible = false;

/** Заставить цепочку существовать независимо от настроек.

    Трассировка пути отдаёт свой результат в composite, а тот молча
    возвращает false, если цепочка не создана. При выключенном сглаживании и
    выключенных эффектах она и не создавалась — и в режиме пути не работали
    ни очистка, ни свечение, ни лучи. */
let forced = false;
export function forcePost(renderer, on) {
  forced = !!on;
  setPost(renderer, lastPost);
}

let lastPost = {};

/** Свечение, лучи и любое сглаживание, кроме «выкл», живут на одном буфере.
    Без режима и без эффектов буфер не создаётся вовсе — прямой рендер в канвас. */
export function setPost(renderer, { mode = null, glow = false, rays = false } = {}) {
  lastPost = { mode, glow, rays };
  glowOn = !!glow; raysOn = !!rays;
  aaMode = mode;
  samples = mode ? mode.samples : 0;
  /* FXAA может идти и сам по себе, и поверх SMAA — фильтр правит то,
     что осталось после сглаживания кромок */
  /* Части фильтра независимы и складываются: имя режима — просто их набор */
  const f = mode ? mode.filter : '';
  fxaaFilter = f.includes('fxaa');
  taaOn = f.includes('taa');
  smaaOn = f.includes('smaa');
  setFxaa(renderer, !!mode || glowOn || raysOn || forced, fxaaFilter);
}

let fxaaFilter = false, aaMode = null, samples = 0, taaOn = false;
let passCount = 0;
/** Сколько полноэкранных проходов ушло на последний кадр: по нему видно,
    не выполняется ли лишнего, когда эффект выключен. */
export const postPasses = () => passCount;

/** Сколько проходов очистки отработало. По нему видно, дошло ли дело до
    фильтра вообще: без цепочки он молча пропускается. */
export const denoisePasses = () => dnRan;

export function setFxaa(renderer, on, filter = true) {
  fxOn = !!on;
  fxaaFilter = filter;
  if (!fxOn) { disposeFxaa(); return; }
  if (fxMat) { resizePost(renderer); return; }
  fxCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  fxScene = new THREE.Scene();
  fxMat = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FXAA_FRAG,
    uniforms: {
      tScene: { value: null }, tGlow: { value: null }, tRays: { value: null },
      uRes: { value: new THREE.Vector2(1, 1) }, uSrcRes: { value: new THREE.Vector2(1, 1) },
      uExposure: { value: 1 }, uGlow: { value: 0 }, uRays: { value: 0 },
      uFxaa: { value: 1 }, uUp: { value: 0 }, uSharp: { value: 0 }
    }
  });
  const P = CONFIG.POST;
  brMat = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: BRIGHT_FRAG,
    uniforms: { tScene: { value: null }, uThreshold: { value: P.threshold }, uExposure: { value: 1 } }
  });
  blurMat = new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: BLUR_FRAG,
    uniforms: { tSrc: { value: null }, uDir: { value: new THREE.Vector2() } }
  });
  rayMat = new THREE.ShaderMaterial({
    defines: { RAY_STEPS: P.raySteps },
    vertexShader: VERT, fragmentShader: RAYS_FRAG,
    uniforms: {
      tSrc: { value: null }, uSun: { value: sunUV },
      uDensity: { value: P.rayDensity }, uDecay: { value: P.rayDecay }
    }
  });

  fxQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), fxMat);
  fxQuad.frustumCulled = false;
  fxScene.add(fxQuad);
  resizePost(renderer);
}

/** Экранное положение оси станции: лучи расходятся от неё, а не от точки */
const _sunF = new THREE.Vector3();
const _sunP = new THREE.Vector3(), _sunAxis = new THREE.Vector3();
const _sunU = new THREE.Vector3(), _sunV = new THREE.Vector3();
const _sunScreen = new THREE.Vector3();
let ambientShare = 0.22, hullAlbedo = null, traceWorldRot = 0;

/** Альбедо корпуса и текущий поворот мира: по ним трассировка находит,
    что отражается в воде, без всякого экранного пространства. */
export function setHullRef(tex2, rot) { hullAlbedo = tex2; traceWorldRot = rot; }

/** Доля рассеянного света: столько остаётся в тени от осевого источника */
export function setAmbientShare(v) { ambientShare = v; }
export function setSunScreen(camera, worldGroup) {
  /* Векторы переиспользуются: функция зовётся каждый кадр, и два новых
     объекта на кадр — это 120 штук в секунду в сборщик мусора. Именно такие
     мелочи и дают рывки при вращении камеры. */
  const f = _sunF;
  camera.getWorldDirection(f);
  const p = camera.position;
  /* ось — прямая x=y=0; ближайшая к лучу взгляда точка по z */
  const denom = 1 - f.z * f.z;
  const zAxis = denom < 1e-4 ? p.z + Math.sign(f.z || 1) * 100
    : p.z + f.z * (-(p.x * f.x + p.y * f.y)) / denom;
  const v = _sunScreen.set(0, 0, THREE.MathUtils.clamp(zAxis, -CONFIG.L / 2, CONFIG.L / 2));
  v.project(camera);
  sunVisible = v.z < 1 && Math.abs(v.x) < 2.5 && Math.abs(v.y) < 2.5;
  sunUV.set(v.x * 0.5 + 0.5, v.y * 0.5 + 0.5);
}

function disposeFxaa() {
  for (const t of [fxRT, brRT, blRT, rayRT, ...dnRT, ...taaRT, ...smaaRT]) t?.dispose();
  for (const mm of [dnMat, smartMat, emaMat]) mm?.dispose();
  dnMat = smartMat = emaMat = null; dnRT = [];
  postKey = '';
  guideRT?.dispose(); guideRT = null;
  guideMat?.dispose(); guideMat = null;
  smaaPass?.dispose?.();
  smaaPass = null; smaaRT = [];
  fxRT?.depthTexture?.dispose();
  taaMat?.dispose(); taaMat = null; taaRT = []; taaHas = 0;
  for (const m of [fxMat, brMat, blurMat, rayMat]) m?.dispose();
  fxQuad?.geometry.dispose();
  fxRT = brRT = blRT = rayRT = null;
  fxMat = brMat = blurMat = rayMat = fxQuad = fxScene = fxCam = null;
}

/* ═══════════════════════════════════════════════════════════════════════════
   ДОЛЯ РАЗРЕШЕНИЯ СЦЕНЫ

   Пока цепочка включена, канвас держит родную плотность экрана, а сцена (и
   TAA) считается в буферах размером доля × канвас. Растягивает их финальный
   проход — easu() и sharpen() внутри FXAA_FRAG. Так адаптация по времени
   кадра действительно снимает нагрузку: прежде она меняла только плотность
   канваса, а буферы цепочки оставались стартового размера — GPU считал
   столько же пикселей, сколько и до просадки.

   Без цепочки (прямой рендер) доля здесь всегда 1: там дешевле уменьшить сам
   канвас и отдать растяжение композитору браузера (perf.ts).
   ═══════════════════════════════════════════════════════════════════════════ */
let sceneFrac = 1;
/* Ниже растяжение не включаем: разница в доли процента — это округление
   размеров, а не потерянное разрешение. */
const UP_EPS = 0.999;
/* Доля, при которой резкость при растяжении достигает CONFIG.POST.sharpen */
const SHARPEN_FULL_AT = 0.65;
/** Сила резкости для доли разрешения: чем сильнее растянуто, тем больше
    высоких частот потеряно и тем сильнее их подчёркиваем. */
export const sharpenFor = frac => frac < UP_EPS ? CONFIG.POST.sharpen * (1 - frac) / SHARPEN_FULL_AT : 0;

/** Доля разрешения сцены для обычного кадра (perf.ts). Буферы меняются при
    следующем resizePost(). */
export function setSceneScale(frac) { sceneFrac = frac > 0 && frac < UP_EPS ? frac : 1; }

/** Цепочка включена: кадр идёт через буферы, а не прямо в канвас */
export const postChainOn = () => fxOn && !!fxMat;

/** Размер буфера сцены [ш, в] или null, если цепочки нет (для счётчика) */
export const postSceneSize = () => fxRT ? [fxRT.width, fxRT.height] : null;

/* Полуплавающий буфер цвета нужен HDR-цепочке, но рисовать в него можно
   только с EXT_color_buffer_float (или _half_float). Часть ТВ-WebView его не
   даёт — тогда буфер полный чёрный, а не кадр. Там берём 8-битный: HDR выше
   единицы обрежется и тёмное станет ступенчатее, зато картинка есть. */
let hdrType = null;
function hdrTypeFor(renderer) {
  if (hdrType === null) {
    const ext = renderer.extensions;
    hdrType = ext && (ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float'))
      ? THREE.HalfFloatType : THREE.UnsignedByteType;
  }
  return hdrType;
}

/* Ключ текущей раскладки буферов: resizePost зовут на каждое изменение
   настроек и плотности, а пересоздавать буферы нужно, только когда что-то
   из этого действительно поменялось (пересоздание сбрасывает историю TAA). */
let postKey = '';

export function resizePost(renderer) {
  if (!fxOn || !fxMat) return;
  const s = new THREE.Vector2();
  renderer.getDrawingBufferSize(s);
  /* буфер сцены — доля канваса; канвас — выход финального прохода */
  const sw = Math.max(1, Math.round(s.x * sceneFrac));
  const sh = Math.max(1, Math.round(s.y * sceneFrac));
  const key = [s.x, s.y, sw, sh, glowOn, raysOn, taaOn, smaaOn, samples].join();
  if (key === postKey && fxRT) return;
  postKey = key;
  const type = hdrTypeFor(renderer);
  const hw = Math.max(1, Math.round(sw / CONFIG.POST.div));
  const hh = Math.max(1, Math.round(sh / CONFIG.POST.div));
  const half = () => new THREE.WebGLRenderTarget(hw, hh, {
    type, depthBuffer: false,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
  });
  for (const t of [brRT, blRT, rayRT]) t?.dispose();
  brRT = blRT = rayRT = null;
  /* Буферы свечения и лучей заводятся, только когда они включены: раньше
     три половинных цели висели в памяти всегда, даже при выключенных
     эффектах. Считаются они в половинном разрешении — размытое мелких
     деталей не несёт, а стоит вчетверо дешевле. */
  if (glowOn || raysOn) {
    brRT = half(); blRT = half();
    if (raysOn) rayRT = half();
  }
  fxMat.uniforms.tGlow.value = brRT ? brRT.texture : null;
  fxMat.uniforms.tRays.value = rayRT ? rayRT.texture : null;
  /* глубина буфера не освобождается вместе с ним: при частой смене
     плотности (адаптация) она утекала бы на каждом шаге */
  fxRT?.depthTexture?.dispose();
  fxRT?.dispose();
  /* MSAA берётся отсюда: у канваса он задаётся при создании рендерера и на
     лету не выключается, а «выкл» обязан выключать всё. TAA перепроецирует
     историю и требует глубину; с многосэмпловым буфером глубина доступна не
     везде, но TAA и MSAA в одном режиме и не встречаются. */
  const depth = taaOn ? new THREE.DepthTexture(sw, sh) : null;
  if (depth) { depth.format = THREE.DepthFormat; depth.type = THREE.UnsignedIntType; }
  fxRT = new THREE.WebGLRenderTarget(sw, sh, {
    type, depthBuffer: true,
    samples: taaOn ? 0 : samples,
    depthTexture: depth || undefined,
    minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
  });
  /* uRes — выход финального прохода (канвас или вход SMAA того же размера) */
  fxMat.uniforms.uRes.value.set(s.x, s.y);

  /* SMAA готовым проходом. Ему нужен буфер входа: он читает из readBuffer и
     пишет либо в writeBuffer, либо в канвас. Первый буфер — тонмаппенный
     кадр: по линейному HDR контраст яркости считается неверно. */
  for (const t of smaaRT) t?.dispose();
  smaaRT = [];
  if (smaaOn) {
    smaaRT = [new THREE.WebGLRenderTarget(s.x, s.y, {
      depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
    })];
    smaaPass?.dispose?.();
    /* С r175 конструктор аргументов не принимает: размер задаёт только
       setSize. Вызов без ?. — промах здесь должен быть громким. */
    smaaPass = new SMAAPass();
    smaaPass.setSize(s.x, s.y);
  } else if (smaaPass) {
    smaaPass.dispose?.();
    smaaPass = null;
  }

  for (const t of taaRT) t?.dispose();
  taaRT = [];
  if (taaOn) {
    /* история — в размере сцены: TAA идёт до растяжения, как в FSR */
    taaRT = [0, 1].map(() => new THREE.WebGLRenderTarget(sw, sh, {
      type, depthBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter
    }));
    taaMat = taaMat || new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: TAA_FRAG,
      uniforms: {
        tCur: { value: null }, tHist: { value: null }, tDepth: { value: null },
        uInvVP: { value: new THREE.Matrix4() }, uPrevVP: { value: new THREE.Matrix4() },
        uBlend: { value: CONFIG.TAA.blend }, uClamp: { value: CONFIG.TAA.clamp },
        uHasHist: { value: 0 }, uRes: { value: new THREE.Vector2() }
      }
    });
    taaMat.uniforms.tDepth.value = fxRT.depthTexture;
    taaMat.uniforms.uRes.value.set(sw, sh);
  }
  /* новые буферы — история прежнего размера с ними не совпадает */
  taaHas = 0;
}

let dnMat = null, smartMat = null, emaMat = null;
let upFrom = 0;
let sharpOn = 0;
let dnRan = 0;   // сколько проходов очистки отработало в последнем кадре
let dnRT = [], dnOn = false, dnMode = 'cross', emaHas = false, emaIdx = 0;
let brightScale = 1;

/** Поднять порог яркой выборки. В трассировке пути эмиссия усилена в девять
    раз, чтобы редкие попадания лучей давали вклад, — и порог, подобранный под
    обычный кадр, начинает пропускать половину картинки: свечение раздувается
    в сплошную засветку. */
export function setBrightScale(k) { brightScale = k > 0 ? k : 1; }

/** Включить очистку кадра перед выводом */
export function setDenoise(on) { dnOn = !!on; emaHas = false; emaIdx = 0; }

/** Способ очистки: у каждого своя цена и своя слабость */
export function setDenoiseMode(mode) { dnMode = mode || 'cross'; emaHas = false; emaIdx = 0; }

/** Сила резкости при растяжении. Ноль — растягивать как есть.

    composite() сам видит, во сколько раз растягивает: он сравнивает размер
    входной текстуры с выходом и берёт силу из sharpenFor(). Эти два
    значения — запасной ответ для входа неизвестного размера (у текстуры нет
    image); их по-прежнему задаёт доля трассировки пути (settings.ts). */
export function setSharpen(k) { sharpOn = k > 0 ? k : 0; }

/** Исходное разрешение, с которого растягиваем. Ноль — не растягиваем.
    Запасное значение: см. setSharpen. */
export function setUpscaleFrom(scale) { upFrom = scale > 0 && scale < UP_EPS ? scale : 0; }

let guideRT = null, guideMat = null;

/** Снять направляющий кадр: обычная растровая отрисовка той же сцены с той же
    камеры. Шума в ней нет, а кромки предметов стоят ровно там же — по ним
    фильтр и отличает деталь от зерна.

    Снимается один раз при включении очистки: сцена в фото-режиме неподвижна,
    пересчитывать каждый кадр незачем. */
export function renderGuide(renderer, scene, camera) {
  const s = renderer.getDrawingBufferSize(new THREE.Vector2());
  if (!guideRT || guideRT.width !== s.x || guideRT.height !== s.y) {
    guideRT?.dispose();
    guideRT = new THREE.WebGLRenderTarget(s.x, s.y, {
      type: hdrTypeFor(renderer), depthBuffer: true,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter
    });
  }
  /* Нормаль в RGB, глубина в альфе. Цветной кадр направляющим хуже: два
     разных предмета одного цвета фильтр принимает за один и сглаживает
     границу между ними. Нормаль и глубина различают их всегда. */
  guideMat = guideMat || new THREE.ShaderMaterial({
    vertexShader: `
      varying vec3 vN;
      varying float vD;
      void main() {
        vN = normalize( normalMatrix * normal );
        vec4 mv = modelViewMatrix * vec4( position, 1.0 );
        vD = -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      precision highp float;
      varying vec3 vN;
      varying float vD;
      void main() { gl_FragColor = vec4( normalize( vN ), vD ); }`,
    side: THREE.DoubleSide
  });

  const prevMat = scene.overrideMaterial;
  const prev = renderer.getRenderTarget();
  scene.overrideMaterial = guideMat;
  renderer.setRenderTarget(guideRT);
  renderer.clear();
  renderer.render(scene, camera);
  renderer.setRenderTarget(prev);
  scene.overrideMaterial = prevMat;
  return guideRT.texture;
}

/** Направляющий кадр: обычная отрисовка той же сцены без шума. По нему
    фильтр узнаёт, где кромки предметов, и перестаёт их размазывать. */
export function setDenoiseGuide(tex2) {
  if (!dnMat) return;
  dnMat.uniforms.tGuide.value = tex2 || null;
  dnMat.uniforms.uHasGuide.value = tex2 ? 1 : 0;
}
export const denoiseOn = () => dnOn;

/** Обычный кадр: напрямую или через FXAA */
export function renderFrame(renderer, scene, camera, worldRotZ = 0) {
  if (!fxOn || !fxRT) {
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
    return;
  }
  /* TAA берёт сглаживание ИЗ ДРОЖАНИЯ: без субпиксельного смещения он
     усредняет одинаковые кадры, лесенка стоит в тех же пикселях, и
     усреднять нечего. Смещение по Гальтону — не украшение, а весь смысл.

     Матрицу для перепроецирования снимаем ДО дрожания: искать историю по
     дрожащей матрице значит каждый кадр промахиваться на долю пикселя.
     Отбраковка по соседям такую историю отвергает, остаются сырые
     смещённые кадры — и картинка мелко трясётся. */
  if (taaOn && taaRT.length) {
    cleanVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    /* Дрожание — в пикселях БУФЕРА СЦЕНЫ: при доле разрешения он меньше
       канваса, и смещение по размеру канваса было бы меньше пикселя сцены —
       подпиксельные выборки собирались бы не со всего пикселя. */
    const w = fxRT.width, h = fxRT.height;
    taaFrame = (taaFrame + 1) % 8;
    camera.setViewOffset(w, h,
      halton(taaFrame + 1, 2) - 0.5, halton(taaFrame + 1, 3) - 0.5, w, h);
    camera.updateProjectionMatrix();
  }

  renderer.setRenderTarget(fxRT);
  renderer.render(scene, camera);

  let src = fxRT.texture;
  if (taaOn && taaRT.length) {
    src = runTaa(renderer, camera, worldRotZ);
    camera.clearViewOffset();
  }
  composite(renderer, src, renderer.toneMappingExposure);
}

/** Накопление с перепроецированием. worldRot — текущий поворот мира вокруг Z:
    им отменяется вращение станции, иначе история уезжает вместе с ней. */
function runTaa(renderer, camera, worldRot) {
  const cur = taaRT[taaIdx], hist = taaRT[1 - taaIdx];
  curVP.copy(cleanVP);                    // без дрожания

  taaMat.uniforms.tCur.value = fxRT.texture;
  taaMat.uniforms.tHist.value = hist.texture;
  taaMat.uniforms.uInvVP.value.copy(curVP).invert();
  /* прошлый кадр = прошлая камера × поворот мира назад на Δ */
  deltaRot.makeRotationZ(prevRot - worldRot);
  taaMat.uniforms.uPrevVP.value.multiplyMatrices(prevVP, deltaRot);
  taaMat.uniforms.uHasHist.value = taaHas;

  fxQuad.material = taaMat;
  renderer.setRenderTarget(cur);
  renderer.render(fxScene, fxCam);

  prevVP.copy(curVP);
  prevRot = worldRot;
  taaHas = 1;
  taaIdx = 1 - taaIdx;
  return cur.texture;
}

/** Свечение, лучи, тонмаппинг и FXAA поверх готового HDR-кадра.
    Общий для обычного вывода и для накопленного кадра трассировки: раньше
    трассировка шла мимо постобработки, и включение лучей ГАСИЛО свечение
    и лучи от оси — картинка «переставала меняться». */
export function composite(renderer, srcTexture, exposure) {
  if (!fxMat) { return false; }
  const P = CONFIG.POST;
  passCount = 0;
  const pass = (mat, target) => {
    passCount++;
    fxQuad.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(fxScene, fxCam);
  };
  /* Очистка идёт первой, до тонмаппинга: шум живёт в линейных значениях,
     и давить его после сжатия яркости поздно. */
  let src = srcTexture;
  dnRan = 0;
  if (dnOn && dnMode === 'smart' && smartMat && dnRT.length) {
    smartMat.uniforms.tSrc.value = srcTexture;
    smartMat.uniforms.uRes.value.set(dnRT[0].width, dnRT[0].height);
    pass(smartMat, dnRT[0]);
    dnRan = 1;
    src = dnRT[0].texture;
  } else if (dnOn && dnMode === 'temporal' && emaMat && dnRT.length) {
    /* Скользящее среднее с ПЕРЕСТАНОВКОЙ буферов. Прежняя версия писала
       результат обратно в тот же буфер, из которого читала историю: сэмплер
       оставался привязан к цели прохода, и картинка уходила сперва в белое,
       потом в чёрное. Меняем буферы местами — копирования не нужно вовсе. */
    const dst = dnRT[emaIdx], hist = dnRT[1 - emaIdx];
    emaMat.uniforms.tSrc.value = srcTexture;
    emaMat.uniforms.tPrev.value = emaHas ? hist.texture : null;
    emaMat.uniforms.uHasPrev.value = emaHas ? 1 : 0;
    pass(emaMat, dst);
    dnRan = 1;
    src = dst.texture;
    emaIdx = 1 - emaIdx;
    emaHas = true;
  } else if (dnOn && dnMat && dnRT.length) {
    /* Несколько проходов с растущим шагом — «à-trous». Один проход с малым
       окном оставляет крупнозернистый узор: соседние пиксели он усредняет, а
       пятна размером в несколько пикселей не видит вовсе. Расширять окно в
       один проход дорого: цена растёт квадратом. Вместо этого шаг удваивается
       от прохода к проходу — окно охватывает всё более далёких соседей при
       той же цене каждого прохода. */
    let step = 1;
    /* кросс-билатеральный — тот же фильтр в один проход */
    const passes = dnMode === 'cross' ? 1 : CONFIG.POST.denoisePasses;
    for (let k = 0; k < passes; k++) {
      const from = k === 0 ? srcTexture : dnRT[(k - 1) % 2].texture;
      const to = dnRT[k % 2];
      dnMat.uniforms.tSrc.value = from;
      /* направляющий кадр читается на каждом проходе */

      dnMat.uniforms.uRes.value.set(to.width, to.height);
      dnMat.uniforms.uRadius.value = CONFIG.POST.denoiseRadius * step;
      /* с ростом шага допуск по цвету сужается: иначе далёкие проходы
         начинают смешивать разные предметы и картинка мылится */
      dnMat.uniforms.uSigma.value = CONFIG.POST.denoiseSigma / (1 + k * 0.9);
      pass(dnMat, to);
      dnRan++;
      src = to.texture;
      step *= 2;
    }
  }
  fxMat.uniforms.tScene.value = src;

  /* Растяжение и резкость — в финальном проходе (easu/sharpen в FXAA_FRAG),
     после очистки: подчёркивать надо уже очищенную картинку, иначе
     поднимется и зерно. Во сколько раз растягивать, видно по самой
     текстуре: обычный кадр в доле разрешения, путь в своей доле, накопление
     экранной трассировки в полном размере — один и тот же композит. */
  const out = fxMat.uniforms.uRes.value;
  const img = src && src.image;
  let ratio = 1, amount = 0;
  if (img && img.width > 0 && img.height > 0) {
    ratio = Math.min(img.width / out.x, img.height / out.y);
    fxMat.uniforms.uSrcRes.value.set(img.width, img.height);
    amount = sharpenFor(ratio);
  } else if (upFrom > 0) {
    /* размер входа неизвестен — верим доле, которую сообщили */
    ratio = upFrom;
    fxMat.uniforms.uSrcRes.value.set(Math.max(1, Math.round(out.x * upFrom)), Math.max(1, Math.round(out.y * upFrom)));
    amount = sharpOn;
  }
  fxMat.uniforms.uUp.value = ratio < UP_EPS ? 1 : 0;
  fxMat.uniforms.uSharp.value = amount;

  if ((glowOn || raysOn) && blRT) {
    /* яркая выборка — общая для свечения и лучей */
    brMat.uniforms.tScene.value = src;
    brMat.uniforms.uThreshold.value = P.threshold * brightScale;
    brMat.uniforms.uExposure.value = exposure;
    pass(brMat, blRT);

    if (raysOn && rayRT) {
      rayMat.uniforms.tSrc.value = blRT.texture;
      pass(rayMat, rayRT);
    }
    if (glowOn) {
      /* разделимое размытие: два прохода вместо квадрата выборок */
      const w = blRT.width, h = blRT.height;
      blurMat.uniforms.tSrc.value = blRT.texture;
      blurMat.uniforms.uDir.value.set(P.radius / w, 0);
      pass(blurMat, brRT);
      blurMat.uniforms.tSrc.value = brRT.texture;
      blurMat.uniforms.uDir.value.set(0, P.radius / h);
      pass(blurMat, blRT);
    }
  }

  fxMat.uniforms.tGlow.value = glowOn && blRT ? blRT.texture : null;
  /* Сила делится на то же число, что подняло порог: источники в трассировке
     и так ярче, иначе ореол превращается в сплошную засветку. */
  fxMat.uniforms.uGlow.value = glowOn && blRT ? P.glow / brightScale : 0;
  fxMat.uniforms.uRays.value = raysOn && rayRT && sunVisible ? P.rays / brightScale : 0;
  fxMat.uniforms.uExposure.value = exposure;
  fxMat.uniforms.uFxaa.value = fxaaFilter ? 1 : 0;

  if (smaaOn && smaaPass && smaaRT.length) {
    /* тонмаппим в буфер, сглаживаем экранные значения, выводим в канвас */
    pass(fxMat, smaaRT[0]);
    smaaPass.renderToScreen = true;
    smaaPass.render(renderer, null, smaaRT[0]);
    return true;
  }

  pass(fxMat, null);
  return true;
}

function showAccum(rt) {
  if (composite(R, rt.texture, R.toneMappingExposure)) return;
  /* без цепочки постобработки — свой минимальный вывод */
  showMat.uniforms.tAccum.value = rt.texture;
  showMat.uniforms.uExposure.value = R.toneMappingExposure;
  quad.material = showMat;
  R.setRenderTarget(null);
  R.render(qScene, qCam);
}

export function stopTrace(windUniform) {
  if (!trace.active) return;
  trace.active = false;
  if (windUniform) windUniform.value = savedWind;
  C?.clearViewOffset();
  R?.setRenderTarget(null);
  restoreTransparent();
  if (S) S.overrideMaterial = null;
  dispose();
  R = S = C = null;
}
