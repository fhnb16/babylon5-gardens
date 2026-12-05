/* Lazy entry to the node-material path (materials/node.ts + tsl/* + three/webgpu
   nodes). adapt/sceneGraph.ts never imports it statically, so the classic app's
   entry chunk stays free of it; a caller that runs a WebGPURenderer loads it
   first and passes it on:

     const nodeMaterials = await loadNodeMaterials();
     createThreeWorld(desc, renderer, { nodeMaterials, ... });

   createThreeWorld throws when the 'node' flavour is requested without it. */

export type NodeMaterialsModule = typeof import('./node.ts');

let pending: Promise<NodeMaterialsModule> | null = null;

/** Load (once) the node-material module; a dynamic import, i.e. its own chunk. */
export function loadNodeMaterials(): Promise<NodeMaterialsModule> {
  /* a failed load (offline, stale chunk) is not cached: the next call retries */
  pending ??= import('./node.ts').catch((e: unknown) => { pending = null; throw e; });
  return pending;
}
