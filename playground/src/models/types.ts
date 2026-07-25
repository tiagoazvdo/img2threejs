import type * as THREE from 'three';

export type PlaygroundModelFactory = () => THREE.Group;

export interface PlaygroundModelDefinition {
  id: string;
  name: string;
  description: string;
  sourceLabel: string;
  referenceUrl?: string;
  referenceLabel?: string;
  previewUrl?: string;
  factory: PlaygroundModelFactory;
}
