export type CameraView =
  | 'three-quarter'
  | 'front'
  | 'side'
  | 'back'
  | 'top';
export type LightingMode = 'studio' | 'neutral' | 'grazing';
export type ModelAnimation = 'idle' | 'walk' | 'wave';

export interface SceneSettings {
  fov: number;
  exposure: number;
  keyIntensity: number;
  fillIntensity: number;
  rimIntensity: number;
  lightingMode: LightingMode;
  showGrid: boolean;
  showAxes: boolean;
  wireframe: boolean;
  autoRotate: boolean;
  animation: ModelAnimation;
}

export interface RuntimeDiagnostics {
  fps: number;
  frameTime: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
}
