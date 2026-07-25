import { createConstructionWorkerRefined } from './generated/createConstructionWorkerRefined';
import { createMaterialRig } from './createMaterialRig';
import type { PlaygroundModelDefinition } from './types';

export const modelRegistry: PlaygroundModelDefinition[] = [
  {
    id: 'construction-worker-avatar',
    name: 'Construction worker',
    description: 'Rigged · low-poly · animated',
    sourceLabel: 'createConstructionWorkerRefined.ts',
    referenceUrl: '/references/construction-worker-turnaround.png',
    referenceLabel: 'construction-worker-turnaround.png',
    previewUrl: '/references/construction-worker-front.png',
    factory: createConstructionWorkerRefined,
  },
  {
    id: 'material-rig',
    name: 'Material rig',
    description: 'Procedural · local factory',
    sourceLabel: 'createMaterialRig.ts',
    factory: createMaterialRig,
  },
];
