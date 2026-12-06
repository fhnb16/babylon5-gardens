/* ═══════════════════════════════════════════════════════════════════════════
   Render-side options for createThreeWorld (wave 6, TV profiles).

   They change HOW the world is drawn, never WHAT is generated: the SceneDesc,
   the rnd() order and the golden snapshots stay identical. Every field is
   optional; an absent field means "exactly as before" (the PC presets pass
   nothing and must stay byte-identical in shaders and draw lists).

   The app fills this from CONFIG.TV_PROFILE (app/state.ts worldRenderOptions()).
   ═══════════════════════════════════════════════════════════════════════════ */
export interface WorldRenderOptions {
  /** keep only this many axis point lights (the middle ones); the brightness
      of the removed ones is folded into perLightScale. Absent = all. */
  lights?: number;
  /** water ripple in the hull shader (default true) */
  ripple?: boolean;
  /** analytic water mirror compiled into the hull shader (default true);
      false drops the branch entirely — `world.mirror` then has no effect */
  mirror?: boolean;
  /** analytic truss/spar shadows in the hull shader (default true) */
  spars?: boolean;
  /** far crown LOD level drawn opaque, without alpha test (default false) */
  crownsOpaque?: boolean;
  /** grass tufts and blob decals only within the near LOD ring (default false) */
  grassNear?: boolean;
  /** transparent double-sided materials in ONE pass (forceSinglePass). By
      default WebGLRenderer draws them twice (back, then front) and flips
      `side` + `needsUpdate` around each draw — a program re-derivation twice a
      frame per material (sun tube, lift glass, glow): measurable CPU on TV
      boxes. Back faces then sort with the front ones (default false). */
  singlePass?: boolean;
  /** one draw per instanced population instead of one per angular sector
      (instancing.ts mergeChunks). Sectors barely cull from inside the
      cylinder; on a TV box every draw costs ~0.4 ms of WebGLRenderer JS
      (default false). */
  mergeSectors?: boolean;
}
