/* RasterLightDesc → HemisphereLight + point lights on the axis (legacy
   app/lights.ts buildLights): intensity = pointIntensity × perLightScale so
   the total output does not depend on the light count. Both live in the
   fixed 'scene' group (the hemisphere's "up" is world +Y, as in legacy). */

import * as THREE from 'three';
import { CORE_CONFIG } from '../../../core/config/index.ts';
import { hexToLinear } from '../../../core/lighting/phases.ts';
import type { RasterLightDesc } from '../../../core/scene/types.ts';

export interface ThreeLights {
  hemi: THREE.HemisphereLight;
  points: THREE.PointLight[];
  perLightScale: number;
  /** how many full-row lights the kept ones stand for (= points.length when
      nothing is dropped; total when `keep` folded the rest in; 0 with none) —
      the light balance (ambient share) must not change with `keep` */
  equivalent: number;
  objects: THREE.Object3D[];
}

const lin = (hex: number): THREE.Color => {
  const c = hexToLinear(hex);
  return new THREE.Color().setRGB(c[0], c[1], c[2]);
};

/**
 * `keep` (render option `lights`): only the `keep` middle axis lights are
 * created, and the brightness of the dropped ones is folded into
 * perLightScale (× total / keep), so the summed output stays the same while
 * every lit program loops over fewer point lights. Absent or ≥ the count =
 * all lights, unchanged. Names keep their index in the full row.
 */
export function createLights(d: RasterLightDesc, keep?: number): ThreeLights {
  const D = CORE_CONFIG.DAY;
  const hemi = new THREE.HemisphereLight(lin(D.hemiSky), lin(D.hemiGround), D.hemiInt);
  hemi.name = 'hemi';
  const total = d.pointZ.length;
  const n = keep === undefined ? total : Math.max(0, Math.min(total, Math.floor(keep)));
  const first = (total - n) >> 1;
  const k = n < total && n > 0 ? d.perLightScale * total / n : d.perLightScale;
  const points = d.pointZ.slice(first, first + n).map((z, j) => {
    const i = first + j;
    const l = new THREE.PointLight(lin(D.pointCol), D.pointInt * k, d.distance, d.decay);
    l.position.set(0, 0, z);
    l.name = 'axisLight.' + i;
    return l;
  });
  return { hemi, points, perLightScale: k, equivalent: n > 0 ? total : 0, objects: [hemi, ...points] };
}
