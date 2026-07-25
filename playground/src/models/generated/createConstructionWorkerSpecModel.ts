import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

export type ProceduralModelOptions = {
  wireframe?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
  textureSize?: number;
  textureAnisotropy?: number;
  qualityPriority?: 'reference-fidelity' | 'balanced';
};

export type ProceduralModelRuntime = {
  nodes: Record<string, THREE.Object3D>;
  meshes: Record<string, THREE.Mesh>;
  sockets: Record<string, THREE.Object3D>;
  colliders: Record<string, unknown>;
  destructionGroups: Record<string, THREE.Object3D[]>;
};

type SculptMaterialSpec = Record<string, any>;

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function readLayerNumber(value: unknown, keys: string[], fallback: number): number {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      if (typeof record[key] === 'number') return record[key] as number;
    }
  }
  return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = /^#[0-9a-f]{3}$/i.test(hex)
    ? '#' + hex.slice(1).split('').map((part) => part + part).join('')
    : hex;
  const value = /^#[0-9a-f]{6}$/i.test(normalized) ? Number.parseInt(normalized.slice(1), 16) : 0x8a7a5f;
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function materialPalette(spec: SculptMaterialSpec): string[] {
  const palette = spec.colorVariation?.palette;
  if (Array.isArray(palette) && palette.length > 0) return palette.filter((value) => typeof value === 'string');
  const secondary = spec.albedo?.secondary;
  const colors = [spec.baseColor ?? spec.color ?? spec.albedo?.dominant, ...(Array.isArray(secondary) ? secondary : [])];
  return colors.filter((value): value is string => typeof value === 'string' && value.startsWith('#'));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothCurve(value: number): number {
  return value * value * (3 - 2 * value);
}

function periodicHash(x: number, y: number, seed: number, periodX: number, periodY: number): number {
  const wrappedX = ((x % periodX) + periodX) % periodX;
  const wrappedY = ((y % periodY) + periodY) % periodY;
  let value = Math.imul(wrappedX + seed * 17, 374761393) ^ Math.imul(wrappedY + seed * 31, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

function periodicValueNoise(u: number, v: number, seed: number, periodX: number, periodY: number): number {
  const x = u * periodX;
  const y = v * periodY;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = smoothCurve(x - x0);
  const ty = smoothCurve(y - y0);
  const a = periodicHash(x0, y0, seed, periodX, periodY);
  const b = periodicHash(x0 + 1, y0, seed, periodX, periodY);
  const c = periodicHash(x0, y0 + 1, seed, periodX, periodY);
  const d = periodicHash(x0 + 1, y0 + 1, seed, periodX, periodY);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), ty);
}

type SurfaceBand = {
  frequency: number;
  amplitude: number;
  stretchX: number;
  stretchY: number;
  ridge: boolean;
};

function surfaceBands(spec: SculptMaterialSpec): SurfaceBand[] {
  const source = Array.isArray(spec.surfaceFrequencyBands) ? spec.surfaceFrequencyBands : [];
  const parsed = source.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return [];
    const band = item as Record<string, unknown>;
    const frequency = typeof band.frequency === 'number' ? band.frequency : 0;
    const amplitude = typeof band.amplitude === 'number' ? band.amplitude : 0;
    if (frequency <= 0 || amplitude <= 0) return [];
    const stretch = Array.isArray(band.stretch) ? band.stretch : [1, 1];
    const description = `${String(band.pattern ?? '')} ${String(band.role ?? '')}`.toLowerCase();
    return [{
      frequency,
      amplitude,
      stretchX: typeof stretch[0] === 'number' ? Math.max(0.1, stretch[0]) : 1,
      stretchY: typeof stretch[1] === 'number' ? Math.max(0.1, stretch[1]) : 1,
      ridge: /(ridge|groove|grain|fiber|striated|crack)/.test(description),
    }];
  });
  return parsed.length > 0 ? parsed : [
    { frequency: 2, amplitude: 0.42, stretchX: 1, stretchY: 1, ridge: false },
    { frequency: 12, amplitude: 0.22, stretchX: 1, stretchY: 1, ridge: false },
    { frequency: 56, amplitude: 0.08, stretchX: 1, stretchY: 1, ridge: false },
  ];
}

function sampleSurface(u: number, v: number, bands: SurfaceBand[], seed: number): number {
  let value = 0;
  let weight = 0;
  for (let index = 0; index < bands.length; index += 1) {
    const band = bands[index];
    const periodX = Math.max(1, Math.round(band.frequency * band.stretchX));
    const periodY = Math.max(1, Math.round(band.frequency * band.stretchY));
    let sample = periodicValueNoise(u, v, seed + index * 1013, periodX, periodY);
    if (band.ridge) sample = 1 - Math.abs(sample * 2 - 1);
    value += sample * band.amplitude;
    weight += band.amplitude;
  }
  return weight > 0 ? clamp01(value / weight) : 0.5;
}

function mixPalette(colors: [number, number, number][], value: number): [number, number, number] {
  if (colors.length === 1) return colors[0];
  const scaled = clamp01(value) * (colors.length - 1);
  const index = Math.min(colors.length - 2, Math.floor(scaled));
  const mix = scaled - index;
  const a = colors[index];
  const b = colors[index + 1];
  return [
    Math.round(THREE.MathUtils.lerp(a[0], b[0], mix)),
    Math.round(THREE.MathUtils.lerp(a[1], b[1], mix)),
    Math.round(THREE.MathUtils.lerp(a[2], b[2], mix)),
  ];
}

type ColorGradientStop = { offset: number; color: string };
type ColorGradientSpec = {
  type: 'linear' | 'radial';
  axis: [number, number];
  stops: ColorGradientStop[];
};

function parseRgba(value: string): [number, number, number] {
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(value);
  if (!match) return [138, 122, 95];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// Analytical per-pixel gradient sample. The extraction schema's colorGradient carries
// exact rgba(...) stop colors (see extract_part_color_recipe.py), so this samples the
// same trend directly in JS math rather than round-tripping through a Canvas 2D
// createLinearGradient/createRadialGradient object — same visual result, and it composes
// directly with the existing noise/height-correlated colorVariation blend below.
function sampleColorGradient(gradient: ColorGradientSpec, u: number, v: number): [number, number, number] {
  const stops = gradient.stops.length >= 2 ? gradient.stops : [{ offset: 0, color: 'rgba(138,122,95,1)' }, { offset: 1, color: 'rgba(138,122,95,1)' }];
  let t: number;
  if (gradient.type === 'radial') {
    const [cx, cy] = gradient.axis;
    const dx = u - cx;
    const dy = v - cy;
    const maxRadius = Math.max(0.001, Math.hypot(Math.max(cx, 1 - cx), Math.max(cy, 1 - cy)));
    t = clamp01(Math.hypot(dx, dy) / maxRadius);
  } else {
    const [ax, ay] = gradient.axis;
    const projection = (u - 0.5) * ax + (v - 0.5) * ay;
    const maxProjection = 0.5 * (Math.abs(ax) + Math.abs(ay)) || 0.5;
    t = clamp01(projection / maxProjection + 0.5);
  }
  const scaled = t * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.max(0, Math.floor(scaled)));
  const mix = scaled - index;
  const a = parseRgba(stops[index].color);
  const b = parseRgba(stops[index + 1].color);
  return [
    THREE.MathUtils.lerp(a[0], b[0], mix),
    THREE.MathUtils.lerp(a[1], b[1], mix),
    THREE.MathUtils.lerp(a[2], b[2], mix),
  ];
}

function writePixel(data: Uint8ClampedArray, offset: number, red: number, green: number, blue: number): void {
  data[offset] = Math.max(0, Math.min(255, Math.round(red)));
  data[offset + 1] = Math.max(0, Math.min(255, Math.round(green)));
  data[offset + 2] = Math.max(0, Math.min(255, Math.round(blue)));
  data[offset + 3] = 255;
}

function makeCanvas(size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

function createMapTexture(
  canvas: HTMLCanvasElement,
  colorSpace: THREE.ColorSpace,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  const projection = spec.textureProjection && typeof spec.textureProjection === 'object' ? spec.textureProjection : {};
  const repeat = Array.isArray(projection.repeat) ? projection.repeat : [2, 2];
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(
    typeof repeat[0] === 'number' ? repeat[0] : 2,
    typeof repeat[1] === 'number' ? repeat[1] : 2,
  );
  texture.anisotropy = Math.max(1, Math.round(options.textureAnisotropy ?? projection.anisotropy ?? 8));
  texture.needsUpdate = true;
  return texture;
}

type ProceduralTextureSet = {
  albedo: THREE.Texture;
  roughness: THREE.Texture;
  height: THREE.Texture;
  normal: THREE.Texture;
  ao: THREE.Texture;
  source: 'reference-pixel-extraction' | 'procedural';
};

function referenceMapUrl(spec: SculptMaterialSpec, channel: string): string | null {
  const reference = spec.referencePbr;
  if (!reference || typeof reference !== 'object') return null;
  if (reference.usable === false) return null;
  const confidence = typeof reference.confidence === 'number'
    ? reference.confidence
    : (typeof reference.estimatedFidelity === 'number' ? reference.estimatedFidelity : 0);
  const threshold = typeof reference.targetThreshold === 'number' ? reference.targetThreshold : 0.7;
  if (confidence < threshold) return null;
  const maps = reference.maps;
  if (!maps || typeof maps !== 'object') return null;
  const map = (maps as Record<string, unknown>)[channel];
  if (!map || typeof map !== 'object') return null;
  const record = map as Record<string, unknown>;
  const url = typeof record.url === 'string' && record.url.trim() ? record.url : record.path;
  return typeof url === 'string' && url.trim() ? url : null;
}

function createLoadedMapTexture(
  url: string,
  colorSpace: THREE.ColorSpace,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): THREE.Texture {
  const texture = new THREE.TextureLoader().load(url);
  const projection = spec.textureProjection && typeof spec.textureProjection === 'object' ? spec.textureProjection : {};
  const repeat = Array.isArray(projection.repeat) ? projection.repeat : [1, 1];
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(
    typeof repeat[0] === 'number' ? repeat[0] : 1,
    typeof repeat[1] === 'number' ? repeat[1] : 1,
  );
  texture.anisotropy = Math.max(1, Math.round(options.textureAnisotropy ?? projection.anisotropy ?? 8));
  texture.needsUpdate = true;
  return texture;
}

function makeReferenceTextureSet(spec: SculptMaterialSpec, options: ProceduralModelOptions): ProceduralTextureSet | null {
  const albedo = referenceMapUrl(spec, 'albedo');
  const roughness = referenceMapUrl(spec, 'roughness');
  const height = referenceMapUrl(spec, 'height');
  const normal = referenceMapUrl(spec, 'normal');
  const ao = referenceMapUrl(spec, 'ao');
  if (!albedo || !roughness || !height || !normal || !ao) return null;
  return {
    albedo: createLoadedMapTexture(albedo, THREE.SRGBColorSpace, spec, options),
    roughness: createLoadedMapTexture(roughness, THREE.NoColorSpace, spec, options),
    height: createLoadedMapTexture(height, THREE.NoColorSpace, spec, options),
    normal: createLoadedMapTexture(normal, THREE.NoColorSpace, spec, options),
    ao: createLoadedMapTexture(ao, THREE.NoColorSpace, spec, options),
    source: 'reference-pixel-extraction',
  };
}

function makeProceduralTextureSet(
  id: string,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): ProceduralTextureSet | null {
  if (typeof document === 'undefined') return null;
  const qualityFirst = (options.qualityPriority ?? 'reference-fidelity') === 'reference-fidelity';
  const requested = options.textureSize ?? spec.textureResolution;
  const requestedSize = typeof requested === 'number' && Number.isFinite(requested)
    ? requested
    : (qualityFirst ? 1024 : 512);
  const size = Math.max(256, Math.min(2048, 2 ** Math.round(Math.log2(requestedSize))));
  const canvases = {
    albedo: makeCanvas(size),
    roughness: makeCanvas(size),
    height: makeCanvas(size),
    normal: makeCanvas(size),
    ao: makeCanvas(size),
  };
  const contexts = {
    albedo: canvases.albedo.getContext('2d'),
    roughness: canvases.roughness.getContext('2d'),
    height: canvases.height.getContext('2d'),
    normal: canvases.normal.getContext('2d'),
    ao: canvases.ao.getContext('2d'),
  };
  if (!contexts.albedo || !contexts.roughness || !contexts.height || !contexts.normal || !contexts.ao) return null;
  const images = {
    albedo: contexts.albedo.createImageData(size, size),
    roughness: contexts.roughness.createImageData(size, size),
    height: contexts.height.createImageData(size, size),
    normal: contexts.normal.createImageData(size, size),
    ao: contexts.ao.createImageData(size, size),
  };
  const seed = hashString(id);
  const bands = surfaceBands(spec);
  const heightField = new Float32Array(size * size);
  const roughnessField = new Float32Array(size * size);
  const palette = materialPalette(spec);
  const fallback = typeof spec.baseColor === 'string' ? spec.baseColor : '#8A7A5F';
  const colors = (palette.length >= 2 ? palette : [fallback, '#6E614B', '#A08F70']).map(hexToRgb);
  const baseRoughness = clamp01(readLayerNumber(spec.roughness, ['base'], 0.76));
  const roughnessVariation = clamp01(readLayerNumber(spec.roughness, ['variation'], 0.18));
  const colorAmplitude = clamp01(readLayerNumber(spec.colorVariation, ['amplitude', 'variation'], 0.18));
  const heightCorrelation = clamp01(readLayerNumber(spec.colorVariation, ['heightCorrelation'], 0.3));
  const colorGradient: ColorGradientSpec | undefined = spec.colorGradient;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const index = y * size + x;
      const height = sampleSurface(u, v, bands, seed + 101);
      const roughNoise = sampleSurface(u, v, bands, seed + 7001);
      const colorNoise = sampleSurface(u, v, bands, seed + 15013);
      heightField[index] = height;
      roughnessField[index] = clamp01(baseRoughness + (roughNoise - 0.5) * roughnessVariation * 2);
      let color: [number, number, number];
      if (colorGradient) {
        // Evidence-derived spatial gradient (Plan 1.3 Workstream C) takes priority
        // over the noise-based palette blend below — it is a measured trend, not a guess.
        color = sampleColorGradient(colorGradient, u, v);
      } else {
        const paletteValue = clamp01(
          0.5 + (colorNoise - 0.5) * colorAmplitude * 2 + (height - 0.5) * heightCorrelation
        );
        color = mixPalette(colors, paletteValue);
      }
      writePixel(images.albedo.data, index * 4, color[0], color[1], color[2]);
    }
  }
  const normalStrength = Math.max(0.05, readLayerNumber(spec.normal, ['strength', 'amplitude'], 0.35));
  const aoStrength = clamp01(readLayerNumber(spec.ambientOcclusion, ['cavityStrength', 'strength'], 0.35));
  for (let y = 0; y < size; y += 1) {
    const up = ((y - 1 + size) % size) * size;
    const down = ((y + 1) % size) * size;
    for (let x = 0; x < size; x += 1) {
      const left = (x - 1 + size) % size;
      const right = (x + 1) % size;
      const index = y * size + x;
      const center = heightField[index];
      const dx = (heightField[y * size + right] - heightField[y * size + left]) * normalStrength * 6;
      const dy = (heightField[down + x] - heightField[up + x]) * normalStrength * 6;
      const inverseLength = 1 / Math.sqrt(dx * dx + dy * dy + 1);
      const normalX = -dx * inverseLength;
      const normalY = -dy * inverseLength;
      const normalZ = inverseLength;
      const neighborAverage = (
        heightField[y * size + left] + heightField[y * size + right]
        + heightField[up + x] + heightField[down + x]
      ) * 0.25;
      const cavity = Math.max(0, neighborAverage - center);
      const ao = clamp01(1 - aoStrength * (cavity * 12 + (1 - center) * 0.16));
      const offset = index * 4;
      const heightByte = center * 255;
      const roughnessByte = roughnessField[index] * 255;
      writePixel(images.height.data, offset, heightByte, heightByte, heightByte);
      writePixel(images.roughness.data, offset, roughnessByte, roughnessByte, roughnessByte);
      writePixel(
        images.normal.data, offset,
        (normalX * 0.5 + 0.5) * 255,
        (normalY * 0.5 + 0.5) * 255,
        (normalZ * 0.5 + 0.5) * 255,
      );
      writePixel(images.ao.data, offset, ao * 255, ao * 255, ao * 255);
    }
  }
  contexts.albedo.putImageData(images.albedo, 0, 0);
  contexts.roughness.putImageData(images.roughness, 0, 0);
  contexts.height.putImageData(images.height, 0, 0);
  contexts.normal.putImageData(images.normal, 0, 0);
  contexts.ao.putImageData(images.ao, 0, 0);
  return {
    albedo: createMapTexture(canvases.albedo, THREE.SRGBColorSpace, spec, options),
    roughness: createMapTexture(canvases.roughness, THREE.NoColorSpace, spec, options),
    height: createMapTexture(canvases.height, THREE.NoColorSpace, spec, options),
    normal: createMapTexture(canvases.normal, THREE.NoColorSpace, spec, options),
    ao: createMapTexture(canvases.ao, THREE.NoColorSpace, spec, options),
    source: 'procedural',
  };
}

function createSculptMaterial(id: string, spec: SculptMaterialSpec, options: ProceduralModelOptions): THREE.MeshPhysicalMaterial {
  const textures = makeReferenceTextureSet(spec, options) ?? makeProceduralTextureSet(id, spec, options);
  const material = new THREE.MeshPhysicalMaterial({
    color: textures ? 0xffffff : new THREE.Color(typeof spec.baseColor === 'string' ? spec.baseColor : '#8A7A5F'),
    roughness: textures ? 1 : clamp01(readLayerNumber(spec.roughness, ['base'], 0.76)),
    metalness: clamp01(readLayerNumber(spec.metalness, ['base'], 0.0)),
    clearcoat: clamp01(readLayerNumber(spec.clearcoat, ['base', 'amount'], 0)),
    clearcoatRoughness: clamp01(readLayerNumber(spec.clearcoatRoughness, ['base'], 0.25)),
    transmission: clamp01(readLayerNumber(spec.transmission, ['base', 'amount'], 0)),
    ior: Math.max(1, readLayerNumber(spec.ior, ['base', 'value'], 1.5)),
    thickness: Math.max(0, readLayerNumber(spec.thickness, ['base', 'amount'], 0)),
    attenuationDistance: Math.max(0.001, readLayerNumber(spec.attenuationDistance, ['base', 'value'], Infinity)),
    attenuationColor: new THREE.Color(typeof spec.attenuationColor === 'string' ? spec.attenuationColor : '#ffffff'),
    sheen: clamp01(readLayerNumber(spec.sheen, ['base', 'amount'], 0)),
    sheenColor: new THREE.Color(typeof spec.sheenColor === 'string' ? spec.sheenColor : '#ffffff'),
    sheenRoughness: clamp01(readLayerNumber(spec.sheenRoughness, ['base'], 1.0)),
    iridescence: clamp01(readLayerNumber(spec.iridescence, ['base', 'amount'], 0)),
    iridescenceIOR: Math.max(1, readLayerNumber(spec.iridescenceIOR, ['base', 'value'], 1.3)),
    anisotropy: clamp01(readLayerNumber(spec.anisotropy, ['base', 'amount'], 0)),
    anisotropyRotation: readLayerNumber(spec.anisotropy, ['rotation'], 0),
    specularIntensity: clamp01(readLayerNumber(spec.specularIntensity, ['base'], 1.0)),
    specularColor: new THREE.Color(typeof spec.specularColor === 'string' ? spec.specularColor : '#ffffff'),
    emissive: new THREE.Color(typeof spec.emissive === 'string' ? spec.emissive : '#000000'),
    emissiveIntensity: Math.max(0, readLayerNumber(spec.emissiveIntensity, ['base'], 1.0)),
    opacity: clamp01(readLayerNumber(spec.opacity, ['base'], 1)),
    transparent: readLayerNumber(spec.transmission, ['base', 'amount'], 0) > 0 || readLayerNumber(spec.opacity, ['base'], 1) < 1,
    alphaTest: Math.max(0, readLayerNumber(spec.alpha, ['cutoff', 'alphaTest'], 0)),
    wireframe: options.wireframe ?? false,
    side: spec.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
  });
  if (textures) {
    material.map = textures.albedo;
    material.roughnessMap = textures.roughness;
    material.normalMap = textures.normal;
    material.normalScale.setScalar(Math.max(0.05, readLayerNumber(spec.normal, ['strength', 'amplitude'], 0.35)));
    material.aoMap = textures.ao;
    material.aoMap.channel = 0;
    material.aoMapIntensity = readLayerNumber(spec.ambientOcclusion, ['cavityStrength', 'strength'], 0.35);
    const bumpScale = Math.max(0, readLayerNumber(spec.bump, ['amplitude', 'strength'], 0));
    if (bumpScale > 0) {
      material.bumpMap = textures.height;
      material.bumpScale = bumpScale;
    }
    const displacementScale = Math.max(0, readLayerNumber(spec.displacement, ['amplitude', 'strength'], 0));
    if (displacementScale > 0) {
      material.displacementMap = textures.height;
      material.displacementScale = displacementScale;
      material.displacementBias = -displacementScale * 0.5;
    }
  }
  material.envMapIntensity = readLayerNumber(spec, ['envMapIntensity'], 0.8);
  material.userData.sculptMaterial = spec;
  material.userData.proceduralMapsIndependent = true;
  material.userData.pbrTextureSource = textures?.source ?? 'flat-fallback';
  material.userData.referencePbr = spec.referencePbr ?? null;
  material.needsUpdate = true;
  return material;
}

type AttachmentEndpoint = {
  start: THREE.Vector3;
  midpoint: THREE.Vector3;
  quaternion: THREE.Quaternion;
  length: number;
  baseRadius: number;
  endRadius: number;
};

function readVector3(value: unknown, fallback: [number, number, number]): THREE.Vector3 {
  if (Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number')) {
    return new THREE.Vector3(value[0], value[1], value[2]);
  }
  return new THREE.Vector3(fallback[0], fallback[1], fallback[2]);
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function makeAttachmentEndpoint(attachment: unknown): AttachmentEndpoint | null {
  if (!attachment || typeof attachment !== 'object') return null;
  const record = attachment as Record<string, unknown>;
  const start = readVector3(record.localStart, [0, 0, 0]);
  const end = readVector3(record.localEnd, [0, 1, 0]);
  const delta = end.clone().sub(start);
  const length = delta.length();
  if (length <= 0.0001) return null;
  const direction = delta.clone().normalize();
  const quaternion = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
  const baseRadius = Math.max(0.005, readNumber(record.baseRadius, 0.06));
  const endRadius = Math.max(0.003, readNumber(record.endRadius, baseRadius * 0.55));
  return {
    start,
    midpoint: delta.multiplyScalar(0.5),
    quaternion,
    length,
    baseRadius,
    endRadius,
  };
}

// Generated from ObjectSculptSpec target: Construction Worker Avatar
// Sculpt build pass: blockout
// This factory is intentionally pass-gated. Finish browser screenshot review before unlocking deeper passes.
export function createConstructionWorkerAvatarModel(options: ProceduralModelOptions = {}): THREE.Group {
  const root = new THREE.Group();
  root.name = "Construction Worker Avatar";

  const materialMap: Record<string, THREE.Material> = {};
  materialMap["hidden"] = createSculptMaterial(
    "hidden",
    {"id": "hidden", "name": "hidden", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#000000", "color": "#000000", "albedo": {"dominant": "#000000", "secondary": ["#000000"]}, "colorVariation": {"palette": ["#000000", "#000000"], "pattern": "faceted-object-space", "amplitude": 0, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 1, "variation": 0}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "none", "strength": 0, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0, "contactShadowBias": 0, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly unknown response sampled from the turnaround palette.", "qualityTier": "utility", "opacity": {"base": 0}},
    options
  );
  materialMap["skin"] = createSculptMaterial(
    "skin",
    {"id": "skin", "name": "skin", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#C88F68", "color": "#C88F68", "albedo": {"dominant": "#C88F68", "secondary": ["#a47555"]}, "colorVariation": {"palette": ["#C88F68", "#a47555"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.58, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly skin response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["hair"] = createSculptMaterial(
    "hair",
    {"id": "hair", "name": "hair", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#2E211B", "color": "#2E211B", "albedo": {"dominant": "#2E211B", "secondary": ["#261b16"]}, "colorVariation": {"palette": ["#2E211B", "#261b16"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.46, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly unknown response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["shirt"] = createSculptMaterial(
    "shirt",
    {"id": "shirt", "name": "shirt", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#D9D8D2", "color": "#D9D8D2", "albedo": {"dominant": "#D9D8D2", "secondary": ["#b2b1ac"]}, "colorVariation": {"palette": ["#D9D8D2", "#b2b1ac"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.82, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly fabric response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["vest"] = createSculptMaterial(
    "vest",
    {"id": "vest", "name": "vest", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#D6EE2E", "color": "#D6EE2E", "albedo": {"dominant": "#D6EE2E", "secondary": ["#afc326"]}, "colorVariation": {"palette": ["#D6EE2E", "#afc326"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.68, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [{"id": "vest-reflective-vertical", "region": "paired front shoulder-to-waist strips", "baseColor": "#858A83", "roughness": 0.38, "evidenceRef": "full-object"}, {"id": "vest-reflective-waist", "region": "continuous waist band, front and back", "baseColor": "#858A83", "roughness": 0.38, "evidenceRef": "full-object"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly fabric response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["reflective"] = createSculptMaterial(
    "reflective",
    {"id": "reflective", "name": "reflective", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#858A83", "color": "#858A83", "albedo": {"dominant": "#858A83", "secondary": ["#6d716b"]}, "colorVariation": {"palette": ["#858A83", "#6d716b"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.38, "variation": 0.08}, "metalness": {"base": 0.05, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly fabric response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["trouser"] = createSculptMaterial(
    "trouser",
    {"id": "trouser", "name": "trouser", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#2F3235", "color": "#2F3235", "albedo": {"dominant": "#2F3235", "secondary": ["#27292b"]}, "colorVariation": {"palette": ["#2F3235", "#27292b"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.78, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.08, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly fabric response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["belt"] = createSculptMaterial(
    "belt",
    {"id": "belt", "name": "belt", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#171819", "color": "#171819", "albedo": {"dominant": "#171819", "secondary": ["#131415"]}, "colorVariation": {"palette": ["#171819", "#131415"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.52, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly rubber response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["buckle"] = createSculptMaterial(
    "buckle",
    {"id": "buckle", "name": "buckle", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#8A8D88", "color": "#8A8D88", "albedo": {"dominant": "#8A8D88", "secondary": ["#717470"]}, "colorVariation": {"palette": ["#8A8D88", "#717470"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.22, "variation": 0.08}, "metalness": {"base": 0.82, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [{"id": "buckle-polished-edge", "region": "raised rectangular rim", "roughness": 0.16, "clearcoat": 0.5, "evidenceRef": "full-object"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly metal response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["boot"] = createSculptMaterial(
    "boot",
    {"id": "boot", "name": "boot", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#8D6841", "color": "#8D6841", "albedo": {"dominant": "#8D6841", "secondary": ["#745535"]}, "colorVariation": {"palette": ["#8D6841", "#745535"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.74, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.08, "scratches": [], "chips": []}, "dirt": {"amount": 0.08, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly leather response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["sole"] = createSculptMaterial(
    "sole",
    {"id": "sole", "name": "sole", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#20201E", "color": "#20201E", "albedo": {"dominant": "#20201E", "secondary": ["#1a1a19"]}, "colorVariation": {"palette": ["#20201E", "#1a1a19"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.88, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.08, "scratches": [], "chips": []}, "dirt": {"amount": 0.08, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly rubber response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["eye"] = createSculptMaterial(
    "eye",
    {"id": "eye", "name": "eye", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#3A251A", "color": "#3A251A", "albedo": {"dominant": "#3A251A", "secondary": ["#301e15"]}, "colorVariation": {"palette": ["#3A251A", "#301e15"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.12, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [{"id": "eye-catchlight", "region": "upper outer iris", "roughness": 0.04, "clearcoat": 1, "evidenceRef": "full-object"}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly glass response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );
  materialMap["lips"] = createSculptMaterial(
    "lips",
    {"id": "lips", "name": "lips", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#A9675D", "color": "#A9675D", "albedo": {"dominant": "#A9675D", "secondary": ["#8b544c"]}, "colorVariation": {"palette": ["#A9675D", "#8b544c"], "pattern": "faceted-object-space", "amplitude": 0.055, "heightCorrelation": 0}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2, 2], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2, "amplitude": 0.42, "role": "broad color and height breakup"}, {"id": "meso", "frequency": 12, "amplitude": 0.22, "role": "ridges, pores, grain, dents, or equivalent visible relief"}, {"id": "micro", "frequency": 56, "amplitude": 0.08, "role": "highlight breakup visible under grazing light"}], "roughness": {"base": 0.5, "variation": 0.08}, "metalness": {"base": 0, "variation": 0.02}, "normal": {"pattern": "independent-procedural-fabric-or-surface-field", "strength": 0.12, "scale": 28, "space": "tangent"}, "bump": {"pattern": "none", "amplitude": 0, "scale": 1}, "displacement": {"pattern": "none", "amplitude": 0, "scale": 1, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.2, "contactShadowBias": 0.35, "notes": "Independent crease and contact response; never sourced from albedo."}, "wear": {"edgeWear": 0.02, "scratches": [], "chips": []}, "dirt": {"amount": 0.01, "cavityBias": 0.65, "color": "#2F2A22"}, "localOverrides": [], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there."], "notes": "Stylized low-poly skin response sampled from the turnaround palette.", "qualityTier": "hero-realtime"},
    options
  );

  const nodes: Record<string, THREE.Object3D> = { root };
  const meshes: Record<string, THREE.Mesh> = {};
  const sockets: Record<string, THREE.Object3D> = {};
  const colliders: Record<string, unknown> = {};
  const destructionGroups: Record<string, THREE.Object3D[]> = {};

  const attachment_root_0 = null;
  const endpoint_root_0 = makeAttachmentEndpoint(attachment_root_0);
  const node_root_0 = new THREE.Group();
  node_root_0.name = "Avatar root__pivot";
  if (endpoint_root_0) {
    node_root_0.position.copy(endpoint_root_0.start);
    node_root_0.rotation.set(0, 0, 0);
    node_root_0.scale.set(1, 1, 1);
  } else {
    node_root_0.position.set(0.0, 0.0, 0.0);
    node_root_0.rotation.set(0.0, 0.0, 0.0);
    node_root_0.scale.set(1.0, 1.0, 1.0);
  }
  node_root_0.userData.sculptComponent = {"id": "root", "name": "Avatar root", "level": "macro", "role": "hidden", "importance": 1, "confidence": 0.92, "primitive": "box", "topologyClass": "material-only", "topologyRationale": "Avatar root has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": null, "attachment": null, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "ground-root", "localPosition": [0, -0.5, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-hand-socket", "position": [-1.13, 2.75, 0]}, {"id": "right-hand-socket", "position": [1.13, 2.75, 0]}, {"id": "head-top-socket", "position": [0, 6.75, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Simplified gameplay collider for Avatar root."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "root", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hidden"}}, "material": "hidden", "materialLayers": ["hidden"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(0, 0, 0, 1)", "secondaryAlbedo": "rgba(0, 0, 0, 1)", "materialClass": "unknown", "materialClassConfidence": 0.7, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(0, 0, 0, 1)"}, {"at": 1, "color": "rgba(0, 0, 0, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_root_0.userData.actionProfile = {"animationRole": "root", "pivot": {"mode": "ground-root", "localPosition": [0, -0.5, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-hand-socket", "position": [-1.13, 2.75, 0]}, {"id": "right-hand-socket", "position": [1.13, 2.75, 0]}, {"id": "head-top-socket", "position": [0, 6.75, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Simplified gameplay collider for Avatar root."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "root", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hidden"}};
  (nodes["root"] ?? root).add(node_root_0);
  nodes["root"] = node_root_0;
  const mesh_root_0Geometry = endpoint_root_0
    ? new THREE.CylinderGeometry(endpoint_root_0.endRadius, endpoint_root_0.baseRadius, endpoint_root_0.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_root_0 = new THREE.Mesh(
    mesh_root_0Geometry,
    materialMap["hidden"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_root_0.name = "Avatar root";
  if (endpoint_root_0) {
    mesh_root_0.position.copy(endpoint_root_0.midpoint);
    mesh_root_0.quaternion.copy(endpoint_root_0.quaternion);
  }
  mesh_root_0.castShadow = options.castShadow ?? true;
  mesh_root_0.receiveShadow = options.receiveShadow ?? true;
  mesh_root_0.userData.sculptComponent = {"id": "root", "name": "Avatar root", "level": "macro", "role": "hidden", "importance": 1, "confidence": 0.92, "primitive": "box", "topologyClass": "material-only", "topologyRationale": "Avatar root has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": null, "attachment": null, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "ground-root", "localPosition": [0, -0.5, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-hand-socket", "position": [-1.13, 2.75, 0]}, {"id": "right-hand-socket", "position": [1.13, 2.75, 0]}, {"id": "head-top-socket", "position": [0, 6.75, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Simplified gameplay collider for Avatar root."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "root", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hidden"}}, "material": "hidden", "materialLayers": ["hidden"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(0, 0, 0, 1)", "secondaryAlbedo": "rgba(0, 0, 0, 1)", "materialClass": "unknown", "materialClassConfidence": 0.7, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(0, 0, 0, 1)"}, {"at": 1, "color": "rgba(0, 0, 0, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_root_0.add(mesh_root_0);
  meshes["root"] = mesh_root_0;
  colliders["root"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Simplified gameplay collider for Avatar root."};
  destructionGroups["root"] ??= [];
  destructionGroups["root"].push(node_root_0);
  const socket_root_left_hand_socket_0 = new THREE.Object3D();
  socket_root_left_hand_socket_0.name = "left-hand-socket";
  socket_root_left_hand_socket_0.position.set(-1.13, 2.75, 0.0);
  socket_root_left_hand_socket_0.rotation.set(0, 0, 0);
  socket_root_left_hand_socket_0.userData.socket = {"id": "left-hand-socket", "position": [-1.13, 2.75, 0]};
  node_root_0.add(socket_root_left_hand_socket_0);
  sockets["root:left-hand-socket"] = socket_root_left_hand_socket_0;
  const socket_root_right_hand_socket_1 = new THREE.Object3D();
  socket_root_right_hand_socket_1.name = "right-hand-socket";
  socket_root_right_hand_socket_1.position.set(1.13, 2.75, 0.0);
  socket_root_right_hand_socket_1.rotation.set(0, 0, 0);
  socket_root_right_hand_socket_1.userData.socket = {"id": "right-hand-socket", "position": [1.13, 2.75, 0]};
  node_root_0.add(socket_root_right_hand_socket_1);
  sockets["root:right-hand-socket"] = socket_root_right_hand_socket_1;
  const socket_root_head_top_socket_2 = new THREE.Object3D();
  socket_root_head_top_socket_2.name = "head-top-socket";
  socket_root_head_top_socket_2.position.set(0.0, 6.75, 0.0);
  socket_root_head_top_socket_2.rotation.set(0, 0, 0);
  socket_root_head_top_socket_2.userData.socket = {"id": "head-top-socket", "position": [0, 6.75, 0]};
  node_root_0.add(socket_root_head_top_socket_2);
  sockets["root:head-top-socket"] = socket_root_head_top_socket_2;

  const attachment_pelvis_1 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 3.78, 0], "localEnd": [0, 4.4799999999999995, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.28800000000000003, "endRadius": 0.2432, "evidenceRefs": ["full-object"]};
  const endpoint_pelvis_1 = makeAttachmentEndpoint(attachment_pelvis_1);
  const node_pelvis_1 = new THREE.Group();
  node_pelvis_1.name = "Pelvis and trouser waist__pivot";
  if (endpoint_pelvis_1) {
    node_pelvis_1.position.copy(endpoint_pelvis_1.start);
    node_pelvis_1.rotation.set(0, 0, 0);
    node_pelvis_1.scale.set(1, 1, 1);
  } else {
    node_pelvis_1.position.set(0.0, 3.78, 0.0);
    node_pelvis_1.rotation.set(0.0, 0.0, 0.0);
    node_pelvis_1.scale.set(1.28, 0.7, 0.64);
  }
  node_pelvis_1.userData.sculptComponent = {"id": "pelvis", "name": "Pelvis and trouser waist", "level": "macro", "role": "body", "importance": 1, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Pelvis and trouser waist has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 3.78, 0], "localEnd": [0, 4.4799999999999995, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.28800000000000003, "endRadius": 0.2432, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.28, "height": 0.7, "depth": 0.64, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 3.78, 0], "rotation": [0, 0, 0], "scale": [1.28, 0.7, 0.64]}, "actionProfile": {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.35, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "pelvis-tip", "position": [0, 0.35, 0]}], "collider": {"type": "sphere", "offset": [0, 0, 0], "scale": [1.28, 0.7, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Pelvis and trouser waist."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "pelvis", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_pelvis_1.userData.actionProfile = {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.35, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "pelvis-tip", "position": [0, 0.35, 0]}], "collider": {"type": "sphere", "offset": [0, 0, 0], "scale": [1.28, 0.7, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Pelvis and trouser waist."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "pelvis", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_pelvis_1);
  nodes["pelvis"] = node_pelvis_1;
  const mesh_pelvis_1Geometry = endpoint_pelvis_1
    ? new THREE.CylinderGeometry(endpoint_pelvis_1.endRadius, endpoint_pelvis_1.baseRadius, endpoint_pelvis_1.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_pelvis_1 = new THREE.Mesh(
    mesh_pelvis_1Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_pelvis_1.name = "Pelvis and trouser waist";
  if (endpoint_pelvis_1) {
    mesh_pelvis_1.position.copy(endpoint_pelvis_1.midpoint);
    mesh_pelvis_1.quaternion.copy(endpoint_pelvis_1.quaternion);
  }
  mesh_pelvis_1.castShadow = options.castShadow ?? true;
  mesh_pelvis_1.receiveShadow = options.receiveShadow ?? true;
  mesh_pelvis_1.userData.sculptComponent = {"id": "pelvis", "name": "Pelvis and trouser waist", "level": "macro", "role": "body", "importance": 1, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Pelvis and trouser waist has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 3.78, 0], "localEnd": [0, 4.4799999999999995, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.28800000000000003, "endRadius": 0.2432, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.28, "height": 0.7, "depth": 0.64, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 3.78, 0], "rotation": [0, 0, 0], "scale": [1.28, 0.7, 0.64]}, "actionProfile": {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.35, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "pelvis-tip", "position": [0, 0.35, 0]}], "collider": {"type": "sphere", "offset": [0, 0, 0], "scale": [1.28, 0.7, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Pelvis and trouser waist."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "pelvis", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_pelvis_1.add(mesh_pelvis_1);
  meshes["pelvis"] = mesh_pelvis_1;
  colliders["pelvis"] = {"type": "sphere", "offset": [0, 0, 0], "scale": [1.28, 0.7, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Pelvis and trouser waist."};
  destructionGroups["pelvis"] ??= [];
  destructionGroups["pelvis"].push(node_pelvis_1);
  const socket_pelvis_pelvis_tip_0 = new THREE.Object3D();
  socket_pelvis_pelvis_tip_0.name = "pelvis-tip";
  socket_pelvis_pelvis_tip_0.position.set(0.0, 0.35, 0.0);
  socket_pelvis_pelvis_tip_0.rotation.set(0, 0, 0);
  socket_pelvis_pelvis_tip_0.userData.socket = {"id": "pelvis-tip", "position": [0, 0.35, 0]};
  node_pelvis_1.add(socket_pelvis_pelvis_tip_0);
  sockets["pelvis:pelvis-tip"] = socket_pelvis_pelvis_tip_0;

  const attachment_torso_2 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4.78, 0], "localEnd": [0, 6.6000000000000005, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.324, "endRadius": 0.2736, "evidenceRefs": ["full-object"]};
  const endpoint_torso_2 = makeAttachmentEndpoint(attachment_torso_2);
  const node_torso_2 = new THREE.Group();
  node_torso_2.name = "Shirt torso__pivot";
  if (endpoint_torso_2) {
    node_torso_2.position.copy(endpoint_torso_2.start);
    node_torso_2.rotation.set(0, 0, 0);
    node_torso_2.scale.set(1, 1, 1);
  } else {
    node_torso_2.position.set(0.0, 4.78, 0.0);
    node_torso_2.rotation.set(0.0, 0.0, 0.0);
    node_torso_2.scale.set(1.46, 1.82, 0.72);
  }
  node_torso_2.userData.sculptComponent = {"id": "torso", "name": "Shirt torso", "level": "macro", "role": "body", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Shirt torso has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4.78, 0], "localEnd": [0, 6.6000000000000005, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.324, "endRadius": 0.2736, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.46, "height": 1.82, "depth": 0.72, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4.78, 0], "rotation": [0, 0, 0], "scale": [1.46, 1.82, 0.72]}, "actionProfile": {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.91, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "torso-tip", "position": [0, 0.91, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.46, 1.82, 0.72], "isTrigger": false, "notes": "Simplified gameplay collider for Shirt torso."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "torso", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "shirt-buttons", "type": "fastener", "description": "Four buttons along the visible front placket", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_torso_2.userData.actionProfile = {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.91, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "torso-tip", "position": [0, 0.91, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.46, 1.82, 0.72], "isTrigger": false, "notes": "Simplified gameplay collider for Shirt torso."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "torso", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_torso_2);
  nodes["torso"] = node_torso_2;
  const mesh_torso_2Geometry = endpoint_torso_2
    ? new THREE.CylinderGeometry(endpoint_torso_2.endRadius, endpoint_torso_2.baseRadius, endpoint_torso_2.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_torso_2 = new THREE.Mesh(
    mesh_torso_2Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_torso_2.name = "Shirt torso";
  if (endpoint_torso_2) {
    mesh_torso_2.position.copy(endpoint_torso_2.midpoint);
    mesh_torso_2.quaternion.copy(endpoint_torso_2.quaternion);
  }
  mesh_torso_2.castShadow = options.castShadow ?? true;
  mesh_torso_2.receiveShadow = options.receiveShadow ?? true;
  mesh_torso_2.userData.sculptComponent = {"id": "torso", "name": "Shirt torso", "level": "macro", "role": "body", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Shirt torso has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4.78, 0], "localEnd": [0, 6.6000000000000005, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.324, "endRadius": 0.2736, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.46, "height": 1.82, "depth": 0.72, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4.78, 0], "rotation": [0, 0, 0], "scale": [1.46, 1.82, 0.72]}, "actionProfile": {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.91, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "torso-tip", "position": [0, 0.91, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.46, 1.82, 0.72], "isTrigger": false, "notes": "Simplified gameplay collider for Shirt torso."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "torso", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "shirt-buttons", "type": "fastener", "description": "Four buttons along the visible front placket", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_torso_2.add(mesh_torso_2);
  meshes["torso"] = mesh_torso_2;
  colliders["torso"] = {"type": "box", "offset": [0, 0, 0], "scale": [1.46, 1.82, 0.72], "isTrigger": false, "notes": "Simplified gameplay collider for Shirt torso."};
  destructionGroups["torso"] ??= [];
  destructionGroups["torso"].push(node_torso_2);
  const socket_torso_torso_tip_0 = new THREE.Object3D();
  socket_torso_torso_tip_0.name = "torso-tip";
  socket_torso_torso_tip_0.position.set(0.0, 0.91, 0.0);
  socket_torso_torso_tip_0.rotation.set(0, 0, 0);
  socket_torso_torso_tip_0.userData.socket = {"id": "torso-tip", "position": [0, 0.91, 0]};
  node_torso_2.add(socket_torso_torso_tip_0);
  sockets["torso:torso-tip"] = socket_torso_torso_tip_0;

  const attachment_head_3 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.2, 0.03], "localEnd": [0, 7.300000000000001, 0.03], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.387, "endRadius": 0.3268, "evidenceRefs": ["full-object"]};
  const endpoint_head_3 = makeAttachmentEndpoint(attachment_head_3);
  const node_head_3 = new THREE.Group();
  node_head_3.name = "Faceted head__pivot";
  if (endpoint_head_3) {
    node_head_3.position.copy(endpoint_head_3.start);
    node_head_3.rotation.set(0, 0, 0);
    node_head_3.scale.set(1, 1, 1);
  } else {
    node_head_3.position.set(0.0, 6.2, 0.03);
    node_head_3.rotation.set(0.0, 0.0, 0.0);
    node_head_3.scale.set(0.88, 1.1, 0.86);
  }
  node_head_3.userData.sculptComponent = {"id": "head", "name": "Faceted head", "level": "macro", "role": "body", "importance": 1, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Faceted head has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.2, 0.03], "localEnd": [0, 7.300000000000001, 0.03], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.387, "endRadius": 0.3268, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.88, "height": 1.1, "depth": 0.86, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.2, 0.03], "rotation": [0, 0, 0], "scale": [0.88, 1.1, 0.86]}, "actionProfile": {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.55, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "head-tip", "position": [0, 0.55, 0]}], "collider": {"type": "sphere", "offset": [0, 0, 0], "scale": [0.88, 1.1, 0.86], "isTrigger": false, "notes": "Simplified gameplay collider for Faceted head."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "head", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_head_3.userData.actionProfile = {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.55, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "head-tip", "position": [0, 0.55, 0]}], "collider": {"type": "sphere", "offset": [0, 0, 0], "scale": [0.88, 1.1, 0.86], "isTrigger": false, "notes": "Simplified gameplay collider for Faceted head."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "head", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_head_3);
  nodes["head"] = node_head_3;
  const mesh_head_3Geometry = endpoint_head_3
    ? new THREE.CylinderGeometry(endpoint_head_3.endRadius, endpoint_head_3.baseRadius, endpoint_head_3.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_head_3 = new THREE.Mesh(
    mesh_head_3Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_head_3.name = "Faceted head";
  if (endpoint_head_3) {
    mesh_head_3.position.copy(endpoint_head_3.midpoint);
    mesh_head_3.quaternion.copy(endpoint_head_3.quaternion);
  }
  mesh_head_3.castShadow = options.castShadow ?? true;
  mesh_head_3.receiveShadow = options.receiveShadow ?? true;
  mesh_head_3.userData.sculptComponent = {"id": "head", "name": "Faceted head", "level": "macro", "role": "body", "importance": 1, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Faceted head has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.2, 0.03], "localEnd": [0, 7.300000000000001, 0.03], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.387, "endRadius": 0.3268, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.88, "height": 1.1, "depth": 0.86, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.2, 0.03], "rotation": [0, 0, 0], "scale": [0.88, 1.1, 0.86]}, "actionProfile": {"animationRole": "body", "pivot": {"mode": "joint-root", "localPosition": [0, -0.55, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "head-tip", "position": [0, 0.55, 0]}], "collider": {"type": "sphere", "offset": [0, 0, 0], "scale": [0.88, 1.1, 0.86], "isTrigger": false, "notes": "Simplified gameplay collider for Faceted head."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "head", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_head_3.add(mesh_head_3);
  meshes["head"] = mesh_head_3;
  colliders["head"] = {"type": "sphere", "offset": [0, 0, 0], "scale": [0.88, 1.1, 0.86], "isTrigger": false, "notes": "Simplified gameplay collider for Faceted head."};
  destructionGroups["head"] ??= [];
  destructionGroups["head"].push(node_head_3);
  const socket_head_head_tip_0 = new THREE.Object3D();
  socket_head_head_tip_0.name = "head-tip";
  socket_head_head_tip_0.position.set(0.0, 0.55, 0.0);
  socket_head_head_tip_0.rotation.set(0, 0, 0);
  socket_head_head_tip_0.userData.socket = {"id": "head-tip", "position": [0, 0.55, 0]};
  node_head_3.add(socket_head_head_tip_0);
  sockets["head:head-tip"] = socket_head_head_tip_0;

  const attachment_left_upper_arm_4 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.93, 4.68, 0], "localEnd": [-0.93, 6.01, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.189, "endRadius": 0.1596, "evidenceRefs": ["full-object"]};
  const endpoint_left_upper_arm_4 = makeAttachmentEndpoint(attachment_left_upper_arm_4);
  const node_left_upper_arm_4 = new THREE.Group();
  node_left_upper_arm_4.name = "Left upper arm and sleeve__pivot";
  if (endpoint_left_upper_arm_4) {
    node_left_upper_arm_4.position.copy(endpoint_left_upper_arm_4.start);
    node_left_upper_arm_4.rotation.set(0, 0, 0);
    node_left_upper_arm_4.scale.set(1, 1, 1);
  } else {
    node_left_upper_arm_4.position.set(-0.93, 4.68, 0.0);
    node_left_upper_arm_4.rotation.set(0.0, 0.0, 0.0);
    node_left_upper_arm_4.scale.set(0.42, 1.33, 0.44);
  }
  node_left_upper_arm_4.userData.sculptComponent = {"id": "left-upper-arm", "name": "Left upper arm and sleeve", "level": "macro", "role": "arm", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left upper arm and sleeve has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.93, 4.68, 0], "localEnd": [-0.93, 6.01, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.189, "endRadius": 0.1596, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.42, "height": 1.33, "depth": 0.44, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.93, 4.68, 0], "rotation": [0, 0, 0], "scale": [0.42, 1.33, 0.44]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.665, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-upper-arm-tip", "position": [0, 0.665, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Left upper arm and sleeve."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-upper-arm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_upper_arm_4.userData.actionProfile = {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.665, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-upper-arm-tip", "position": [0, 0.665, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Left upper arm and sleeve."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-upper-arm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_left_upper_arm_4);
  nodes["left-upper-arm"] = node_left_upper_arm_4;
  const mesh_left_upper_arm_4Geometry = endpoint_left_upper_arm_4
    ? new THREE.CylinderGeometry(endpoint_left_upper_arm_4.endRadius, endpoint_left_upper_arm_4.baseRadius, endpoint_left_upper_arm_4.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_left_upper_arm_4 = new THREE.Mesh(
    mesh_left_upper_arm_4Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_upper_arm_4.name = "Left upper arm and sleeve";
  if (endpoint_left_upper_arm_4) {
    mesh_left_upper_arm_4.position.copy(endpoint_left_upper_arm_4.midpoint);
    mesh_left_upper_arm_4.quaternion.copy(endpoint_left_upper_arm_4.quaternion);
  }
  mesh_left_upper_arm_4.castShadow = options.castShadow ?? true;
  mesh_left_upper_arm_4.receiveShadow = options.receiveShadow ?? true;
  mesh_left_upper_arm_4.userData.sculptComponent = {"id": "left-upper-arm", "name": "Left upper arm and sleeve", "level": "macro", "role": "arm", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left upper arm and sleeve has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.93, 4.68, 0], "localEnd": [-0.93, 6.01, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.189, "endRadius": 0.1596, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.42, "height": 1.33, "depth": 0.44, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.93, 4.68, 0], "rotation": [0, 0, 0], "scale": [0.42, 1.33, 0.44]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.665, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-upper-arm-tip", "position": [0, 0.665, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Left upper arm and sleeve."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-upper-arm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_upper_arm_4.add(mesh_left_upper_arm_4);
  meshes["left-upper-arm"] = mesh_left_upper_arm_4;
  colliders["left-upper-arm"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Left upper arm and sleeve."};
  destructionGroups["left-upper-arm"] ??= [];
  destructionGroups["left-upper-arm"].push(node_left_upper_arm_4);
  const socket_left_upper_arm_left_upper_arm_tip_0 = new THREE.Object3D();
  socket_left_upper_arm_left_upper_arm_tip_0.name = "left-upper-arm-tip";
  socket_left_upper_arm_left_upper_arm_tip_0.position.set(0.0, 0.665, 0.0);
  socket_left_upper_arm_left_upper_arm_tip_0.rotation.set(0, 0, 0);
  socket_left_upper_arm_left_upper_arm_tip_0.userData.socket = {"id": "left-upper-arm-tip", "position": [0, 0.665, 0]};
  node_left_upper_arm_4.add(socket_left_upper_arm_left_upper_arm_tip_0);
  sockets["left-upper-arm:left-upper-arm-tip"] = socket_left_upper_arm_left_upper_arm_tip_0;

  const attachment_right_upper_arm_5 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.93, 4.68, 0], "localEnd": [0.93, 6.01, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.189, "endRadius": 0.1596, "evidenceRefs": ["full-object"]};
  const endpoint_right_upper_arm_5 = makeAttachmentEndpoint(attachment_right_upper_arm_5);
  const node_right_upper_arm_5 = new THREE.Group();
  node_right_upper_arm_5.name = "Right upper arm and sleeve__pivot";
  if (endpoint_right_upper_arm_5) {
    node_right_upper_arm_5.position.copy(endpoint_right_upper_arm_5.start);
    node_right_upper_arm_5.rotation.set(0, 0, 0);
    node_right_upper_arm_5.scale.set(1, 1, 1);
  } else {
    node_right_upper_arm_5.position.set(0.93, 4.68, 0.0);
    node_right_upper_arm_5.rotation.set(0.0, 0.0, 0.0);
    node_right_upper_arm_5.scale.set(0.42, 1.33, 0.44);
  }
  node_right_upper_arm_5.userData.sculptComponent = {"id": "right-upper-arm", "name": "Right upper arm and sleeve", "level": "macro", "role": "arm", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right upper arm and sleeve has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.93, 4.68, 0], "localEnd": [0.93, 6.01, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.189, "endRadius": 0.1596, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.42, "height": 1.33, "depth": 0.44, "units": "world", "confidence": 0.92}, "transform": {"position": [0.93, 4.68, 0], "rotation": [0, 0, 0], "scale": [0.42, 1.33, 0.44]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.665, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-upper-arm-tip", "position": [0, 0.665, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Right upper arm and sleeve."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-upper-arm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_upper_arm_5.userData.actionProfile = {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.665, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-upper-arm-tip", "position": [0, 0.665, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Right upper arm and sleeve."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-upper-arm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_right_upper_arm_5);
  nodes["right-upper-arm"] = node_right_upper_arm_5;
  const mesh_right_upper_arm_5Geometry = endpoint_right_upper_arm_5
    ? new THREE.CylinderGeometry(endpoint_right_upper_arm_5.endRadius, endpoint_right_upper_arm_5.baseRadius, endpoint_right_upper_arm_5.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_right_upper_arm_5 = new THREE.Mesh(
    mesh_right_upper_arm_5Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_upper_arm_5.name = "Right upper arm and sleeve";
  if (endpoint_right_upper_arm_5) {
    mesh_right_upper_arm_5.position.copy(endpoint_right_upper_arm_5.midpoint);
    mesh_right_upper_arm_5.quaternion.copy(endpoint_right_upper_arm_5.quaternion);
  }
  mesh_right_upper_arm_5.castShadow = options.castShadow ?? true;
  mesh_right_upper_arm_5.receiveShadow = options.receiveShadow ?? true;
  mesh_right_upper_arm_5.userData.sculptComponent = {"id": "right-upper-arm", "name": "Right upper arm and sleeve", "level": "macro", "role": "arm", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right upper arm and sleeve has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.93, 4.68, 0], "localEnd": [0.93, 6.01, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.189, "endRadius": 0.1596, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.42, "height": 1.33, "depth": 0.44, "units": "world", "confidence": 0.92}, "transform": {"position": [0.93, 4.68, 0], "rotation": [0, 0, 0], "scale": [0.42, 1.33, 0.44]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.665, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-upper-arm-tip", "position": [0, 0.665, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Right upper arm and sleeve."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-upper-arm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_upper_arm_5.add(mesh_right_upper_arm_5);
  meshes["right-upper-arm"] = mesh_right_upper_arm_5;
  colliders["right-upper-arm"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.33, 0.44], "isTrigger": false, "notes": "Simplified gameplay collider for Right upper arm and sleeve."};
  destructionGroups["right-upper-arm"] ??= [];
  destructionGroups["right-upper-arm"].push(node_right_upper_arm_5);
  const socket_right_upper_arm_right_upper_arm_tip_0 = new THREE.Object3D();
  socket_right_upper_arm_right_upper_arm_tip_0.name = "right-upper-arm-tip";
  socket_right_upper_arm_right_upper_arm_tip_0.position.set(0.0, 0.665, 0.0);
  socket_right_upper_arm_right_upper_arm_tip_0.rotation.set(0, 0, 0);
  socket_right_upper_arm_right_upper_arm_tip_0.userData.socket = {"id": "right-upper-arm-tip", "position": [0, 0.665, 0]};
  node_right_upper_arm_5.add(socket_right_upper_arm_right_upper_arm_tip_0);
  sockets["right-upper-arm:right-upper-arm-tip"] = socket_right_upper_arm_right_upper_arm_tip_0;

  const attachment_left_thigh_6 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.37, 3.03, 0], "localEnd": [-0.37, 4.779999999999999, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.27, "endRadius": 0.22799999999999998, "evidenceRefs": ["full-object"]};
  const endpoint_left_thigh_6 = makeAttachmentEndpoint(attachment_left_thigh_6);
  const node_left_thigh_6 = new THREE.Group();
  node_left_thigh_6.name = "Left trouser thigh__pivot";
  if (endpoint_left_thigh_6) {
    node_left_thigh_6.position.copy(endpoint_left_thigh_6.start);
    node_left_thigh_6.rotation.set(0, 0, 0);
    node_left_thigh_6.scale.set(1, 1, 1);
  } else {
    node_left_thigh_6.position.set(-0.37, 3.03, 0.0);
    node_left_thigh_6.rotation.set(0.0, 0.0, 0.0);
    node_left_thigh_6.scale.set(0.6, 1.75, 0.64);
  }
  node_left_thigh_6.userData.sculptComponent = {"id": "left-thigh", "name": "Left trouser thigh", "level": "macro", "role": "leg", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left trouser thigh has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.37, 3.03, 0], "localEnd": [-0.37, 4.779999999999999, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.27, "endRadius": 0.22799999999999998, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.6, "height": 1.75, "depth": 0.64, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.37, 3.03, 0], "rotation": [0, 0, 0], "scale": [0.6, 1.75, 0.64]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.875, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-thigh-tip", "position": [0, 0.875, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser thigh."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-thigh", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_thigh_6.userData.actionProfile = {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.875, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-thigh-tip", "position": [0, 0.875, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser thigh."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-thigh", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_left_thigh_6);
  nodes["left-thigh"] = node_left_thigh_6;
  const mesh_left_thigh_6Geometry = endpoint_left_thigh_6
    ? new THREE.CylinderGeometry(endpoint_left_thigh_6.endRadius, endpoint_left_thigh_6.baseRadius, endpoint_left_thigh_6.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_left_thigh_6 = new THREE.Mesh(
    mesh_left_thigh_6Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_thigh_6.name = "Left trouser thigh";
  if (endpoint_left_thigh_6) {
    mesh_left_thigh_6.position.copy(endpoint_left_thigh_6.midpoint);
    mesh_left_thigh_6.quaternion.copy(endpoint_left_thigh_6.quaternion);
  }
  mesh_left_thigh_6.castShadow = options.castShadow ?? true;
  mesh_left_thigh_6.receiveShadow = options.receiveShadow ?? true;
  mesh_left_thigh_6.userData.sculptComponent = {"id": "left-thigh", "name": "Left trouser thigh", "level": "macro", "role": "leg", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left trouser thigh has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.37, 3.03, 0], "localEnd": [-0.37, 4.779999999999999, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.27, "endRadius": 0.22799999999999998, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.6, "height": 1.75, "depth": 0.64, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.37, 3.03, 0], "rotation": [0, 0, 0], "scale": [0.6, 1.75, 0.64]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.875, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-thigh-tip", "position": [0, 0.875, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser thigh."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-thigh", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_thigh_6.add(mesh_left_thigh_6);
  meshes["left-thigh"] = mesh_left_thigh_6;
  colliders["left-thigh"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser thigh."};
  destructionGroups["left-thigh"] ??= [];
  destructionGroups["left-thigh"].push(node_left_thigh_6);
  const socket_left_thigh_left_thigh_tip_0 = new THREE.Object3D();
  socket_left_thigh_left_thigh_tip_0.name = "left-thigh-tip";
  socket_left_thigh_left_thigh_tip_0.position.set(0.0, 0.875, 0.0);
  socket_left_thigh_left_thigh_tip_0.rotation.set(0, 0, 0);
  socket_left_thigh_left_thigh_tip_0.userData.socket = {"id": "left-thigh-tip", "position": [0, 0.875, 0]};
  node_left_thigh_6.add(socket_left_thigh_left_thigh_tip_0);
  sockets["left-thigh:left-thigh-tip"] = socket_left_thigh_left_thigh_tip_0;

  const attachment_right_thigh_7 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.37, 3.03, 0], "localEnd": [0.37, 4.779999999999999, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.27, "endRadius": 0.22799999999999998, "evidenceRefs": ["full-object"]};
  const endpoint_right_thigh_7 = makeAttachmentEndpoint(attachment_right_thigh_7);
  const node_right_thigh_7 = new THREE.Group();
  node_right_thigh_7.name = "Right trouser thigh__pivot";
  if (endpoint_right_thigh_7) {
    node_right_thigh_7.position.copy(endpoint_right_thigh_7.start);
    node_right_thigh_7.rotation.set(0, 0, 0);
    node_right_thigh_7.scale.set(1, 1, 1);
  } else {
    node_right_thigh_7.position.set(0.37, 3.03, 0.0);
    node_right_thigh_7.rotation.set(0.0, 0.0, 0.0);
    node_right_thigh_7.scale.set(0.6, 1.75, 0.64);
  }
  node_right_thigh_7.userData.sculptComponent = {"id": "right-thigh", "name": "Right trouser thigh", "level": "macro", "role": "leg", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right trouser thigh has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.37, 3.03, 0], "localEnd": [0.37, 4.779999999999999, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.27, "endRadius": 0.22799999999999998, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.6, "height": 1.75, "depth": 0.64, "units": "world", "confidence": 0.92}, "transform": {"position": [0.37, 3.03, 0], "rotation": [0, 0, 0], "scale": [0.6, 1.75, 0.64]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.875, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-thigh-tip", "position": [0, 0.875, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser thigh."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-thigh", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_thigh_7.userData.actionProfile = {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.875, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-thigh-tip", "position": [0, 0.875, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser thigh."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-thigh", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_right_thigh_7);
  nodes["right-thigh"] = node_right_thigh_7;
  const mesh_right_thigh_7Geometry = endpoint_right_thigh_7
    ? new THREE.CylinderGeometry(endpoint_right_thigh_7.endRadius, endpoint_right_thigh_7.baseRadius, endpoint_right_thigh_7.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_right_thigh_7 = new THREE.Mesh(
    mesh_right_thigh_7Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_thigh_7.name = "Right trouser thigh";
  if (endpoint_right_thigh_7) {
    mesh_right_thigh_7.position.copy(endpoint_right_thigh_7.midpoint);
    mesh_right_thigh_7.quaternion.copy(endpoint_right_thigh_7.quaternion);
  }
  mesh_right_thigh_7.castShadow = options.castShadow ?? true;
  mesh_right_thigh_7.receiveShadow = options.receiveShadow ?? true;
  mesh_right_thigh_7.userData.sculptComponent = {"id": "right-thigh", "name": "Right trouser thigh", "level": "macro", "role": "leg", "importance": 1, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right trouser thigh has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.37, 3.03, 0], "localEnd": [0.37, 4.779999999999999, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.27, "endRadius": 0.22799999999999998, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.6, "height": 1.75, "depth": 0.64, "units": "world", "confidence": 0.92}, "transform": {"position": [0.37, 3.03, 0], "rotation": [0, 0, 0], "scale": [0.6, 1.75, 0.64]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.875, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-thigh-tip", "position": [0, 0.875, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser thigh."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-thigh", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_thigh_7.add(mesh_right_thigh_7);
  meshes["right-thigh"] = mesh_right_thigh_7;
  colliders["right-thigh"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.6, 1.75, 0.64], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser thigh."};
  destructionGroups["right-thigh"] ??= [];
  destructionGroups["right-thigh"].push(node_right_thigh_7);
  const socket_right_thigh_right_thigh_tip_0 = new THREE.Object3D();
  socket_right_thigh_right_thigh_tip_0.name = "right-thigh-tip";
  socket_right_thigh_right_thigh_tip_0.position.set(0.0, 0.875, 0.0);
  socket_right_thigh_right_thigh_tip_0.rotation.set(0, 0, 0);
  socket_right_thigh_right_thigh_tip_0.userData.socket = {"id": "right-thigh-tip", "position": [0, 0.875, 0]};
  node_right_thigh_7.add(socket_right_thigh_right_thigh_tip_0);
  sockets["right-thigh:right-thigh-tip"] = socket_right_thigh_right_thigh_tip_0;

  const attachment_vest_back_8 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4.82, -0.39], "localEnd": [0, 6.54, -0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_vest_back_8 = makeAttachmentEndpoint(attachment_vest_back_8);
  const node_vest_back_8 = new THREE.Group();
  node_vest_back_8.name = "Reflective vest back shell__pivot";
  if (endpoint_vest_back_8) {
    node_vest_back_8.position.copy(endpoint_vest_back_8.start);
    node_vest_back_8.rotation.set(0, 0, 0);
    node_vest_back_8.scale.set(1, 1, 1);
  } else {
    node_vest_back_8.position.set(0.0, 4.82, -0.39);
    node_vest_back_8.rotation.set(0.0, 0.0, 0.0);
    node_vest_back_8.scale.set(1.55, 1.72, 0.04);
  }
  node_vest_back_8.userData.sculptComponent = {"id": "vest-back", "name": "Reflective vest back shell", "level": "macro", "role": "shell", "importance": 1, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Reflective vest back shell has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4.82, -0.39], "localEnd": [0, 6.54, -0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.55, "height": 1.72, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4.82, -0.39], "rotation": [0, 0, 0], "scale": [1.55, 1.72, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.86, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-back-tip", "position": [0, 0.86, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.55, 1.72, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Reflective vest back shell."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-back", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_vest_back_8.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.86, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-back-tip", "position": [0, 0.86, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.55, 1.72, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Reflective vest back shell."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-back", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}};
  (nodes["root"] ?? root).add(node_vest_back_8);
  nodes["vest-back"] = node_vest_back_8;
  const mesh_vest_back_8Geometry = endpoint_vest_back_8
    ? new THREE.CylinderGeometry(endpoint_vest_back_8.endRadius, endpoint_vest_back_8.baseRadius, endpoint_vest_back_8.length, 32, 12)
    : new THREE.PlaneGeometry(1, 1, 24, 24);
  const mesh_vest_back_8 = new THREE.Mesh(
    mesh_vest_back_8Geometry,
    materialMap["vest"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_vest_back_8.name = "Reflective vest back shell";
  if (endpoint_vest_back_8) {
    mesh_vest_back_8.position.copy(endpoint_vest_back_8.midpoint);
    mesh_vest_back_8.quaternion.copy(endpoint_vest_back_8.quaternion);
  }
  mesh_vest_back_8.castShadow = options.castShadow ?? true;
  mesh_vest_back_8.receiveShadow = options.receiveShadow ?? true;
  mesh_vest_back_8.userData.sculptComponent = {"id": "vest-back", "name": "Reflective vest back shell", "level": "macro", "role": "shell", "importance": 1, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Reflective vest back shell has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4.82, -0.39], "localEnd": [0, 6.54, -0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.55, "height": 1.72, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4.82, -0.39], "rotation": [0, 0, 0], "scale": [1.55, 1.72, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.86, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-back-tip", "position": [0, 0.86, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.55, 1.72, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Reflective vest back shell."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-back", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_vest_back_8.add(mesh_vest_back_8);
  meshes["vest-back"] = mesh_vest_back_8;
  colliders["vest-back"] = {"type": "box", "offset": [0, 0, 0], "scale": [1.55, 1.72, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Reflective vest back shell."};
  destructionGroups["vest-back"] ??= [];
  destructionGroups["vest-back"].push(node_vest_back_8);
  const socket_vest_back_vest_back_tip_0 = new THREE.Object3D();
  socket_vest_back_vest_back_tip_0.name = "vest-back-tip";
  socket_vest_back_vest_back_tip_0.position.set(0.0, 0.86, 0.0);
  socket_vest_back_vest_back_tip_0.rotation.set(0, 0, 0);
  socket_vest_back_vest_back_tip_0.userData.socket = {"id": "vest-back-tip", "position": [0, 0.86, 0]};
  node_vest_back_8.add(socket_vest_back_vest_back_tip_0);
  sockets["vest-back:vest-back-tip"] = socket_vest_back_vest_back_tip_0;

  const attachment_neck_9 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.62, 0], "localEnd": [0, 6.08, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.171, "endRadius": 0.1444, "evidenceRefs": ["full-object"]};
  const endpoint_neck_9 = makeAttachmentEndpoint(attachment_neck_9);
  const node_neck_9 = new THREE.Group();
  node_neck_9.name = "Neck__pivot";
  if (endpoint_neck_9) {
    node_neck_9.position.copy(endpoint_neck_9.start);
    node_neck_9.rotation.set(0, 0, 0);
    node_neck_9.scale.set(1, 1, 1);
  } else {
    node_neck_9.position.set(0.0, 5.62, 0.0);
    node_neck_9.rotation.set(0.0, 0.0, 0.0);
    node_neck_9.scale.set(0.38, 0.46, 0.38);
  }
  node_neck_9.userData.sculptComponent = {"id": "neck", "name": "Neck", "level": "meso", "role": "support", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Neck has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.62, 0], "localEnd": [0, 6.08, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.171, "endRadius": 0.1444, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.38, "height": 0.46, "depth": 0.38, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 5.62, 0], "rotation": [0, 0, 0], "scale": [0.38, 0.46, 0.38]}, "actionProfile": {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.23, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "neck-tip", "position": [0, 0.23, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.46, 0.38], "isTrigger": false, "notes": "Simplified gameplay collider for Neck."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "neck", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_neck_9.userData.actionProfile = {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.23, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "neck-tip", "position": [0, 0.23, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.46, 0.38], "isTrigger": false, "notes": "Simplified gameplay collider for Neck."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "neck", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_neck_9);
  nodes["neck"] = node_neck_9;
  const mesh_neck_9Geometry = endpoint_neck_9
    ? new THREE.CylinderGeometry(endpoint_neck_9.endRadius, endpoint_neck_9.baseRadius, endpoint_neck_9.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  const mesh_neck_9 = new THREE.Mesh(
    mesh_neck_9Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_neck_9.name = "Neck";
  if (endpoint_neck_9) {
    mesh_neck_9.position.copy(endpoint_neck_9.midpoint);
    mesh_neck_9.quaternion.copy(endpoint_neck_9.quaternion);
  }
  mesh_neck_9.castShadow = options.castShadow ?? true;
  mesh_neck_9.receiveShadow = options.receiveShadow ?? true;
  mesh_neck_9.userData.sculptComponent = {"id": "neck", "name": "Neck", "level": "meso", "role": "support", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Neck has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.62, 0], "localEnd": [0, 6.08, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.171, "endRadius": 0.1444, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.38, "height": 0.46, "depth": 0.38, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 5.62, 0], "rotation": [0, 0, 0], "scale": [0.38, 0.46, 0.38]}, "actionProfile": {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.23, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "neck-tip", "position": [0, 0.23, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.46, 0.38], "isTrigger": false, "notes": "Simplified gameplay collider for Neck."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "neck", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_neck_9.add(mesh_neck_9);
  meshes["neck"] = mesh_neck_9;
  colliders["neck"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.46, 0.38], "isTrigger": false, "notes": "Simplified gameplay collider for Neck."};
  destructionGroups["neck"] ??= [];
  destructionGroups["neck"].push(node_neck_9);
  const socket_neck_neck_tip_0 = new THREE.Object3D();
  socket_neck_neck_tip_0.name = "neck-tip";
  socket_neck_neck_tip_0.position.set(0.0, 0.23, 0.0);
  socket_neck_neck_tip_0.rotation.set(0, 0, 0);
  socket_neck_neck_tip_0.userData.socket = {"id": "neck-tip", "position": [0, 0.23, 0]};
  node_neck_9.add(socket_neck_neck_tip_0);
  sockets["neck:neck-tip"] = socket_neck_neck_tip_0;

  const attachment_hair_cap_10 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.37, -0.08], "localEnd": [0, 7.19, -0.08], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.396, "endRadius": 0.33440000000000003, "evidenceRefs": ["full-object"]};
  const endpoint_hair_cap_10 = makeAttachmentEndpoint(attachment_hair_cap_10);
  const node_hair_cap_10 = new THREE.Group();
  node_hair_cap_10.name = "Hair cap under helmet__pivot";
  if (endpoint_hair_cap_10) {
    node_hair_cap_10.position.copy(endpoint_hair_cap_10.start);
    node_hair_cap_10.rotation.set(0, 0, 0);
    node_hair_cap_10.scale.set(1, 1, 1);
  } else {
    node_hair_cap_10.position.set(0.0, 6.37, -0.08);
    node_hair_cap_10.rotation.set(0.0, 0.0, 0.0);
    node_hair_cap_10.scale.set(0.94, 0.82, 0.88);
  }
  node_hair_cap_10.userData.sculptComponent = {"id": "hair-cap", "name": "Hair cap under helmet", "level": "meso", "role": "hair", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Hair cap under helmet has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.37, -0.08], "localEnd": [0, 7.19, -0.08], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.396, "endRadius": 0.33440000000000003, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.94, "height": 0.82, "depth": 0.88, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.37, -0.08], "rotation": [0, 0, 0], "scale": [0.94, 0.82, 0.88]}, "actionProfile": {"animationRole": "hair", "pivot": {"mode": "joint-root", "localPosition": [0, -0.41, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "hair-cap-tip", "position": [0, 0.41, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.94, 0.82, 0.88], "isTrigger": false, "notes": "Simplified gameplay collider for Hair cap under helmet."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "hair-cap", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_hair_cap_10.userData.actionProfile = {"animationRole": "hair", "pivot": {"mode": "joint-root", "localPosition": [0, -0.41, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "hair-cap-tip", "position": [0, 0.41, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.94, 0.82, 0.88], "isTrigger": false, "notes": "Simplified gameplay collider for Hair cap under helmet."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "hair-cap", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}};
  (nodes["root"] ?? root).add(node_hair_cap_10);
  nodes["hair-cap"] = node_hair_cap_10;
  const mesh_hair_cap_10Geometry = endpoint_hair_cap_10
    ? new THREE.CylinderGeometry(endpoint_hair_cap_10.endRadius, endpoint_hair_cap_10.baseRadius, endpoint_hair_cap_10.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_hair_cap_10 = new THREE.Mesh(
    mesh_hair_cap_10Geometry,
    materialMap["hair"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_hair_cap_10.name = "Hair cap under helmet";
  if (endpoint_hair_cap_10) {
    mesh_hair_cap_10.position.copy(endpoint_hair_cap_10.midpoint);
    mesh_hair_cap_10.quaternion.copy(endpoint_hair_cap_10.quaternion);
  }
  mesh_hair_cap_10.castShadow = options.castShadow ?? true;
  mesh_hair_cap_10.receiveShadow = options.receiveShadow ?? true;
  mesh_hair_cap_10.userData.sculptComponent = {"id": "hair-cap", "name": "Hair cap under helmet", "level": "meso", "role": "hair", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Hair cap under helmet has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.37, -0.08], "localEnd": [0, 7.19, -0.08], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.396, "endRadius": 0.33440000000000003, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.94, "height": 0.82, "depth": 0.88, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.37, -0.08], "rotation": [0, 0, 0], "scale": [0.94, 0.82, 0.88]}, "actionProfile": {"animationRole": "hair", "pivot": {"mode": "joint-root", "localPosition": [0, -0.41, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "hair-cap-tip", "position": [0, 0.41, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.94, 0.82, 0.88], "isTrigger": false, "notes": "Simplified gameplay collider for Hair cap under helmet."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "hair-cap", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_hair_cap_10.add(mesh_hair_cap_10);
  meshes["hair-cap"] = mesh_hair_cap_10;
  colliders["hair-cap"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.94, 0.82, 0.88], "isTrigger": false, "notes": "Simplified gameplay collider for Hair cap under helmet."};
  destructionGroups["hair-cap"] ??= [];
  destructionGroups["hair-cap"].push(node_hair_cap_10);
  const socket_hair_cap_hair_cap_tip_0 = new THREE.Object3D();
  socket_hair_cap_hair_cap_tip_0.name = "hair-cap-tip";
  socket_hair_cap_hair_cap_tip_0.position.set(0.0, 0.41, 0.0);
  socket_hair_cap_hair_cap_tip_0.rotation.set(0, 0, 0);
  socket_hair_cap_hair_cap_tip_0.userData.socket = {"id": "hair-cap-tip", "position": [0, 0.41, 0]};
  node_hair_cap_10.add(socket_hair_cap_hair_cap_tip_0);
  sockets["hair-cap:hair-cap-tip"] = socket_hair_cap_hair_cap_tip_0;

  const attachment_left_ear_11 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.49, 6.2, 0], "localEnd": [-0.49, 6.48, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.0495, "endRadius": 0.041800000000000004, "evidenceRefs": ["full-object"]};
  const endpoint_left_ear_11 = makeAttachmentEndpoint(attachment_left_ear_11);
  const node_left_ear_11 = new THREE.Group();
  node_left_ear_11.name = "Left ear__pivot";
  if (endpoint_left_ear_11) {
    node_left_ear_11.position.copy(endpoint_left_ear_11.start);
    node_left_ear_11.rotation.set(0, 0, 0);
    node_left_ear_11.scale.set(1, 1, 1);
  } else {
    node_left_ear_11.position.set(-0.49, 6.2, 0.0);
    node_left_ear_11.rotation.set(0.0, 0.0, 0.0);
    node_left_ear_11.scale.set(0.13, 0.28, 0.11);
  }
  node_left_ear_11.userData.sculptComponent = {"id": "left-ear", "name": "Left ear", "level": "meso", "role": "detail", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Left ear has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.49, 6.2, 0], "localEnd": [-0.49, 6.48, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.0495, "endRadius": 0.041800000000000004, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.13, "height": 0.28, "depth": 0.11, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.49, 6.2, 0], "rotation": [0, 0, 0], "scale": [0.13, 0.28, 0.11]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-ear-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Left ear."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-ear", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_ear_11.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-ear-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Left ear."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-ear", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_left_ear_11);
  nodes["left-ear"] = node_left_ear_11;
  const mesh_left_ear_11Geometry = endpoint_left_ear_11
    ? new THREE.CylinderGeometry(endpoint_left_ear_11.endRadius, endpoint_left_ear_11.baseRadius, endpoint_left_ear_11.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_left_ear_11 = new THREE.Mesh(
    mesh_left_ear_11Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_ear_11.name = "Left ear";
  if (endpoint_left_ear_11) {
    mesh_left_ear_11.position.copy(endpoint_left_ear_11.midpoint);
    mesh_left_ear_11.quaternion.copy(endpoint_left_ear_11.quaternion);
  }
  mesh_left_ear_11.castShadow = options.castShadow ?? true;
  mesh_left_ear_11.receiveShadow = options.receiveShadow ?? true;
  mesh_left_ear_11.userData.sculptComponent = {"id": "left-ear", "name": "Left ear", "level": "meso", "role": "detail", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Left ear has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.49, 6.2, 0], "localEnd": [-0.49, 6.48, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.0495, "endRadius": 0.041800000000000004, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.13, "height": 0.28, "depth": 0.11, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.49, 6.2, 0], "rotation": [0, 0, 0], "scale": [0.13, 0.28, 0.11]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-ear-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Left ear."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-ear", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_ear_11.add(mesh_left_ear_11);
  meshes["left-ear"] = mesh_left_ear_11;
  colliders["left-ear"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Left ear."};
  destructionGroups["left-ear"] ??= [];
  destructionGroups["left-ear"].push(node_left_ear_11);
  const socket_left_ear_left_ear_tip_0 = new THREE.Object3D();
  socket_left_ear_left_ear_tip_0.name = "left-ear-tip";
  socket_left_ear_left_ear_tip_0.position.set(0.0, 0.14, 0.0);
  socket_left_ear_left_ear_tip_0.rotation.set(0, 0, 0);
  socket_left_ear_left_ear_tip_0.userData.socket = {"id": "left-ear-tip", "position": [0, 0.14, 0]};
  node_left_ear_11.add(socket_left_ear_left_ear_tip_0);
  sockets["left-ear:left-ear-tip"] = socket_left_ear_left_ear_tip_0;

  const attachment_right_ear_12 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.49, 6.2, 0], "localEnd": [0.49, 6.48, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.0495, "endRadius": 0.041800000000000004, "evidenceRefs": ["full-object"]};
  const endpoint_right_ear_12 = makeAttachmentEndpoint(attachment_right_ear_12);
  const node_right_ear_12 = new THREE.Group();
  node_right_ear_12.name = "Right ear__pivot";
  if (endpoint_right_ear_12) {
    node_right_ear_12.position.copy(endpoint_right_ear_12.start);
    node_right_ear_12.rotation.set(0, 0, 0);
    node_right_ear_12.scale.set(1, 1, 1);
  } else {
    node_right_ear_12.position.set(0.49, 6.2, 0.0);
    node_right_ear_12.rotation.set(0.0, 0.0, 0.0);
    node_right_ear_12.scale.set(0.13, 0.28, 0.11);
  }
  node_right_ear_12.userData.sculptComponent = {"id": "right-ear", "name": "Right ear", "level": "meso", "role": "detail", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Right ear has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.49, 6.2, 0], "localEnd": [0.49, 6.48, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.0495, "endRadius": 0.041800000000000004, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.13, "height": 0.28, "depth": 0.11, "units": "world", "confidence": 0.92}, "transform": {"position": [0.49, 6.2, 0], "rotation": [0, 0, 0], "scale": [0.13, 0.28, 0.11]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-ear-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Right ear."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-ear", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_ear_12.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-ear-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Right ear."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-ear", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_right_ear_12);
  nodes["right-ear"] = node_right_ear_12;
  const mesh_right_ear_12Geometry = endpoint_right_ear_12
    ? new THREE.CylinderGeometry(endpoint_right_ear_12.endRadius, endpoint_right_ear_12.baseRadius, endpoint_right_ear_12.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_right_ear_12 = new THREE.Mesh(
    mesh_right_ear_12Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_ear_12.name = "Right ear";
  if (endpoint_right_ear_12) {
    mesh_right_ear_12.position.copy(endpoint_right_ear_12.midpoint);
    mesh_right_ear_12.quaternion.copy(endpoint_right_ear_12.quaternion);
  }
  mesh_right_ear_12.castShadow = options.castShadow ?? true;
  mesh_right_ear_12.receiveShadow = options.receiveShadow ?? true;
  mesh_right_ear_12.userData.sculptComponent = {"id": "right-ear", "name": "Right ear", "level": "meso", "role": "detail", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Right ear has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.49, 6.2, 0], "localEnd": [0.49, 6.48, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.0495, "endRadius": 0.041800000000000004, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.13, "height": 0.28, "depth": 0.11, "units": "world", "confidence": 0.92}, "transform": {"position": [0.49, 6.2, 0], "rotation": [0, 0, 0], "scale": [0.13, 0.28, 0.11]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-ear-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Right ear."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-ear", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_ear_12.add(mesh_right_ear_12);
  meshes["right-ear"] = mesh_right_ear_12;
  colliders["right-ear"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.13, 0.28, 0.11], "isTrigger": false, "notes": "Simplified gameplay collider for Right ear."};
  destructionGroups["right-ear"] ??= [];
  destructionGroups["right-ear"].push(node_right_ear_12);
  const socket_right_ear_right_ear_tip_0 = new THREE.Object3D();
  socket_right_ear_right_ear_tip_0.name = "right-ear-tip";
  socket_right_ear_right_ear_tip_0.position.set(0.0, 0.14, 0.0);
  socket_right_ear_right_ear_tip_0.rotation.set(0, 0, 0);
  socket_right_ear_right_ear_tip_0.userData.socket = {"id": "right-ear-tip", "position": [0, 0.14, 0]};
  node_right_ear_12.add(socket_right_ear_right_ear_tip_0);
  sockets["right-ear:right-ear-tip"] = socket_right_ear_right_ear_tip_0;

  const attachment_helmet_shell_13 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.72, 0], "localEnd": [0, 7.4399999999999995, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.459, "endRadius": 0.3876, "evidenceRefs": ["full-object"]};
  const endpoint_helmet_shell_13 = makeAttachmentEndpoint(attachment_helmet_shell_13);
  const node_helmet_shell_13 = new THREE.Group();
  node_helmet_shell_13.name = "Yellow hard-hat crown__pivot";
  if (endpoint_helmet_shell_13) {
    node_helmet_shell_13.position.copy(endpoint_helmet_shell_13.start);
    node_helmet_shell_13.rotation.set(0, 0, 0);
    node_helmet_shell_13.scale.set(1, 1, 1);
  } else {
    node_helmet_shell_13.position.set(0.0, 6.72, 0.0);
    node_helmet_shell_13.rotation.set(0.0, 0.0, 0.0);
    node_helmet_shell_13.scale.set(1.08, 0.72, 1.02);
  }
  node_helmet_shell_13.userData.sculptComponent = {"id": "helmet-shell", "name": "Yellow hard-hat crown", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Yellow hard-hat crown has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.72, 0], "localEnd": [0, 7.4399999999999995, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.459, "endRadius": 0.3876, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.08, "height": 0.72, "depth": 1.02, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.72, 0], "rotation": [0, 0, 0], "scale": [1.08, 0.72, 1.02]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.36, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "helmet-shell-tip", "position": [0, 0.36, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.08, 0.72, 1.02], "isTrigger": false, "notes": "Simplified gameplay collider for Yellow hard-hat crown."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "helmet-shell", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "helmet-ribs", "type": "ridge", "description": "Five raised crown ribs", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "contact-edge wear", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_helmet_shell_13.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.36, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "helmet-shell-tip", "position": [0, 0.36, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.08, 0.72, 1.02], "isTrigger": false, "notes": "Simplified gameplay collider for Yellow hard-hat crown."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "helmet-shell", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}};
  (nodes["root"] ?? root).add(node_helmet_shell_13);
  nodes["helmet-shell"] = node_helmet_shell_13;
  const mesh_helmet_shell_13Geometry = endpoint_helmet_shell_13
    ? new THREE.CylinderGeometry(endpoint_helmet_shell_13.endRadius, endpoint_helmet_shell_13.baseRadius, endpoint_helmet_shell_13.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_helmet_shell_13 = new THREE.Mesh(
    mesh_helmet_shell_13Geometry,
    materialMap["vest"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_helmet_shell_13.name = "Yellow hard-hat crown";
  if (endpoint_helmet_shell_13) {
    mesh_helmet_shell_13.position.copy(endpoint_helmet_shell_13.midpoint);
    mesh_helmet_shell_13.quaternion.copy(endpoint_helmet_shell_13.quaternion);
  }
  mesh_helmet_shell_13.castShadow = options.castShadow ?? true;
  mesh_helmet_shell_13.receiveShadow = options.receiveShadow ?? true;
  mesh_helmet_shell_13.userData.sculptComponent = {"id": "helmet-shell", "name": "Yellow hard-hat crown", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Yellow hard-hat crown has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.72, 0], "localEnd": [0, 7.4399999999999995, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.459, "endRadius": 0.3876, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.08, "height": 0.72, "depth": 1.02, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.72, 0], "rotation": [0, 0, 0], "scale": [1.08, 0.72, 1.02]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.36, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "helmet-shell-tip", "position": [0, 0.36, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.08, 0.72, 1.02], "isTrigger": false, "notes": "Simplified gameplay collider for Yellow hard-hat crown."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "helmet-shell", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "helmet-ribs", "type": "ridge", "description": "Five raised crown ribs", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "contact-edge wear", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_helmet_shell_13.add(mesh_helmet_shell_13);
  meshes["helmet-shell"] = mesh_helmet_shell_13;
  colliders["helmet-shell"] = {"type": "box", "offset": [0, 0, 0], "scale": [1.08, 0.72, 1.02], "isTrigger": false, "notes": "Simplified gameplay collider for Yellow hard-hat crown."};
  destructionGroups["helmet-shell"] ??= [];
  destructionGroups["helmet-shell"].push(node_helmet_shell_13);
  const socket_helmet_shell_helmet_shell_tip_0 = new THREE.Object3D();
  socket_helmet_shell_helmet_shell_tip_0.name = "helmet-shell-tip";
  socket_helmet_shell_helmet_shell_tip_0.position.set(0.0, 0.36, 0.0);
  socket_helmet_shell_helmet_shell_tip_0.rotation.set(0, 0, 0);
  socket_helmet_shell_helmet_shell_tip_0.userData.socket = {"id": "helmet-shell-tip", "position": [0, 0.36, 0]};
  node_helmet_shell_13.add(socket_helmet_shell_helmet_shell_tip_0);
  sockets["helmet-shell:helmet-shell-tip"] = socket_helmet_shell_helmet_shell_tip_0;

  const attachment_helmet_brim_14 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.45, 0.08], "localEnd": [0, 6.57, 0.08], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.5040000000000001, "endRadius": 0.42560000000000003, "evidenceRefs": ["full-object"]};
  const endpoint_helmet_brim_14 = makeAttachmentEndpoint(attachment_helmet_brim_14);
  const node_helmet_brim_14 = new THREE.Group();
  node_helmet_brim_14.name = "Hard-hat projecting brim__pivot";
  if (endpoint_helmet_brim_14) {
    node_helmet_brim_14.position.copy(endpoint_helmet_brim_14.start);
    node_helmet_brim_14.rotation.set(0, 0, 0);
    node_helmet_brim_14.scale.set(1, 1, 1);
  } else {
    node_helmet_brim_14.position.set(0.0, 6.45, 0.08);
    node_helmet_brim_14.rotation.set(0.0, 0.0, 0.0);
    node_helmet_brim_14.scale.set(1.18, 0.12, 1.12);
  }
  node_helmet_brim_14.userData.sculptComponent = {"id": "helmet-brim", "name": "Hard-hat projecting brim", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Hard-hat projecting brim has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.45, 0.08], "localEnd": [0, 6.57, 0.08], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.5040000000000001, "endRadius": 0.42560000000000003, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.18, "height": 0.12, "depth": 1.12, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.45, 0.08], "rotation": [0, 0, 0], "scale": [1.18, 0.12, 1.12]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.06, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "helmet-brim-tip", "position": [0, 0.06, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.18, 0.12, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Hard-hat projecting brim."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "helmet-brim", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "helmet-brim-bevel", "type": "bevel", "description": "Single-segment low-poly bevel around brim", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_helmet_brim_14.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.06, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "helmet-brim-tip", "position": [0, 0.06, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.18, 0.12, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Hard-hat projecting brim."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "helmet-brim", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}};
  (nodes["root"] ?? root).add(node_helmet_brim_14);
  nodes["helmet-brim"] = node_helmet_brim_14;
  const mesh_helmet_brim_14Geometry = endpoint_helmet_brim_14
    ? new THREE.CylinderGeometry(endpoint_helmet_brim_14.endRadius, endpoint_helmet_brim_14.baseRadius, endpoint_helmet_brim_14.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  const mesh_helmet_brim_14 = new THREE.Mesh(
    mesh_helmet_brim_14Geometry,
    materialMap["vest"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_helmet_brim_14.name = "Hard-hat projecting brim";
  if (endpoint_helmet_brim_14) {
    mesh_helmet_brim_14.position.copy(endpoint_helmet_brim_14.midpoint);
    mesh_helmet_brim_14.quaternion.copy(endpoint_helmet_brim_14.quaternion);
  }
  mesh_helmet_brim_14.castShadow = options.castShadow ?? true;
  mesh_helmet_brim_14.receiveShadow = options.receiveShadow ?? true;
  mesh_helmet_brim_14.userData.sculptComponent = {"id": "helmet-brim", "name": "Hard-hat projecting brim", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Hard-hat projecting brim has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.45, 0.08], "localEnd": [0, 6.57, 0.08], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.5040000000000001, "endRadius": 0.42560000000000003, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.18, "height": 0.12, "depth": 1.12, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.45, 0.08], "rotation": [0, 0, 0], "scale": [1.18, 0.12, 1.12]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.06, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "helmet-brim-tip", "position": [0, 0.06, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.18, 0.12, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Hard-hat projecting brim."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "helmet-brim", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "helmet-brim-bevel", "type": "bevel", "description": "Single-segment low-poly bevel around brim", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_helmet_brim_14.add(mesh_helmet_brim_14);
  meshes["helmet-brim"] = mesh_helmet_brim_14;
  colliders["helmet-brim"] = {"type": "box", "offset": [0, 0, 0], "scale": [1.18, 0.12, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Hard-hat projecting brim."};
  destructionGroups["helmet-brim"] ??= [];
  destructionGroups["helmet-brim"].push(node_helmet_brim_14);
  const socket_helmet_brim_helmet_brim_tip_0 = new THREE.Object3D();
  socket_helmet_brim_helmet_brim_tip_0.name = "helmet-brim-tip";
  socket_helmet_brim_helmet_brim_tip_0.position.set(0.0, 0.06, 0.0);
  socket_helmet_brim_helmet_brim_tip_0.rotation.set(0, 0, 0);
  socket_helmet_brim_helmet_brim_tip_0.userData.socket = {"id": "helmet-brim-tip", "position": [0, 0.06, 0]};
  node_helmet_brim_14.add(socket_helmet_brim_helmet_brim_tip_0);
  sockets["helmet-brim:helmet-brim-tip"] = socket_helmet_brim_helmet_brim_tip_0;

  const attachment_ponytail_15 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.82, -0.54], "localEnd": [0, 7, -0.54], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.18000000000000002, "endRadius": 0.15200000000000002, "evidenceRefs": ["full-object"]};
  const endpoint_ponytail_15 = makeAttachmentEndpoint(attachment_ponytail_15);
  const node_ponytail_15 = new THREE.Group();
  node_ponytail_15.name = "Layered low ponytail__pivot";
  if (endpoint_ponytail_15) {
    node_ponytail_15.position.copy(endpoint_ponytail_15.start);
    node_ponytail_15.rotation.set(0, 0, 0);
    node_ponytail_15.scale.set(1, 1, 1);
  } else {
    node_ponytail_15.position.set(0.0, 5.82, -0.54);
    node_ponytail_15.rotation.set(0.0, 0.0, 0.0);
    node_ponytail_15.scale.set(0.42, 1.18, 0.4);
  }
  node_ponytail_15.userData.sculptComponent = {"id": "ponytail", "name": "Layered low ponytail", "level": "meso", "role": "tail", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Layered low ponytail has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.82, -0.54], "localEnd": [0, 7, -0.54], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.18000000000000002, "endRadius": 0.15200000000000002, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.42, "height": 1.18, "depth": 0.4, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 5.82, -0.54], "rotation": [0, 0, 0], "scale": [0.42, 1.18, 0.4]}, "actionProfile": {"animationRole": "tail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.59, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "ponytail-tip", "position": [0, 0.59, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.18, 0.4], "isTrigger": false, "notes": "Simplified gameplay collider for Layered low ponytail."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "ponytail", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "ponytail-clumps", "type": "ridge", "description": "Three overlapping tapered hair clumps", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_ponytail_15.userData.actionProfile = {"animationRole": "tail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.59, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "ponytail-tip", "position": [0, 0.59, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.18, 0.4], "isTrigger": false, "notes": "Simplified gameplay collider for Layered low ponytail."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "ponytail", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}};
  (nodes["root"] ?? root).add(node_ponytail_15);
  nodes["ponytail"] = node_ponytail_15;
  const mesh_ponytail_15Geometry = endpoint_ponytail_15
    ? new THREE.CylinderGeometry(endpoint_ponytail_15.endRadius, endpoint_ponytail_15.baseRadius, endpoint_ponytail_15.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_ponytail_15 = new THREE.Mesh(
    mesh_ponytail_15Geometry,
    materialMap["hair"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_ponytail_15.name = "Layered low ponytail";
  if (endpoint_ponytail_15) {
    mesh_ponytail_15.position.copy(endpoint_ponytail_15.midpoint);
    mesh_ponytail_15.quaternion.copy(endpoint_ponytail_15.quaternion);
  }
  mesh_ponytail_15.castShadow = options.castShadow ?? true;
  mesh_ponytail_15.receiveShadow = options.receiveShadow ?? true;
  mesh_ponytail_15.userData.sculptComponent = {"id": "ponytail", "name": "Layered low ponytail", "level": "meso", "role": "tail", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Layered low ponytail has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.82, -0.54], "localEnd": [0, 7, -0.54], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.18000000000000002, "endRadius": 0.15200000000000002, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.42, "height": 1.18, "depth": 0.4, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 5.82, -0.54], "rotation": [0, 0, 0], "scale": [0.42, 1.18, 0.4]}, "actionProfile": {"animationRole": "tail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.59, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "ponytail-tip", "position": [0, 0.59, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.18, 0.4], "isTrigger": false, "notes": "Simplified gameplay collider for Layered low ponytail."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "ponytail", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "ponytail-clumps", "type": "ridge", "description": "Three overlapping tapered hair clumps", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_ponytail_15.add(mesh_ponytail_15);
  meshes["ponytail"] = mesh_ponytail_15;
  colliders["ponytail"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.42, 1.18, 0.4], "isTrigger": false, "notes": "Simplified gameplay collider for Layered low ponytail."};
  destructionGroups["ponytail"] ??= [];
  destructionGroups["ponytail"].push(node_ponytail_15);
  const socket_ponytail_ponytail_tip_0 = new THREE.Object3D();
  socket_ponytail_ponytail_tip_0.name = "ponytail-tip";
  socket_ponytail_ponytail_tip_0.position.set(0.0, 0.59, 0.0);
  socket_ponytail_ponytail_tip_0.rotation.set(0, 0, 0);
  socket_ponytail_ponytail_tip_0.userData.socket = {"id": "ponytail-tip", "position": [0, 0.59, 0]};
  node_ponytail_15.add(socket_ponytail_ponytail_tip_0);
  sockets["ponytail:ponytail-tip"] = socket_ponytail_ponytail_tip_0;

  const attachment_vest_left_16 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.4, 4.82, 0.39], "localEnd": [-0.4, 6.5, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_vest_left_16 = makeAttachmentEndpoint(attachment_vest_left_16);
  const node_vest_left_16 = new THREE.Group();
  node_vest_left_16.name = "Left fluorescent vest panel__pivot";
  if (endpoint_vest_left_16) {
    node_vest_left_16.position.copy(endpoint_vest_left_16.start);
    node_vest_left_16.rotation.set(0, 0, 0);
    node_vest_left_16.scale.set(1, 1, 1);
  } else {
    node_vest_left_16.position.set(-0.4, 4.82, 0.39);
    node_vest_left_16.rotation.set(0.0, 0.0, 0.0);
    node_vest_left_16.scale.set(0.68, 1.68, 0.04);
  }
  node_vest_left_16.userData.sculptComponent = {"id": "vest-left", "name": "Left fluorescent vest panel", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Left fluorescent vest panel has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.4, 4.82, 0.39], "localEnd": [-0.4, 6.5, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 1.68, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.4, 4.82, 0.39], "rotation": [0, 0, 0], "scale": [0.68, 1.68, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.84, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-left-tip", "position": [0, 0.84, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left fluorescent vest panel."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "vest-front-opening", "type": "seam", "description": "Open center split between vest panels", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_vest_left_16.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.84, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-left-tip", "position": [0, 0.84, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left fluorescent vest panel."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}};
  (nodes["root"] ?? root).add(node_vest_left_16);
  nodes["vest-left"] = node_vest_left_16;
  const mesh_vest_left_16Geometry = endpoint_vest_left_16
    ? new THREE.CylinderGeometry(endpoint_vest_left_16.endRadius, endpoint_vest_left_16.baseRadius, endpoint_vest_left_16.length, 32, 12)
    : new THREE.PlaneGeometry(1, 1, 24, 24);
  const mesh_vest_left_16 = new THREE.Mesh(
    mesh_vest_left_16Geometry,
    materialMap["vest"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_vest_left_16.name = "Left fluorescent vest panel";
  if (endpoint_vest_left_16) {
    mesh_vest_left_16.position.copy(endpoint_vest_left_16.midpoint);
    mesh_vest_left_16.quaternion.copy(endpoint_vest_left_16.quaternion);
  }
  mesh_vest_left_16.castShadow = options.castShadow ?? true;
  mesh_vest_left_16.receiveShadow = options.receiveShadow ?? true;
  mesh_vest_left_16.userData.sculptComponent = {"id": "vest-left", "name": "Left fluorescent vest panel", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Left fluorescent vest panel has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.4, 4.82, 0.39], "localEnd": [-0.4, 6.5, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 1.68, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.4, 4.82, 0.39], "rotation": [0, 0, 0], "scale": [0.68, 1.68, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.84, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-left-tip", "position": [0, 0.84, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left fluorescent vest panel."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "vest-front-opening", "type": "seam", "description": "Open center split between vest panels", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_vest_left_16.add(mesh_vest_left_16);
  meshes["vest-left"] = mesh_vest_left_16;
  colliders["vest-left"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left fluorescent vest panel."};
  destructionGroups["vest-left"] ??= [];
  destructionGroups["vest-left"].push(node_vest_left_16);
  const socket_vest_left_vest_left_tip_0 = new THREE.Object3D();
  socket_vest_left_vest_left_tip_0.name = "vest-left-tip";
  socket_vest_left_vest_left_tip_0.position.set(0.0, 0.84, 0.0);
  socket_vest_left_vest_left_tip_0.rotation.set(0, 0, 0);
  socket_vest_left_vest_left_tip_0.userData.socket = {"id": "vest-left-tip", "position": [0, 0.84, 0]};
  node_vest_left_16.add(socket_vest_left_vest_left_tip_0);
  sockets["vest-left:vest-left-tip"] = socket_vest_left_vest_left_tip_0;

  const attachment_vest_right_17 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.4, 4.82, 0.39], "localEnd": [0.4, 6.5, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_vest_right_17 = makeAttachmentEndpoint(attachment_vest_right_17);
  const node_vest_right_17 = new THREE.Group();
  node_vest_right_17.name = "Right fluorescent vest panel__pivot";
  if (endpoint_vest_right_17) {
    node_vest_right_17.position.copy(endpoint_vest_right_17.start);
    node_vest_right_17.rotation.set(0, 0, 0);
    node_vest_right_17.scale.set(1, 1, 1);
  } else {
    node_vest_right_17.position.set(0.4, 4.82, 0.39);
    node_vest_right_17.rotation.set(0.0, 0.0, 0.0);
    node_vest_right_17.scale.set(0.68, 1.68, 0.04);
  }
  node_vest_right_17.userData.sculptComponent = {"id": "vest-right", "name": "Right fluorescent vest panel", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Right fluorescent vest panel has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.4, 4.82, 0.39], "localEnd": [0.4, 6.5, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 1.68, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0.4, 4.82, 0.39], "rotation": [0, 0, 0], "scale": [0.68, 1.68, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.84, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-right-tip", "position": [0, 0.84, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right fluorescent vest panel."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_vest_right_17.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.84, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-right-tip", "position": [0, 0.84, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right fluorescent vest panel."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}};
  (nodes["root"] ?? root).add(node_vest_right_17);
  nodes["vest-right"] = node_vest_right_17;
  const mesh_vest_right_17Geometry = endpoint_vest_right_17
    ? new THREE.CylinderGeometry(endpoint_vest_right_17.endRadius, endpoint_vest_right_17.baseRadius, endpoint_vest_right_17.length, 32, 12)
    : new THREE.PlaneGeometry(1, 1, 24, 24);
  const mesh_vest_right_17 = new THREE.Mesh(
    mesh_vest_right_17Geometry,
    materialMap["vest"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_vest_right_17.name = "Right fluorescent vest panel";
  if (endpoint_vest_right_17) {
    mesh_vest_right_17.position.copy(endpoint_vest_right_17.midpoint);
    mesh_vest_right_17.quaternion.copy(endpoint_vest_right_17.quaternion);
  }
  mesh_vest_right_17.castShadow = options.castShadow ?? true;
  mesh_vest_right_17.receiveShadow = options.receiveShadow ?? true;
  mesh_vest_right_17.userData.sculptComponent = {"id": "vest-right", "name": "Right fluorescent vest panel", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Right fluorescent vest panel has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.4, 4.82, 0.39], "localEnd": [0.4, 6.5, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 1.68, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0.4, 4.82, 0.39], "rotation": [0, 0, 0], "scale": [0.68, 1.68, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.84, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "vest-right-tip", "position": [0, 0.84, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right fluorescent vest panel."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "vest-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "vest"}}, "material": "vest", "materialLayers": ["vest"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(214, 238, 46, 1)", "secondaryAlbedo": "rgba(175, 195, 38, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(175, 195, 38, 1)"}, {"at": 1, "color": "rgba(214, 238, 46, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_vest_right_17.add(mesh_vest_right_17);
  meshes["vest-right"] = mesh_vest_right_17;
  colliders["vest-right"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 1.68, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right fluorescent vest panel."};
  destructionGroups["vest-right"] ??= [];
  destructionGroups["vest-right"].push(node_vest_right_17);
  const socket_vest_right_vest_right_tip_0 = new THREE.Object3D();
  socket_vest_right_vest_right_tip_0.name = "vest-right-tip";
  socket_vest_right_vest_right_tip_0.position.set(0.0, 0.84, 0.0);
  socket_vest_right_vest_right_tip_0.rotation.set(0, 0, 0);
  socket_vest_right_vest_right_tip_0.userData.socket = {"id": "vest-right-tip", "position": [0, 0.84, 0]};
  node_vest_right_17.add(socket_vest_right_vest_right_tip_0);
  sockets["vest-right:vest-right-tip"] = socket_vest_right_vest_right_tip_0;

  const attachment_collar_left_18 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.21, 5.47, 0.39], "localEnd": [-0.21, 5.89, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_collar_left_18 = makeAttachmentEndpoint(attachment_collar_left_18);
  const node_collar_left_18 = new THREE.Group();
  node_collar_left_18.name = "Left shirt collar__pivot";
  if (endpoint_collar_left_18) {
    node_collar_left_18.position.copy(endpoint_collar_left_18.start);
    node_collar_left_18.rotation.set(0, 0, 0);
    node_collar_left_18.scale.set(1, 1, 1);
  } else {
    node_collar_left_18.position.set(-0.21, 5.47, 0.39);
    node_collar_left_18.rotation.set(0.0, 0.0, 0.0);
    node_collar_left_18.scale.set(0.36, 0.42, 0.04);
  }
  node_collar_left_18.userData.sculptComponent = {"id": "collar-left", "name": "Left shirt collar", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Left shirt collar has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.21, 5.47, 0.39], "localEnd": [-0.21, 5.89, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.36, "height": 0.42, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.21, 5.47, 0.39], "rotation": [0, 0, 0], "scale": [0.36, 0.42, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.21, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "collar-left-tip", "position": [0, 0.21, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left shirt collar."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "collar-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "shirt-collar-seam", "type": "seam", "description": "Folded pointed collar edge", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_collar_left_18.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.21, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "collar-left-tip", "position": [0, 0.21, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left shirt collar."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "collar-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_collar_left_18);
  nodes["collar-left"] = node_collar_left_18;
  const mesh_collar_left_18Geometry = endpoint_collar_left_18
    ? new THREE.CylinderGeometry(endpoint_collar_left_18.endRadius, endpoint_collar_left_18.baseRadius, endpoint_collar_left_18.length, 32, 12)
    : new THREE.PlaneGeometry(1, 1, 24, 24);
  const mesh_collar_left_18 = new THREE.Mesh(
    mesh_collar_left_18Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_collar_left_18.name = "Left shirt collar";
  if (endpoint_collar_left_18) {
    mesh_collar_left_18.position.copy(endpoint_collar_left_18.midpoint);
    mesh_collar_left_18.quaternion.copy(endpoint_collar_left_18.quaternion);
  }
  mesh_collar_left_18.castShadow = options.castShadow ?? true;
  mesh_collar_left_18.receiveShadow = options.receiveShadow ?? true;
  mesh_collar_left_18.userData.sculptComponent = {"id": "collar-left", "name": "Left shirt collar", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Left shirt collar has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.21, 5.47, 0.39], "localEnd": [-0.21, 5.89, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.36, "height": 0.42, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.21, 5.47, 0.39], "rotation": [0, 0, 0], "scale": [0.36, 0.42, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.21, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "collar-left-tip", "position": [0, 0.21, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left shirt collar."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "collar-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "shirt-collar-seam", "type": "seam", "description": "Folded pointed collar edge", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_collar_left_18.add(mesh_collar_left_18);
  meshes["collar-left"] = mesh_collar_left_18;
  colliders["collar-left"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left shirt collar."};
  destructionGroups["collar-left"] ??= [];
  destructionGroups["collar-left"].push(node_collar_left_18);
  const socket_collar_left_collar_left_tip_0 = new THREE.Object3D();
  socket_collar_left_collar_left_tip_0.name = "collar-left-tip";
  socket_collar_left_collar_left_tip_0.position.set(0.0, 0.21, 0.0);
  socket_collar_left_collar_left_tip_0.rotation.set(0, 0, 0);
  socket_collar_left_collar_left_tip_0.userData.socket = {"id": "collar-left-tip", "position": [0, 0.21, 0]};
  node_collar_left_18.add(socket_collar_left_collar_left_tip_0);
  sockets["collar-left:collar-left-tip"] = socket_collar_left_collar_left_tip_0;

  const attachment_collar_right_19 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.21, 5.47, 0.39], "localEnd": [0.21, 5.89, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_collar_right_19 = makeAttachmentEndpoint(attachment_collar_right_19);
  const node_collar_right_19 = new THREE.Group();
  node_collar_right_19.name = "Right shirt collar__pivot";
  if (endpoint_collar_right_19) {
    node_collar_right_19.position.copy(endpoint_collar_right_19.start);
    node_collar_right_19.rotation.set(0, 0, 0);
    node_collar_right_19.scale.set(1, 1, 1);
  } else {
    node_collar_right_19.position.set(0.21, 5.47, 0.39);
    node_collar_right_19.rotation.set(0.0, 0.0, 0.0);
    node_collar_right_19.scale.set(0.36, 0.42, 0.04);
  }
  node_collar_right_19.userData.sculptComponent = {"id": "collar-right", "name": "Right shirt collar", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Right shirt collar has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.21, 5.47, 0.39], "localEnd": [0.21, 5.89, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.36, "height": 0.42, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0.21, 5.47, 0.39], "rotation": [0, 0, 0], "scale": [0.36, 0.42, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.21, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "collar-right-tip", "position": [0, 0.21, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right shirt collar."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "collar-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_collar_right_19.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.21, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "collar-right-tip", "position": [0, 0.21, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right shirt collar."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "collar-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_collar_right_19);
  nodes["collar-right"] = node_collar_right_19;
  const mesh_collar_right_19Geometry = endpoint_collar_right_19
    ? new THREE.CylinderGeometry(endpoint_collar_right_19.endRadius, endpoint_collar_right_19.baseRadius, endpoint_collar_right_19.length, 32, 12)
    : new THREE.PlaneGeometry(1, 1, 24, 24);
  const mesh_collar_right_19 = new THREE.Mesh(
    mesh_collar_right_19Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_collar_right_19.name = "Right shirt collar";
  if (endpoint_collar_right_19) {
    mesh_collar_right_19.position.copy(endpoint_collar_right_19.midpoint);
    mesh_collar_right_19.quaternion.copy(endpoint_collar_right_19.quaternion);
  }
  mesh_collar_right_19.castShadow = options.castShadow ?? true;
  mesh_collar_right_19.receiveShadow = options.receiveShadow ?? true;
  mesh_collar_right_19.userData.sculptComponent = {"id": "collar-right", "name": "Right shirt collar", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "plane-card", "topologyClass": "conforming-shell", "topologyRationale": "Right shirt collar has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.21, 5.47, 0.39], "localEnd": [0.21, 5.89, 0.39], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.36, "height": 0.42, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0.21, 5.47, 0.39], "rotation": [0, 0, 0], "scale": [0.36, 0.42, 0.04]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.21, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "collar-right-tip", "position": [0, 0.21, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right shirt collar."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "collar-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_collar_right_19.add(mesh_collar_right_19);
  meshes["collar-right"] = mesh_collar_right_19;
  colliders["collar-right"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.36, 0.42, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right shirt collar."};
  destructionGroups["collar-right"] ??= [];
  destructionGroups["collar-right"].push(node_collar_right_19);
  const socket_collar_right_collar_right_tip_0 = new THREE.Object3D();
  socket_collar_right_collar_right_tip_0.name = "collar-right-tip";
  socket_collar_right_collar_right_tip_0.position.set(0.0, 0.21, 0.0);
  socket_collar_right_collar_right_tip_0.rotation.set(0, 0, 0);
  socket_collar_right_collar_right_tip_0.userData.socket = {"id": "collar-right-tip", "position": [0, 0.21, 0]};
  node_collar_right_19.add(socket_collar_right_collar_right_tip_0);
  sockets["collar-right:collar-right-tip"] = socket_collar_right_collar_right_tip_0;

  const attachment_left_cuff_20 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.03, 4.12, 0], "localEnd": [-1.03, 4.36, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.20700000000000002, "endRadius": 0.1748, "evidenceRefs": ["full-object"]};
  const endpoint_left_cuff_20 = makeAttachmentEndpoint(attachment_left_cuff_20);
  const node_left_cuff_20 = new THREE.Group();
  node_left_cuff_20.name = "Left rolled sleeve cuff__pivot";
  if (endpoint_left_cuff_20) {
    node_left_cuff_20.position.copy(endpoint_left_cuff_20.start);
    node_left_cuff_20.rotation.set(0, 0, 0);
    node_left_cuff_20.scale.set(1, 1, 1);
  } else {
    node_left_cuff_20.position.set(-1.03, 4.12, 0.0);
    node_left_cuff_20.rotation.set(0.0, 0.0, 0.0);
    node_left_cuff_20.scale.set(0.48, 0.24, 0.46);
  }
  node_left_cuff_20.userData.sculptComponent = {"id": "left-cuff", "name": "Left rolled sleeve cuff", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Left rolled sleeve cuff has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.03, 4.12, 0], "localEnd": [-1.03, 4.36, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.20700000000000002, "endRadius": 0.1748, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 0.24, "depth": 0.46, "units": "world", "confidence": 0.92}, "transform": {"position": [-1.03, 4.12, 0], "rotation": [0, 0, 0], "scale": [0.48, 0.24, 0.46]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.12, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-cuff-tip", "position": [0, 0.12, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Left rolled sleeve cuff."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-cuff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "sleeve-cuff-fold", "type": "ridge", "description": "Raised double fold at the rolled sleeve", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_cuff_20.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.12, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-cuff-tip", "position": [0, 0.12, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Left rolled sleeve cuff."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-cuff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_left_cuff_20);
  nodes["left-cuff"] = node_left_cuff_20;
  const mesh_left_cuff_20Geometry = endpoint_left_cuff_20
    ? new THREE.CylinderGeometry(endpoint_left_cuff_20.endRadius, endpoint_left_cuff_20.baseRadius, endpoint_left_cuff_20.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  const mesh_left_cuff_20 = new THREE.Mesh(
    mesh_left_cuff_20Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_cuff_20.name = "Left rolled sleeve cuff";
  if (endpoint_left_cuff_20) {
    mesh_left_cuff_20.position.copy(endpoint_left_cuff_20.midpoint);
    mesh_left_cuff_20.quaternion.copy(endpoint_left_cuff_20.quaternion);
  }
  mesh_left_cuff_20.castShadow = options.castShadow ?? true;
  mesh_left_cuff_20.receiveShadow = options.receiveShadow ?? true;
  mesh_left_cuff_20.userData.sculptComponent = {"id": "left-cuff", "name": "Left rolled sleeve cuff", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Left rolled sleeve cuff has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.03, 4.12, 0], "localEnd": [-1.03, 4.36, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.20700000000000002, "endRadius": 0.1748, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 0.24, "depth": 0.46, "units": "world", "confidence": 0.92}, "transform": {"position": [-1.03, 4.12, 0], "rotation": [0, 0, 0], "scale": [0.48, 0.24, 0.46]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.12, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-cuff-tip", "position": [0, 0.12, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Left rolled sleeve cuff."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-cuff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "sleeve-cuff-fold", "type": "ridge", "description": "Raised double fold at the rolled sleeve", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_cuff_20.add(mesh_left_cuff_20);
  meshes["left-cuff"] = mesh_left_cuff_20;
  colliders["left-cuff"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Left rolled sleeve cuff."};
  destructionGroups["left-cuff"] ??= [];
  destructionGroups["left-cuff"].push(node_left_cuff_20);
  const socket_left_cuff_left_cuff_tip_0 = new THREE.Object3D();
  socket_left_cuff_left_cuff_tip_0.name = "left-cuff-tip";
  socket_left_cuff_left_cuff_tip_0.position.set(0.0, 0.12, 0.0);
  socket_left_cuff_left_cuff_tip_0.rotation.set(0, 0, 0);
  socket_left_cuff_left_cuff_tip_0.userData.socket = {"id": "left-cuff-tip", "position": [0, 0.12, 0]};
  node_left_cuff_20.add(socket_left_cuff_left_cuff_tip_0);
  sockets["left-cuff:left-cuff-tip"] = socket_left_cuff_left_cuff_tip_0;

  const attachment_right_cuff_21 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.03, 4.12, 0], "localEnd": [1.03, 4.36, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.20700000000000002, "endRadius": 0.1748, "evidenceRefs": ["full-object"]};
  const endpoint_right_cuff_21 = makeAttachmentEndpoint(attachment_right_cuff_21);
  const node_right_cuff_21 = new THREE.Group();
  node_right_cuff_21.name = "Right rolled sleeve cuff__pivot";
  if (endpoint_right_cuff_21) {
    node_right_cuff_21.position.copy(endpoint_right_cuff_21.start);
    node_right_cuff_21.rotation.set(0, 0, 0);
    node_right_cuff_21.scale.set(1, 1, 1);
  } else {
    node_right_cuff_21.position.set(1.03, 4.12, 0.0);
    node_right_cuff_21.rotation.set(0.0, 0.0, 0.0);
    node_right_cuff_21.scale.set(0.48, 0.24, 0.46);
  }
  node_right_cuff_21.userData.sculptComponent = {"id": "right-cuff", "name": "Right rolled sleeve cuff", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Right rolled sleeve cuff has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.03, 4.12, 0], "localEnd": [1.03, 4.36, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.20700000000000002, "endRadius": 0.1748, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 0.24, "depth": 0.46, "units": "world", "confidence": 0.92}, "transform": {"position": [1.03, 4.12, 0], "rotation": [0, 0, 0], "scale": [0.48, 0.24, 0.46]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.12, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-cuff-tip", "position": [0, 0.12, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Right rolled sleeve cuff."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-cuff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_cuff_21.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.12, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-cuff-tip", "position": [0, 0.12, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Right rolled sleeve cuff."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-cuff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}};
  (nodes["root"] ?? root).add(node_right_cuff_21);
  nodes["right-cuff"] = node_right_cuff_21;
  const mesh_right_cuff_21Geometry = endpoint_right_cuff_21
    ? new THREE.CylinderGeometry(endpoint_right_cuff_21.endRadius, endpoint_right_cuff_21.baseRadius, endpoint_right_cuff_21.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  const mesh_right_cuff_21 = new THREE.Mesh(
    mesh_right_cuff_21Geometry,
    materialMap["shirt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_cuff_21.name = "Right rolled sleeve cuff";
  if (endpoint_right_cuff_21) {
    mesh_right_cuff_21.position.copy(endpoint_right_cuff_21.midpoint);
    mesh_right_cuff_21.quaternion.copy(endpoint_right_cuff_21.quaternion);
  }
  mesh_right_cuff_21.castShadow = options.castShadow ?? true;
  mesh_right_cuff_21.receiveShadow = options.receiveShadow ?? true;
  mesh_right_cuff_21.userData.sculptComponent = {"id": "right-cuff", "name": "Right rolled sleeve cuff", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Right rolled sleeve cuff has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.03, 4.12, 0], "localEnd": [1.03, 4.36, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.20700000000000002, "endRadius": 0.1748, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 0.24, "depth": 0.46, "units": "world", "confidence": 0.92}, "transform": {"position": [1.03, 4.12, 0], "rotation": [0, 0, 0], "scale": [0.48, 0.24, 0.46]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.12, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-cuff-tip", "position": [0, 0.12, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Right rolled sleeve cuff."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-cuff", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "shirt"}}, "material": "shirt", "materialLayers": ["shirt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(217, 216, 210, 1)", "secondaryAlbedo": "rgba(178, 177, 172, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(178, 177, 172, 1)"}, {"at": 1, "color": "rgba(217, 216, 210, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_cuff_21.add(mesh_right_cuff_21);
  meshes["right-cuff"] = mesh_right_cuff_21;
  colliders["right-cuff"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 0.24, 0.46], "isTrigger": false, "notes": "Simplified gameplay collider for Right rolled sleeve cuff."};
  destructionGroups["right-cuff"] ??= [];
  destructionGroups["right-cuff"].push(node_right_cuff_21);
  const socket_right_cuff_right_cuff_tip_0 = new THREE.Object3D();
  socket_right_cuff_right_cuff_tip_0.name = "right-cuff-tip";
  socket_right_cuff_right_cuff_tip_0.position.set(0.0, 0.12, 0.0);
  socket_right_cuff_right_cuff_tip_0.rotation.set(0, 0, 0);
  socket_right_cuff_right_cuff_tip_0.userData.socket = {"id": "right-cuff-tip", "position": [0, 0.12, 0]};
  node_right_cuff_21.add(socket_right_cuff_right_cuff_tip_0);
  sockets["right-cuff:right-cuff-tip"] = socket_right_cuff_right_cuff_tip_0;

  const attachment_left_forearm_22 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.11, 3.52, 0], "localEnd": [-1.11, 4.68, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.15300000000000002, "endRadius": 0.1292, "evidenceRefs": ["full-object"]};
  const endpoint_left_forearm_22 = makeAttachmentEndpoint(attachment_left_forearm_22);
  const node_left_forearm_22 = new THREE.Group();
  node_left_forearm_22.name = "Left forearm__pivot";
  if (endpoint_left_forearm_22) {
    node_left_forearm_22.position.copy(endpoint_left_forearm_22.start);
    node_left_forearm_22.rotation.set(0, 0, 0);
    node_left_forearm_22.scale.set(1, 1, 1);
  } else {
    node_left_forearm_22.position.set(-1.11, 3.52, 0.0);
    node_left_forearm_22.rotation.set(0.0, 0.0, 0.0);
    node_left_forearm_22.scale.set(0.34, 1.16, 0.36);
  }
  node_left_forearm_22.userData.sculptComponent = {"id": "left-forearm", "name": "Left forearm", "level": "meso", "role": "arm", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left forearm has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.11, 3.52, 0], "localEnd": [-1.11, 4.68, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.15300000000000002, "endRadius": 0.1292, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.34, "height": 1.16, "depth": 0.36, "units": "world", "confidence": 0.92}, "transform": {"position": [-1.11, 3.52, 0], "rotation": [0, 0, 0], "scale": [0.34, 1.16, 0.36]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.58, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-forearm-tip", "position": [0, 0.58, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Left forearm."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-forearm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_forearm_22.userData.actionProfile = {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.58, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-forearm-tip", "position": [0, 0.58, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Left forearm."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-forearm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_left_forearm_22);
  nodes["left-forearm"] = node_left_forearm_22;
  const mesh_left_forearm_22Geometry = endpoint_left_forearm_22
    ? new THREE.CylinderGeometry(endpoint_left_forearm_22.endRadius, endpoint_left_forearm_22.baseRadius, endpoint_left_forearm_22.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_left_forearm_22 = new THREE.Mesh(
    mesh_left_forearm_22Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_forearm_22.name = "Left forearm";
  if (endpoint_left_forearm_22) {
    mesh_left_forearm_22.position.copy(endpoint_left_forearm_22.midpoint);
    mesh_left_forearm_22.quaternion.copy(endpoint_left_forearm_22.quaternion);
  }
  mesh_left_forearm_22.castShadow = options.castShadow ?? true;
  mesh_left_forearm_22.receiveShadow = options.receiveShadow ?? true;
  mesh_left_forearm_22.userData.sculptComponent = {"id": "left-forearm", "name": "Left forearm", "level": "meso", "role": "arm", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left forearm has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.11, 3.52, 0], "localEnd": [-1.11, 4.68, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.15300000000000002, "endRadius": 0.1292, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.34, "height": 1.16, "depth": 0.36, "units": "world", "confidence": 0.92}, "transform": {"position": [-1.11, 3.52, 0], "rotation": [0, 0, 0], "scale": [0.34, 1.16, 0.36]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.58, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-forearm-tip", "position": [0, 0.58, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Left forearm."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-forearm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_forearm_22.add(mesh_left_forearm_22);
  meshes["left-forearm"] = mesh_left_forearm_22;
  colliders["left-forearm"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Left forearm."};
  destructionGroups["left-forearm"] ??= [];
  destructionGroups["left-forearm"].push(node_left_forearm_22);
  const socket_left_forearm_left_forearm_tip_0 = new THREE.Object3D();
  socket_left_forearm_left_forearm_tip_0.name = "left-forearm-tip";
  socket_left_forearm_left_forearm_tip_0.position.set(0.0, 0.58, 0.0);
  socket_left_forearm_left_forearm_tip_0.rotation.set(0, 0, 0);
  socket_left_forearm_left_forearm_tip_0.userData.socket = {"id": "left-forearm-tip", "position": [0, 0.58, 0]};
  node_left_forearm_22.add(socket_left_forearm_left_forearm_tip_0);
  sockets["left-forearm:left-forearm-tip"] = socket_left_forearm_left_forearm_tip_0;

  const attachment_right_forearm_23 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.11, 3.52, 0], "localEnd": [1.11, 4.68, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.15300000000000002, "endRadius": 0.1292, "evidenceRefs": ["full-object"]};
  const endpoint_right_forearm_23 = makeAttachmentEndpoint(attachment_right_forearm_23);
  const node_right_forearm_23 = new THREE.Group();
  node_right_forearm_23.name = "Right forearm__pivot";
  if (endpoint_right_forearm_23) {
    node_right_forearm_23.position.copy(endpoint_right_forearm_23.start);
    node_right_forearm_23.rotation.set(0, 0, 0);
    node_right_forearm_23.scale.set(1, 1, 1);
  } else {
    node_right_forearm_23.position.set(1.11, 3.52, 0.0);
    node_right_forearm_23.rotation.set(0.0, 0.0, 0.0);
    node_right_forearm_23.scale.set(0.34, 1.16, 0.36);
  }
  node_right_forearm_23.userData.sculptComponent = {"id": "right-forearm", "name": "Right forearm", "level": "meso", "role": "arm", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right forearm has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.11, 3.52, 0], "localEnd": [1.11, 4.68, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.15300000000000002, "endRadius": 0.1292, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.34, "height": 1.16, "depth": 0.36, "units": "world", "confidence": 0.92}, "transform": {"position": [1.11, 3.52, 0], "rotation": [0, 0, 0], "scale": [0.34, 1.16, 0.36]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.58, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-forearm-tip", "position": [0, 0.58, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Right forearm."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-forearm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_forearm_23.userData.actionProfile = {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.58, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-forearm-tip", "position": [0, 0.58, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Right forearm."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-forearm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_right_forearm_23);
  nodes["right-forearm"] = node_right_forearm_23;
  const mesh_right_forearm_23Geometry = endpoint_right_forearm_23
    ? new THREE.CylinderGeometry(endpoint_right_forearm_23.endRadius, endpoint_right_forearm_23.baseRadius, endpoint_right_forearm_23.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_right_forearm_23 = new THREE.Mesh(
    mesh_right_forearm_23Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_forearm_23.name = "Right forearm";
  if (endpoint_right_forearm_23) {
    mesh_right_forearm_23.position.copy(endpoint_right_forearm_23.midpoint);
    mesh_right_forearm_23.quaternion.copy(endpoint_right_forearm_23.quaternion);
  }
  mesh_right_forearm_23.castShadow = options.castShadow ?? true;
  mesh_right_forearm_23.receiveShadow = options.receiveShadow ?? true;
  mesh_right_forearm_23.userData.sculptComponent = {"id": "right-forearm", "name": "Right forearm", "level": "meso", "role": "arm", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right forearm has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.11, 3.52, 0], "localEnd": [1.11, 4.68, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.15300000000000002, "endRadius": 0.1292, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.34, "height": 1.16, "depth": 0.36, "units": "world", "confidence": 0.92}, "transform": {"position": [1.11, 3.52, 0], "rotation": [0, 0, 0], "scale": [0.34, 1.16, 0.36]}, "actionProfile": {"animationRole": "arm", "pivot": {"mode": "joint-root", "localPosition": [0, -0.58, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-forearm-tip", "position": [0, 0.58, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Right forearm."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-forearm", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_forearm_23.add(mesh_right_forearm_23);
  meshes["right-forearm"] = mesh_right_forearm_23;
  colliders["right-forearm"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.34, 1.16, 0.36], "isTrigger": false, "notes": "Simplified gameplay collider for Right forearm."};
  destructionGroups["right-forearm"] ??= [];
  destructionGroups["right-forearm"].push(node_right_forearm_23);
  const socket_right_forearm_right_forearm_tip_0 = new THREE.Object3D();
  socket_right_forearm_right_forearm_tip_0.name = "right-forearm-tip";
  socket_right_forearm_right_forearm_tip_0.position.set(0.0, 0.58, 0.0);
  socket_right_forearm_right_forearm_tip_0.rotation.set(0, 0, 0);
  socket_right_forearm_right_forearm_tip_0.userData.socket = {"id": "right-forearm-tip", "position": [0, 0.58, 0]};
  node_right_forearm_23.add(socket_right_forearm_right_forearm_tip_0);
  sockets["right-forearm:right-forearm-tip"] = socket_right_forearm_right_forearm_tip_0;

  const attachment_left_hand_24 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.13, 2.91, 0.02], "localEnd": [-1.13, 3.49, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.108, "endRadius": 0.0912, "evidenceRefs": ["full-object"]};
  const endpoint_left_hand_24 = makeAttachmentEndpoint(attachment_left_hand_24);
  const node_left_hand_24 = new THREE.Group();
  node_left_hand_24.name = "Left simplified hand__pivot";
  if (endpoint_left_hand_24) {
    node_left_hand_24.position.copy(endpoint_left_hand_24.start);
    node_left_hand_24.rotation.set(0, 0, 0);
    node_left_hand_24.scale.set(1, 1, 1);
  } else {
    node_left_hand_24.position.set(-1.13, 2.91, 0.02);
    node_left_hand_24.rotation.set(0.0, 0.0, 0.0);
    node_left_hand_24.scale.set(0.3, 0.58, 0.24);
  }
  node_left_hand_24.userData.sculptComponent = {"id": "left-hand", "name": "Left simplified hand", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Left simplified hand has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.13, 2.91, 0.02], "localEnd": [-1.13, 3.49, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.108, "endRadius": 0.0912, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.3, "height": 0.58, "depth": 0.24, "units": "world", "confidence": 0.92}, "transform": {"position": [-1.13, 2.91, 0.02], "rotation": [0, 0, 0], "scale": [0.3, 0.58, 0.24]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.29, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-hand-tip", "position": [0, 0.29, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Left simplified hand."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-hand", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_hand_24.userData.actionProfile = {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.29, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-hand-tip", "position": [0, 0.29, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Left simplified hand."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-hand", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_left_hand_24);
  nodes["left-hand"] = node_left_hand_24;
  const mesh_left_hand_24Geometry = endpoint_left_hand_24
    ? new THREE.CylinderGeometry(endpoint_left_hand_24.endRadius, endpoint_left_hand_24.baseRadius, endpoint_left_hand_24.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_left_hand_24 = new THREE.Mesh(
    mesh_left_hand_24Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_hand_24.name = "Left simplified hand";
  if (endpoint_left_hand_24) {
    mesh_left_hand_24.position.copy(endpoint_left_hand_24.midpoint);
    mesh_left_hand_24.quaternion.copy(endpoint_left_hand_24.quaternion);
  }
  mesh_left_hand_24.castShadow = options.castShadow ?? true;
  mesh_left_hand_24.receiveShadow = options.receiveShadow ?? true;
  mesh_left_hand_24.userData.sculptComponent = {"id": "left-hand", "name": "Left simplified hand", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Left simplified hand has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-1.13, 2.91, 0.02], "localEnd": [-1.13, 3.49, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.108, "endRadius": 0.0912, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.3, "height": 0.58, "depth": 0.24, "units": "world", "confidence": 0.92}, "transform": {"position": [-1.13, 2.91, 0.02], "rotation": [0, 0, 0], "scale": [0.3, 0.58, 0.24]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.29, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-hand-tip", "position": [0, 0.29, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Left simplified hand."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-hand", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_hand_24.add(mesh_left_hand_24);
  meshes["left-hand"] = mesh_left_hand_24;
  colliders["left-hand"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Left simplified hand."};
  destructionGroups["left-hand"] ??= [];
  destructionGroups["left-hand"].push(node_left_hand_24);
  const socket_left_hand_left_hand_tip_0 = new THREE.Object3D();
  socket_left_hand_left_hand_tip_0.name = "left-hand-tip";
  socket_left_hand_left_hand_tip_0.position.set(0.0, 0.29, 0.0);
  socket_left_hand_left_hand_tip_0.rotation.set(0, 0, 0);
  socket_left_hand_left_hand_tip_0.userData.socket = {"id": "left-hand-tip", "position": [0, 0.29, 0]};
  node_left_hand_24.add(socket_left_hand_left_hand_tip_0);
  sockets["left-hand:left-hand-tip"] = socket_left_hand_left_hand_tip_0;

  const attachment_right_hand_25 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.13, 2.91, 0.02], "localEnd": [1.13, 3.49, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.108, "endRadius": 0.0912, "evidenceRefs": ["full-object"]};
  const endpoint_right_hand_25 = makeAttachmentEndpoint(attachment_right_hand_25);
  const node_right_hand_25 = new THREE.Group();
  node_right_hand_25.name = "Right simplified hand__pivot";
  if (endpoint_right_hand_25) {
    node_right_hand_25.position.copy(endpoint_right_hand_25.start);
    node_right_hand_25.rotation.set(0, 0, 0);
    node_right_hand_25.scale.set(1, 1, 1);
  } else {
    node_right_hand_25.position.set(1.13, 2.91, 0.02);
    node_right_hand_25.rotation.set(0.0, 0.0, 0.0);
    node_right_hand_25.scale.set(0.3, 0.58, 0.24);
  }
  node_right_hand_25.userData.sculptComponent = {"id": "right-hand", "name": "Right simplified hand", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Right simplified hand has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.13, 2.91, 0.02], "localEnd": [1.13, 3.49, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.108, "endRadius": 0.0912, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.3, "height": 0.58, "depth": 0.24, "units": "world", "confidence": 0.92}, "transform": {"position": [1.13, 2.91, 0.02], "rotation": [0, 0, 0], "scale": [0.3, 0.58, 0.24]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.29, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-hand-tip", "position": [0, 0.29, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Right simplified hand."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-hand", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_hand_25.userData.actionProfile = {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.29, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-hand-tip", "position": [0, 0.29, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Right simplified hand."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-hand", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_right_hand_25);
  nodes["right-hand"] = node_right_hand_25;
  const mesh_right_hand_25Geometry = endpoint_right_hand_25
    ? new THREE.CylinderGeometry(endpoint_right_hand_25.endRadius, endpoint_right_hand_25.baseRadius, endpoint_right_hand_25.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_right_hand_25 = new THREE.Mesh(
    mesh_right_hand_25Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_hand_25.name = "Right simplified hand";
  if (endpoint_right_hand_25) {
    mesh_right_hand_25.position.copy(endpoint_right_hand_25.midpoint);
    mesh_right_hand_25.quaternion.copy(endpoint_right_hand_25.quaternion);
  }
  mesh_right_hand_25.castShadow = options.castShadow ?? true;
  mesh_right_hand_25.receiveShadow = options.receiveShadow ?? true;
  mesh_right_hand_25.userData.sculptComponent = {"id": "right-hand", "name": "Right simplified hand", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Right simplified hand has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [1.13, 2.91, 0.02], "localEnd": [1.13, 3.49, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.108, "endRadius": 0.0912, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.3, "height": 0.58, "depth": 0.24, "units": "world", "confidence": 0.92}, "transform": {"position": [1.13, 2.91, 0.02], "rotation": [0, 0, 0], "scale": [0.3, 0.58, 0.24]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.29, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-hand-tip", "position": [0, 0.29, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Right simplified hand."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-hand", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_hand_25.add(mesh_right_hand_25);
  meshes["right-hand"] = mesh_right_hand_25;
  colliders["right-hand"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.3, 0.58, 0.24], "isTrigger": false, "notes": "Simplified gameplay collider for Right simplified hand."};
  destructionGroups["right-hand"] ??= [];
  destructionGroups["right-hand"].push(node_right_hand_25);
  const socket_right_hand_right_hand_tip_0 = new THREE.Object3D();
  socket_right_hand_right_hand_tip_0.name = "right-hand-tip";
  socket_right_hand_right_hand_tip_0.position.set(0.0, 0.29, 0.0);
  socket_right_hand_right_hand_tip_0.rotation.set(0, 0, 0);
  socket_right_hand_right_hand_tip_0.userData.socket = {"id": "right-hand-tip", "position": [0, 0.29, 0]};
  node_right_hand_25.add(socket_right_hand_right_hand_tip_0);
  sockets["right-hand:right-hand-tip"] = socket_right_hand_right_hand_tip_0;

  const attachment_belt_26 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4, 0], "localEnd": [0, 4.13, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]};
  const endpoint_belt_26 = makeAttachmentEndpoint(attachment_belt_26);
  const node_belt_26 = new THREE.Group();
  node_belt_26.name = "Black work belt__pivot";
  if (endpoint_belt_26) {
    node_belt_26.position.copy(endpoint_belt_26.start);
    node_belt_26.rotation.set(0, 0, 0);
    node_belt_26.scale.set(1, 1, 1);
  } else {
    node_belt_26.position.set(0.0, 4.0, 0.0);
    node_belt_26.rotation.set(0.0, 0.0, 0.0);
    node_belt_26.scale.set(1.34, 0.13, 0.68);
  }
  node_belt_26.userData.sculptComponent = {"id": "belt", "name": "Black work belt", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "torus", "topologyClass": "assembled-solid", "topologyRationale": "Black work belt has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4, 0], "localEnd": [0, 4.13, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.34, "height": 0.13, "depth": 0.68, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4, 0], "rotation": [0, 0, 0], "scale": [1.34, 0.13, 0.68]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.065, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "belt-tip", "position": [0, 0.065, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.34, 0.13, 0.68], "isTrigger": false, "notes": "Simplified gameplay collider for Black work belt."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "belt", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "belt"}}, "material": "belt", "materialLayers": ["belt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(23, 24, 25, 1)", "secondaryAlbedo": "rgba(19, 20, 21, 1)", "materialClass": "rubber", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(19, 20, 21, 1)"}, {"at": 1, "color": "rgba(23, 24, 25, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_belt_26.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.065, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "belt-tip", "position": [0, 0.065, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.34, 0.13, 0.68], "isTrigger": false, "notes": "Simplified gameplay collider for Black work belt."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "belt", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "belt"}};
  (nodes["root"] ?? root).add(node_belt_26);
  nodes["belt"] = node_belt_26;
  const mesh_belt_26Geometry = endpoint_belt_26
    ? new THREE.CylinderGeometry(endpoint_belt_26.endRadius, endpoint_belt_26.baseRadius, endpoint_belt_26.length, 32, 12)
    : new THREE.TorusGeometry(0.45, 0.08, 24, 96);
  const mesh_belt_26 = new THREE.Mesh(
    mesh_belt_26Geometry,
    materialMap["belt"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_belt_26.name = "Black work belt";
  if (endpoint_belt_26) {
    mesh_belt_26.position.copy(endpoint_belt_26.midpoint);
    mesh_belt_26.quaternion.copy(endpoint_belt_26.quaternion);
  }
  mesh_belt_26.castShadow = options.castShadow ?? true;
  mesh_belt_26.receiveShadow = options.receiveShadow ?? true;
  mesh_belt_26.userData.sculptComponent = {"id": "belt", "name": "Black work belt", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "torus", "topologyClass": "assembled-solid", "topologyRationale": "Black work belt has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4, 0], "localEnd": [0, 4.13, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 1.34, "height": 0.13, "depth": 0.68, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4, 0], "rotation": [0, 0, 0], "scale": [1.34, 0.13, 0.68]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.065, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "belt-tip", "position": [0, 0.065, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1.34, 0.13, 0.68], "isTrigger": false, "notes": "Simplified gameplay collider for Black work belt."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "belt", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "belt"}}, "material": "belt", "materialLayers": ["belt"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(23, 24, 25, 1)", "secondaryAlbedo": "rgba(19, 20, 21, 1)", "materialClass": "rubber", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(19, 20, 21, 1)"}, {"at": 1, "color": "rgba(23, 24, 25, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_belt_26.add(mesh_belt_26);
  meshes["belt"] = mesh_belt_26;
  colliders["belt"] = {"type": "box", "offset": [0, 0, 0], "scale": [1.34, 0.13, 0.68], "isTrigger": false, "notes": "Simplified gameplay collider for Black work belt."};
  destructionGroups["belt"] ??= [];
  destructionGroups["belt"].push(node_belt_26);
  const socket_belt_belt_tip_0 = new THREE.Object3D();
  socket_belt_belt_tip_0.name = "belt-tip";
  socket_belt_belt_tip_0.position.set(0.0, 0.065, 0.0);
  socket_belt_belt_tip_0.rotation.set(0, 0, 0);
  socket_belt_belt_tip_0.userData.socket = {"id": "belt-tip", "position": [0, 0.065, 0]};
  node_belt_26.add(socket_belt_belt_tip_0);
  sockets["belt:belt-tip"] = socket_belt_belt_tip_0;

  const attachment_buckle_27 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4, 0.42], "localEnd": [0, 4.27, 0.42], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.045000000000000005, "endRadius": 0.038000000000000006, "evidenceRefs": ["full-object"]};
  const endpoint_buckle_27 = makeAttachmentEndpoint(attachment_buckle_27);
  const node_buckle_27 = new THREE.Group();
  node_buckle_27.name = "Rectangular metal buckle__pivot";
  if (endpoint_buckle_27) {
    node_buckle_27.position.copy(endpoint_buckle_27.start);
    node_buckle_27.rotation.set(0, 0, 0);
    node_buckle_27.scale.set(1, 1, 1);
  } else {
    node_buckle_27.position.set(0.0, 4.0, 0.42);
    node_buckle_27.rotation.set(0.0, 0.0, 0.0);
    node_buckle_27.scale.set(0.38, 0.27, 0.1);
  }
  node_buckle_27.userData.sculptComponent = {"id": "buckle", "name": "Rectangular metal buckle", "level": "meso", "role": "detail", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Rectangular metal buckle has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4, 0.42], "localEnd": [0, 4.27, 0.42], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.045000000000000005, "endRadius": 0.038000000000000006, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.38, "height": 0.27, "depth": 0.1, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4, 0.42], "rotation": [0, 0, 0], "scale": [0.38, 0.27, 0.1]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.135, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "buckle-tip", "position": [0, 0.135, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.27, 0.1], "isTrigger": false, "notes": "Simplified gameplay collider for Rectangular metal buckle."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "buckle", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "buckle"}}, "material": "buckle", "materialLayers": ["buckle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(138, 141, 136, 1)", "secondaryAlbedo": "rgba(113, 116, 112, 1)", "materialClass": "metal", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(113, 116, 112, 1)"}, {"at": 1, "color": "rgba(138, 141, 136, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_buckle_27.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.135, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "buckle-tip", "position": [0, 0.135, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.27, 0.1], "isTrigger": false, "notes": "Simplified gameplay collider for Rectangular metal buckle."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "buckle", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "buckle"}};
  (nodes["root"] ?? root).add(node_buckle_27);
  nodes["buckle"] = node_buckle_27;
  const mesh_buckle_27Geometry = endpoint_buckle_27
    ? new THREE.CylinderGeometry(endpoint_buckle_27.endRadius, endpoint_buckle_27.baseRadius, endpoint_buckle_27.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_buckle_27 = new THREE.Mesh(
    mesh_buckle_27Geometry,
    materialMap["buckle"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_buckle_27.name = "Rectangular metal buckle";
  if (endpoint_buckle_27) {
    mesh_buckle_27.position.copy(endpoint_buckle_27.midpoint);
    mesh_buckle_27.quaternion.copy(endpoint_buckle_27.quaternion);
  }
  mesh_buckle_27.castShadow = options.castShadow ?? true;
  mesh_buckle_27.receiveShadow = options.receiveShadow ?? true;
  mesh_buckle_27.userData.sculptComponent = {"id": "buckle", "name": "Rectangular metal buckle", "level": "meso", "role": "detail", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Rectangular metal buckle has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 4, 0.42], "localEnd": [0, 4.27, 0.42], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.045000000000000005, "endRadius": 0.038000000000000006, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.38, "height": 0.27, "depth": 0.1, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 4, 0.42], "rotation": [0, 0, 0], "scale": [0.38, 0.27, 0.1]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.135, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "buckle-tip", "position": [0, 0.135, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.27, 0.1], "isTrigger": false, "notes": "Simplified gameplay collider for Rectangular metal buckle."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "buckle", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "buckle"}}, "material": "buckle", "materialLayers": ["buckle"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(138, 141, 136, 1)", "secondaryAlbedo": "rgba(113, 116, 112, 1)", "materialClass": "metal", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(113, 116, 112, 1)"}, {"at": 1, "color": "rgba(138, 141, 136, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_buckle_27.add(mesh_buckle_27);
  meshes["buckle"] = mesh_buckle_27;
  colliders["buckle"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.38, 0.27, 0.1], "isTrigger": false, "notes": "Simplified gameplay collider for Rectangular metal buckle."};
  destructionGroups["buckle"] ??= [];
  destructionGroups["buckle"].push(node_buckle_27);
  const socket_buckle_buckle_tip_0 = new THREE.Object3D();
  socket_buckle_buckle_tip_0.name = "buckle-tip";
  socket_buckle_buckle_tip_0.position.set(0.0, 0.135, 0.0);
  socket_buckle_buckle_tip_0.rotation.set(0, 0, 0);
  socket_buckle_buckle_tip_0.userData.socket = {"id": "buckle-tip", "position": [0, 0.135, 0]};
  node_buckle_27.add(socket_buckle_buckle_tip_0);
  sockets["buckle:buckle-tip"] = socket_buckle_buckle_tip_0;

  const attachment_left_pocket_28 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.68, 3.15, 0.02], "localEnd": [-0.68, 3.83, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.117, "endRadius": 0.0988, "evidenceRefs": ["full-object"]};
  const endpoint_left_pocket_28 = makeAttachmentEndpoint(attachment_left_pocket_28);
  const node_left_pocket_28 = new THREE.Group();
  node_left_pocket_28.name = "Left cargo pocket__pivot";
  if (endpoint_left_pocket_28) {
    node_left_pocket_28.position.copy(endpoint_left_pocket_28.start);
    node_left_pocket_28.rotation.set(0, 0, 0);
    node_left_pocket_28.scale.set(1, 1, 1);
  } else {
    node_left_pocket_28.position.set(-0.68, 3.15, 0.02);
    node_left_pocket_28.rotation.set(0.0, 0.0, 0.0);
    node_left_pocket_28.scale.set(0.26, 0.68, 0.54);
  }
  node_left_pocket_28.userData.sculptComponent = {"id": "left-pocket", "name": "Left cargo pocket", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left cargo pocket has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.68, 3.15, 0.02], "localEnd": [-0.68, 3.83, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.117, "endRadius": 0.0988, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.26, "height": 0.68, "depth": 0.54, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.68, 3.15, 0.02], "rotation": [0, 0, 0], "scale": [0.26, 0.68, 0.54]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.34, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-pocket-tip", "position": [0, 0.34, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Left cargo pocket."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-pocket", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "cargo-pocket-flap", "type": "seam", "description": "Raised rectangular cargo-pocket flap", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_pocket_28.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.34, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-pocket-tip", "position": [0, 0.34, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Left cargo pocket."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-pocket", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_left_pocket_28);
  nodes["left-pocket"] = node_left_pocket_28;
  const mesh_left_pocket_28Geometry = endpoint_left_pocket_28
    ? new THREE.CylinderGeometry(endpoint_left_pocket_28.endRadius, endpoint_left_pocket_28.baseRadius, endpoint_left_pocket_28.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_left_pocket_28 = new THREE.Mesh(
    mesh_left_pocket_28Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_pocket_28.name = "Left cargo pocket";
  if (endpoint_left_pocket_28) {
    mesh_left_pocket_28.position.copy(endpoint_left_pocket_28.midpoint);
    mesh_left_pocket_28.quaternion.copy(endpoint_left_pocket_28.quaternion);
  }
  mesh_left_pocket_28.castShadow = options.castShadow ?? true;
  mesh_left_pocket_28.receiveShadow = options.receiveShadow ?? true;
  mesh_left_pocket_28.userData.sculptComponent = {"id": "left-pocket", "name": "Left cargo pocket", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left cargo pocket has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.68, 3.15, 0.02], "localEnd": [-0.68, 3.83, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.117, "endRadius": 0.0988, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.26, "height": 0.68, "depth": 0.54, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.68, 3.15, 0.02], "rotation": [0, 0, 0], "scale": [0.26, 0.68, 0.54]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.34, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-pocket-tip", "position": [0, 0.34, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Left cargo pocket."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-pocket", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "cargo-pocket-flap", "type": "seam", "description": "Raised rectangular cargo-pocket flap", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_pocket_28.add(mesh_left_pocket_28);
  meshes["left-pocket"] = mesh_left_pocket_28;
  colliders["left-pocket"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Left cargo pocket."};
  destructionGroups["left-pocket"] ??= [];
  destructionGroups["left-pocket"].push(node_left_pocket_28);
  const socket_left_pocket_left_pocket_tip_0 = new THREE.Object3D();
  socket_left_pocket_left_pocket_tip_0.name = "left-pocket-tip";
  socket_left_pocket_left_pocket_tip_0.position.set(0.0, 0.34, 0.0);
  socket_left_pocket_left_pocket_tip_0.rotation.set(0, 0, 0);
  socket_left_pocket_left_pocket_tip_0.userData.socket = {"id": "left-pocket-tip", "position": [0, 0.34, 0]};
  node_left_pocket_28.add(socket_left_pocket_left_pocket_tip_0);
  sockets["left-pocket:left-pocket-tip"] = socket_left_pocket_left_pocket_tip_0;

  const attachment_right_pocket_29 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.68, 3.15, 0.02], "localEnd": [0.68, 3.83, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.117, "endRadius": 0.0988, "evidenceRefs": ["full-object"]};
  const endpoint_right_pocket_29 = makeAttachmentEndpoint(attachment_right_pocket_29);
  const node_right_pocket_29 = new THREE.Group();
  node_right_pocket_29.name = "Right cargo pocket__pivot";
  if (endpoint_right_pocket_29) {
    node_right_pocket_29.position.copy(endpoint_right_pocket_29.start);
    node_right_pocket_29.rotation.set(0, 0, 0);
    node_right_pocket_29.scale.set(1, 1, 1);
  } else {
    node_right_pocket_29.position.set(0.68, 3.15, 0.02);
    node_right_pocket_29.rotation.set(0.0, 0.0, 0.0);
    node_right_pocket_29.scale.set(0.26, 0.68, 0.54);
  }
  node_right_pocket_29.userData.sculptComponent = {"id": "right-pocket", "name": "Right cargo pocket", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right cargo pocket has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.68, 3.15, 0.02], "localEnd": [0.68, 3.83, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.117, "endRadius": 0.0988, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.26, "height": 0.68, "depth": 0.54, "units": "world", "confidence": 0.92}, "transform": {"position": [0.68, 3.15, 0.02], "rotation": [0, 0, 0], "scale": [0.26, 0.68, 0.54]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.34, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-pocket-tip", "position": [0, 0.34, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Right cargo pocket."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-pocket", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_pocket_29.userData.actionProfile = {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.34, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-pocket-tip", "position": [0, 0.34, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Right cargo pocket."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-pocket", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_right_pocket_29);
  nodes["right-pocket"] = node_right_pocket_29;
  const mesh_right_pocket_29Geometry = endpoint_right_pocket_29
    ? new THREE.CylinderGeometry(endpoint_right_pocket_29.endRadius, endpoint_right_pocket_29.baseRadius, endpoint_right_pocket_29.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_right_pocket_29 = new THREE.Mesh(
    mesh_right_pocket_29Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_pocket_29.name = "Right cargo pocket";
  if (endpoint_right_pocket_29) {
    mesh_right_pocket_29.position.copy(endpoint_right_pocket_29.midpoint);
    mesh_right_pocket_29.quaternion.copy(endpoint_right_pocket_29.quaternion);
  }
  mesh_right_pocket_29.castShadow = options.castShadow ?? true;
  mesh_right_pocket_29.receiveShadow = options.receiveShadow ?? true;
  mesh_right_pocket_29.userData.sculptComponent = {"id": "right-pocket", "name": "Right cargo pocket", "level": "meso", "role": "shell", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right cargo pocket has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.68, 3.15, 0.02], "localEnd": [0.68, 3.83, 0.02], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.117, "endRadius": 0.0988, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.26, "height": 0.68, "depth": 0.54, "units": "world", "confidence": 0.92}, "transform": {"position": [0.68, 3.15, 0.02], "rotation": [0, 0, 0], "scale": [0.26, 0.68, 0.54]}, "actionProfile": {"animationRole": "shell", "pivot": {"mode": "joint-root", "localPosition": [0, -0.34, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-pocket-tip", "position": [0, 0.34, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Right cargo pocket."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-pocket", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_pocket_29.add(mesh_right_pocket_29);
  meshes["right-pocket"] = mesh_right_pocket_29;
  colliders["right-pocket"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.26, 0.68, 0.54], "isTrigger": false, "notes": "Simplified gameplay collider for Right cargo pocket."};
  destructionGroups["right-pocket"] ??= [];
  destructionGroups["right-pocket"].push(node_right_pocket_29);
  const socket_right_pocket_right_pocket_tip_0 = new THREE.Object3D();
  socket_right_pocket_right_pocket_tip_0.name = "right-pocket-tip";
  socket_right_pocket_right_pocket_tip_0.position.set(0.0, 0.34, 0.0);
  socket_right_pocket_right_pocket_tip_0.rotation.set(0, 0, 0);
  socket_right_pocket_right_pocket_tip_0.userData.socket = {"id": "right-pocket-tip", "position": [0, 0.34, 0]};
  node_right_pocket_29.add(socket_right_pocket_right_pocket_tip_0);
  sockets["right-pocket:right-pocket-tip"] = socket_right_pocket_right_pocket_tip_0;

  const attachment_left_shin_30 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.37, 1.58, 0], "localEnd": [-0.37, 3.18, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.216, "endRadius": 0.1824, "evidenceRefs": ["full-object"]};
  const endpoint_left_shin_30 = makeAttachmentEndpoint(attachment_left_shin_30);
  const node_left_shin_30 = new THREE.Group();
  node_left_shin_30.name = "Left trouser shin__pivot";
  if (endpoint_left_shin_30) {
    node_left_shin_30.position.copy(endpoint_left_shin_30.start);
    node_left_shin_30.rotation.set(0, 0, 0);
    node_left_shin_30.scale.set(1, 1, 1);
  } else {
    node_left_shin_30.position.set(-0.37, 1.58, 0.0);
    node_left_shin_30.rotation.set(0.0, 0.0, 0.0);
    node_left_shin_30.scale.set(0.48, 1.6, 0.52);
  }
  node_left_shin_30.userData.sculptComponent = {"id": "left-shin", "name": "Left trouser shin", "level": "meso", "role": "leg", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left trouser shin has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.37, 1.58, 0], "localEnd": [-0.37, 3.18, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.216, "endRadius": 0.1824, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 1.6, "depth": 0.52, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.37, 1.58, 0], "rotation": [0, 0, 0], "scale": [0.48, 1.6, 0.52]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.8, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-shin-tip", "position": [0, 0.8, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser shin."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-shin", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_shin_30.userData.actionProfile = {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.8, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-shin-tip", "position": [0, 0.8, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser shin."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-shin", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_left_shin_30);
  nodes["left-shin"] = node_left_shin_30;
  const mesh_left_shin_30Geometry = endpoint_left_shin_30
    ? new THREE.CylinderGeometry(endpoint_left_shin_30.endRadius, endpoint_left_shin_30.baseRadius, endpoint_left_shin_30.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_left_shin_30 = new THREE.Mesh(
    mesh_left_shin_30Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_shin_30.name = "Left trouser shin";
  if (endpoint_left_shin_30) {
    mesh_left_shin_30.position.copy(endpoint_left_shin_30.midpoint);
    mesh_left_shin_30.quaternion.copy(endpoint_left_shin_30.quaternion);
  }
  mesh_left_shin_30.castShadow = options.castShadow ?? true;
  mesh_left_shin_30.receiveShadow = options.receiveShadow ?? true;
  mesh_left_shin_30.userData.sculptComponent = {"id": "left-shin", "name": "Left trouser shin", "level": "meso", "role": "leg", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Left trouser shin has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.37, 1.58, 0], "localEnd": [-0.37, 3.18, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.216, "endRadius": 0.1824, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 1.6, "depth": 0.52, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.37, 1.58, 0], "rotation": [0, 0, 0], "scale": [0.48, 1.6, 0.52]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.8, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-shin-tip", "position": [0, 0.8, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser shin."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-shin", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_shin_30.add(mesh_left_shin_30);
  meshes["left-shin"] = mesh_left_shin_30;
  colliders["left-shin"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Left trouser shin."};
  destructionGroups["left-shin"] ??= [];
  destructionGroups["left-shin"].push(node_left_shin_30);
  const socket_left_shin_left_shin_tip_0 = new THREE.Object3D();
  socket_left_shin_left_shin_tip_0.name = "left-shin-tip";
  socket_left_shin_left_shin_tip_0.position.set(0.0, 0.8, 0.0);
  socket_left_shin_left_shin_tip_0.rotation.set(0, 0, 0);
  socket_left_shin_left_shin_tip_0.userData.socket = {"id": "left-shin-tip", "position": [0, 0.8, 0]};
  node_left_shin_30.add(socket_left_shin_left_shin_tip_0);
  sockets["left-shin:left-shin-tip"] = socket_left_shin_left_shin_tip_0;

  const attachment_right_shin_31 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.37, 1.58, 0], "localEnd": [0.37, 3.18, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.216, "endRadius": 0.1824, "evidenceRefs": ["full-object"]};
  const endpoint_right_shin_31 = makeAttachmentEndpoint(attachment_right_shin_31);
  const node_right_shin_31 = new THREE.Group();
  node_right_shin_31.name = "Right trouser shin__pivot";
  if (endpoint_right_shin_31) {
    node_right_shin_31.position.copy(endpoint_right_shin_31.start);
    node_right_shin_31.rotation.set(0, 0, 0);
    node_right_shin_31.scale.set(1, 1, 1);
  } else {
    node_right_shin_31.position.set(0.37, 1.58, 0.0);
    node_right_shin_31.rotation.set(0.0, 0.0, 0.0);
    node_right_shin_31.scale.set(0.48, 1.6, 0.52);
  }
  node_right_shin_31.userData.sculptComponent = {"id": "right-shin", "name": "Right trouser shin", "level": "meso", "role": "leg", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right trouser shin has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.37, 1.58, 0], "localEnd": [0.37, 3.18, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.216, "endRadius": 0.1824, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 1.6, "depth": 0.52, "units": "world", "confidence": 0.92}, "transform": {"position": [0.37, 1.58, 0], "rotation": [0, 0, 0], "scale": [0.48, 1.6, 0.52]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.8, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-shin-tip", "position": [0, 0.8, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser shin."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-shin", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_shin_31.userData.actionProfile = {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.8, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-shin-tip", "position": [0, 0.8, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser shin."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-shin", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}};
  (nodes["root"] ?? root).add(node_right_shin_31);
  nodes["right-shin"] = node_right_shin_31;
  const mesh_right_shin_31Geometry = endpoint_right_shin_31
    ? new THREE.CylinderGeometry(endpoint_right_shin_31.endRadius, endpoint_right_shin_31.baseRadius, endpoint_right_shin_31.length, 32, 12)
    : new THREE.CapsuleGeometry(0.35, 0.7, 16, 32);
  const mesh_right_shin_31 = new THREE.Mesh(
    mesh_right_shin_31Geometry,
    materialMap["trouser"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_shin_31.name = "Right trouser shin";
  if (endpoint_right_shin_31) {
    mesh_right_shin_31.position.copy(endpoint_right_shin_31.midpoint);
    mesh_right_shin_31.quaternion.copy(endpoint_right_shin_31.quaternion);
  }
  mesh_right_shin_31.castShadow = options.castShadow ?? true;
  mesh_right_shin_31.receiveShadow = options.receiveShadow ?? true;
  mesh_right_shin_31.userData.sculptComponent = {"id": "right-shin", "name": "Right trouser shin", "level": "meso", "role": "leg", "importance": 0.78, "confidence": 0.92, "primitive": "capsule", "topologyClass": "assembled-solid", "topologyRationale": "Right trouser shin has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.37, 1.58, 0], "localEnd": [0.37, 3.18, 0], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.216, "endRadius": 0.1824, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.48, "height": 1.6, "depth": 0.52, "units": "world", "confidence": 0.92}, "transform": {"position": [0.37, 1.58, 0], "rotation": [0, 0, 0], "scale": [0.48, 1.6, 0.52]}, "actionProfile": {"animationRole": "leg", "pivot": {"mode": "joint-root", "localPosition": [0, -0.8, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-shin-tip", "position": [0, 0.8, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser shin."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-shin", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "trouser"}}, "material": "trouser", "materialLayers": ["trouser"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.018, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(47, 50, 53, 1)", "secondaryAlbedo": "rgba(39, 41, 43, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(39, 41, 43, 1)"}, {"at": 1, "color": "rgba(47, 50, 53, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_shin_31.add(mesh_right_shin_31);
  meshes["right-shin"] = mesh_right_shin_31;
  colliders["right-shin"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.48, 1.6, 0.52], "isTrigger": false, "notes": "Simplified gameplay collider for Right trouser shin."};
  destructionGroups["right-shin"] ??= [];
  destructionGroups["right-shin"].push(node_right_shin_31);
  const socket_right_shin_right_shin_tip_0 = new THREE.Object3D();
  socket_right_shin_right_shin_tip_0.name = "right-shin-tip";
  socket_right_shin_right_shin_tip_0.position.set(0.0, 0.8, 0.0);
  socket_right_shin_right_shin_tip_0.rotation.set(0, 0, 0);
  socket_right_shin_right_shin_tip_0.userData.socket = {"id": "right-shin-tip", "position": [0, 0.8, 0]};
  node_right_shin_31.add(socket_right_shin_right_shin_tip_0);
  sockets["right-shin:right-shin-tip"] = socket_right_shin_right_shin_tip_0;

  const attachment_left_boot_32 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.38, 0.53, 0.2], "localEnd": [-0.38, 1.4100000000000001, 0.2], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]};
  const endpoint_left_boot_32 = makeAttachmentEndpoint(attachment_left_boot_32);
  const node_left_boot_32 = new THREE.Group();
  node_left_boot_32.name = "Left tan work boot__pivot";
  if (endpoint_left_boot_32) {
    node_left_boot_32.position.copy(endpoint_left_boot_32.start);
    node_left_boot_32.rotation.set(0, 0, 0);
    node_left_boot_32.scale.set(1, 1, 1);
  } else {
    node_left_boot_32.position.set(-0.38, 0.53, 0.2);
    node_left_boot_32.rotation.set(0.0, 0.0, 0.0);
    node_left_boot_32.scale.set(0.68, 0.88, 1.05);
  }
  node_left_boot_32.userData.sculptComponent = {"id": "left-boot", "name": "Left tan work boot", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left tan work boot has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.38, 0.53, 0.2], "localEnd": [-0.38, 1.4100000000000001, 0.2], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 0.88, "depth": 1.05, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.38, 0.53, 0.2], "rotation": [0, 0, 0], "scale": [0.68, 0.88, 1.05]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.44, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-boot-tip", "position": [0, 0.44, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Left tan work boot."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-boot", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "boot"}}, "material": "boot", "materialLayers": ["boot"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "boot-laces", "type": "linework", "description": "Five dark criss-cross lace pairs", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(141, 104, 65, 1)", "secondaryAlbedo": "rgba(116, 85, 53, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(116, 85, 53, 1)"}, {"at": 1, "color": "rgba(141, 104, 65, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_boot_32.userData.actionProfile = {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.44, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-boot-tip", "position": [0, 0.44, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Left tan work boot."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-boot", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "boot"}};
  (nodes["root"] ?? root).add(node_left_boot_32);
  nodes["left-boot"] = node_left_boot_32;
  const mesh_left_boot_32Geometry = endpoint_left_boot_32
    ? new THREE.CylinderGeometry(endpoint_left_boot_32.endRadius, endpoint_left_boot_32.baseRadius, endpoint_left_boot_32.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_left_boot_32 = new THREE.Mesh(
    mesh_left_boot_32Geometry,
    materialMap["boot"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_boot_32.name = "Left tan work boot";
  if (endpoint_left_boot_32) {
    mesh_left_boot_32.position.copy(endpoint_left_boot_32.midpoint);
    mesh_left_boot_32.quaternion.copy(endpoint_left_boot_32.quaternion);
  }
  mesh_left_boot_32.castShadow = options.castShadow ?? true;
  mesh_left_boot_32.receiveShadow = options.receiveShadow ?? true;
  mesh_left_boot_32.userData.sculptComponent = {"id": "left-boot", "name": "Left tan work boot", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left tan work boot has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.38, 0.53, 0.2], "localEnd": [-0.38, 1.4100000000000001, 0.2], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 0.88, "depth": 1.05, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.38, 0.53, 0.2], "rotation": [0, 0, 0], "scale": [0.68, 0.88, 1.05]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.44, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-boot-tip", "position": [0, 0.44, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Left tan work boot."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-boot", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "boot"}}, "material": "boot", "materialLayers": ["boot"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "boot-laces", "type": "linework", "description": "Five dark criss-cross lace pairs", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(141, 104, 65, 1)", "secondaryAlbedo": "rgba(116, 85, 53, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(116, 85, 53, 1)"}, {"at": 1, "color": "rgba(141, 104, 65, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_boot_32.add(mesh_left_boot_32);
  meshes["left-boot"] = mesh_left_boot_32;
  colliders["left-boot"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Left tan work boot."};
  destructionGroups["left-boot"] ??= [];
  destructionGroups["left-boot"].push(node_left_boot_32);
  const socket_left_boot_left_boot_tip_0 = new THREE.Object3D();
  socket_left_boot_left_boot_tip_0.name = "left-boot-tip";
  socket_left_boot_left_boot_tip_0.position.set(0.0, 0.44, 0.0);
  socket_left_boot_left_boot_tip_0.rotation.set(0, 0, 0);
  socket_left_boot_left_boot_tip_0.userData.socket = {"id": "left-boot-tip", "position": [0, 0.44, 0]};
  node_left_boot_32.add(socket_left_boot_left_boot_tip_0);
  sockets["left-boot:left-boot-tip"] = socket_left_boot_left_boot_tip_0;

  const attachment_right_boot_33 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.38, 0.53, 0.2], "localEnd": [0.38, 1.4100000000000001, 0.2], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]};
  const endpoint_right_boot_33 = makeAttachmentEndpoint(attachment_right_boot_33);
  const node_right_boot_33 = new THREE.Group();
  node_right_boot_33.name = "Right tan work boot__pivot";
  if (endpoint_right_boot_33) {
    node_right_boot_33.position.copy(endpoint_right_boot_33.start);
    node_right_boot_33.rotation.set(0, 0, 0);
    node_right_boot_33.scale.set(1, 1, 1);
  } else {
    node_right_boot_33.position.set(0.38, 0.53, 0.2);
    node_right_boot_33.rotation.set(0.0, 0.0, 0.0);
    node_right_boot_33.scale.set(0.68, 0.88, 1.05);
  }
  node_right_boot_33.userData.sculptComponent = {"id": "right-boot", "name": "Right tan work boot", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right tan work boot has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.38, 0.53, 0.2], "localEnd": [0.38, 1.4100000000000001, 0.2], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 0.88, "depth": 1.05, "units": "world", "confidence": 0.92}, "transform": {"position": [0.38, 0.53, 0.2], "rotation": [0, 0, 0], "scale": [0.68, 0.88, 1.05]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.44, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-boot-tip", "position": [0, 0.44, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Right tan work boot."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-boot", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "boot"}}, "material": "boot", "materialLayers": ["boot"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(141, 104, 65, 1)", "secondaryAlbedo": "rgba(116, 85, 53, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(116, 85, 53, 1)"}, {"at": 1, "color": "rgba(141, 104, 65, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_boot_33.userData.actionProfile = {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.44, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-boot-tip", "position": [0, 0.44, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Right tan work boot."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-boot", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "boot"}};
  (nodes["root"] ?? root).add(node_right_boot_33);
  nodes["right-boot"] = node_right_boot_33;
  const mesh_right_boot_33Geometry = endpoint_right_boot_33
    ? new THREE.CylinderGeometry(endpoint_right_boot_33.endRadius, endpoint_right_boot_33.baseRadius, endpoint_right_boot_33.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_right_boot_33 = new THREE.Mesh(
    mesh_right_boot_33Geometry,
    materialMap["boot"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_boot_33.name = "Right tan work boot";
  if (endpoint_right_boot_33) {
    mesh_right_boot_33.position.copy(endpoint_right_boot_33.midpoint);
    mesh_right_boot_33.quaternion.copy(endpoint_right_boot_33.quaternion);
  }
  mesh_right_boot_33.castShadow = options.castShadow ?? true;
  mesh_right_boot_33.receiveShadow = options.receiveShadow ?? true;
  mesh_right_boot_33.userData.sculptComponent = {"id": "right-boot", "name": "Right tan work boot", "level": "meso", "role": "appendage", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right tan work boot has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.38, 0.53, 0.2], "localEnd": [0.38, 1.4100000000000001, 0.2], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.30600000000000005, "endRadius": 0.2584, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.68, "height": 0.88, "depth": 1.05, "units": "world", "confidence": 0.92}, "transform": {"position": [0.38, 0.53, 0.2], "rotation": [0, 0, 0], "scale": [0.68, 0.88, 1.05]}, "actionProfile": {"animationRole": "appendage", "pivot": {"mode": "joint-root", "localPosition": [0, -0.44, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-boot-tip", "position": [0, 0.44, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Right tan work boot."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-boot", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "boot"}}, "material": "boot", "materialLayers": ["boot"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(141, 104, 65, 1)", "secondaryAlbedo": "rgba(116, 85, 53, 1)", "materialClass": "fabric", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(116, 85, 53, 1)"}, {"at": 1, "color": "rgba(141, 104, 65, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_boot_33.add(mesh_right_boot_33);
  meshes["right-boot"] = mesh_right_boot_33;
  colliders["right-boot"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.68, 0.88, 1.05], "isTrigger": false, "notes": "Simplified gameplay collider for Right tan work boot."};
  destructionGroups["right-boot"] ??= [];
  destructionGroups["right-boot"].push(node_right_boot_33);
  const socket_right_boot_right_boot_tip_0 = new THREE.Object3D();
  socket_right_boot_right_boot_tip_0.name = "right-boot-tip";
  socket_right_boot_right_boot_tip_0.position.set(0.0, 0.44, 0.0);
  socket_right_boot_right_boot_tip_0.rotation.set(0, 0, 0);
  socket_right_boot_right_boot_tip_0.userData.socket = {"id": "right-boot-tip", "position": [0, 0.44, 0]};
  node_right_boot_33.add(socket_right_boot_right_boot_tip_0);
  sockets["right-boot:right-boot-tip"] = socket_right_boot_right_boot_tip_0;

  const attachment_left_sole_34 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.38, 0.12, 0.23], "localEnd": [-0.38, 0.33999999999999997, 0.23], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.333, "endRadius": 0.2812, "evidenceRefs": ["full-object"]};
  const endpoint_left_sole_34 = makeAttachmentEndpoint(attachment_left_sole_34);
  const node_left_sole_34 = new THREE.Group();
  node_left_sole_34.name = "Left dark boot sole__pivot";
  if (endpoint_left_sole_34) {
    node_left_sole_34.position.copy(endpoint_left_sole_34.start);
    node_left_sole_34.rotation.set(0, 0, 0);
    node_left_sole_34.scale.set(1, 1, 1);
  } else {
    node_left_sole_34.position.set(-0.38, 0.12, 0.23);
    node_left_sole_34.rotation.set(0.0, 0.0, 0.0);
    node_left_sole_34.scale.set(0.74, 0.22, 1.12);
  }
  node_left_sole_34.userData.sculptComponent = {"id": "left-sole", "name": "Left dark boot sole", "level": "meso", "role": "support", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left dark boot sole has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.38, 0.12, 0.23], "localEnd": [-0.38, 0.33999999999999997, 0.23], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.333, "endRadius": 0.2812, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.74, "height": 0.22, "depth": 1.12, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.38, 0.12, 0.23], "rotation": [0, 0, 0], "scale": [0.74, 0.22, 1.12]}, "actionProfile": {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.11, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-sole-tip", "position": [0, 0.11, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Left dark boot sole."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-sole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "sole"}}, "material": "sole", "materialLayers": ["sole"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "boot-sole-ridge", "type": "ridge", "description": "Thick projecting sole and defined heel", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(32, 32, 30, 1)", "secondaryAlbedo": "rgba(26, 26, 25, 1)", "materialClass": "rubber", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(26, 26, 25, 1)"}, {"at": 1, "color": "rgba(32, 32, 30, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_sole_34.userData.actionProfile = {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.11, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-sole-tip", "position": [0, 0.11, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Left dark boot sole."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-sole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "sole"}};
  (nodes["root"] ?? root).add(node_left_sole_34);
  nodes["left-sole"] = node_left_sole_34;
  const mesh_left_sole_34Geometry = endpoint_left_sole_34
    ? new THREE.CylinderGeometry(endpoint_left_sole_34.endRadius, endpoint_left_sole_34.baseRadius, endpoint_left_sole_34.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_left_sole_34 = new THREE.Mesh(
    mesh_left_sole_34Geometry,
    materialMap["sole"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_sole_34.name = "Left dark boot sole";
  if (endpoint_left_sole_34) {
    mesh_left_sole_34.position.copy(endpoint_left_sole_34.midpoint);
    mesh_left_sole_34.quaternion.copy(endpoint_left_sole_34.quaternion);
  }
  mesh_left_sole_34.castShadow = options.castShadow ?? true;
  mesh_left_sole_34.receiveShadow = options.receiveShadow ?? true;
  mesh_left_sole_34.userData.sculptComponent = {"id": "left-sole", "name": "Left dark boot sole", "level": "meso", "role": "support", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left dark boot sole has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.38, 0.12, 0.23], "localEnd": [-0.38, 0.33999999999999997, 0.23], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.333, "endRadius": 0.2812, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.74, "height": 0.22, "depth": 1.12, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.38, 0.12, 0.23], "rotation": [0, 0, 0], "scale": [0.74, 0.22, 1.12]}, "actionProfile": {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.11, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-sole-tip", "position": [0, 0.11, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Left dark boot sole."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-sole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "sole"}}, "material": "sole", "materialLayers": ["sole"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "boot-sole-ridge", "type": "ridge", "description": "Thick projecting sole and defined heel", "evidenceRefs": ["full-object"], "confidence": 0.94}], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(32, 32, 30, 1)", "secondaryAlbedo": "rgba(26, 26, 25, 1)", "materialClass": "rubber", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(26, 26, 25, 1)"}, {"at": 1, "color": "rgba(32, 32, 30, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_sole_34.add(mesh_left_sole_34);
  meshes["left-sole"] = mesh_left_sole_34;
  colliders["left-sole"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Left dark boot sole."};
  destructionGroups["left-sole"] ??= [];
  destructionGroups["left-sole"].push(node_left_sole_34);
  const socket_left_sole_left_sole_tip_0 = new THREE.Object3D();
  socket_left_sole_left_sole_tip_0.name = "left-sole-tip";
  socket_left_sole_left_sole_tip_0.position.set(0.0, 0.11, 0.0);
  socket_left_sole_left_sole_tip_0.rotation.set(0, 0, 0);
  socket_left_sole_left_sole_tip_0.userData.socket = {"id": "left-sole-tip", "position": [0, 0.11, 0]};
  node_left_sole_34.add(socket_left_sole_left_sole_tip_0);
  sockets["left-sole:left-sole-tip"] = socket_left_sole_left_sole_tip_0;

  const attachment_right_sole_35 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.38, 0.12, 0.23], "localEnd": [0.38, 0.33999999999999997, 0.23], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.333, "endRadius": 0.2812, "evidenceRefs": ["full-object"]};
  const endpoint_right_sole_35 = makeAttachmentEndpoint(attachment_right_sole_35);
  const node_right_sole_35 = new THREE.Group();
  node_right_sole_35.name = "Right dark boot sole__pivot";
  if (endpoint_right_sole_35) {
    node_right_sole_35.position.copy(endpoint_right_sole_35.start);
    node_right_sole_35.rotation.set(0, 0, 0);
    node_right_sole_35.scale.set(1, 1, 1);
  } else {
    node_right_sole_35.position.set(0.38, 0.12, 0.23);
    node_right_sole_35.rotation.set(0.0, 0.0, 0.0);
    node_right_sole_35.scale.set(0.74, 0.22, 1.12);
  }
  node_right_sole_35.userData.sculptComponent = {"id": "right-sole", "name": "Right dark boot sole", "level": "meso", "role": "support", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right dark boot sole has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.38, 0.12, 0.23], "localEnd": [0.38, 0.33999999999999997, 0.23], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.333, "endRadius": 0.2812, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.74, "height": 0.22, "depth": 1.12, "units": "world", "confidence": 0.92}, "transform": {"position": [0.38, 0.12, 0.23], "rotation": [0, 0, 0], "scale": [0.74, 0.22, 1.12]}, "actionProfile": {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.11, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-sole-tip", "position": [0, 0.11, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Right dark boot sole."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-sole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "sole"}}, "material": "sole", "materialLayers": ["sole"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(32, 32, 30, 1)", "secondaryAlbedo": "rgba(26, 26, 25, 1)", "materialClass": "rubber", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(26, 26, 25, 1)"}, {"at": 1, "color": "rgba(32, 32, 30, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_sole_35.userData.actionProfile = {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.11, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-sole-tip", "position": [0, 0.11, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Right dark boot sole."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-sole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "sole"}};
  (nodes["root"] ?? root).add(node_right_sole_35);
  nodes["right-sole"] = node_right_sole_35;
  const mesh_right_sole_35Geometry = endpoint_right_sole_35
    ? new THREE.CylinderGeometry(endpoint_right_sole_35.endRadius, endpoint_right_sole_35.baseRadius, endpoint_right_sole_35.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_right_sole_35 = new THREE.Mesh(
    mesh_right_sole_35Geometry,
    materialMap["sole"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_sole_35.name = "Right dark boot sole";
  if (endpoint_right_sole_35) {
    mesh_right_sole_35.position.copy(endpoint_right_sole_35.midpoint);
    mesh_right_sole_35.quaternion.copy(endpoint_right_sole_35.quaternion);
  }
  mesh_right_sole_35.castShadow = options.castShadow ?? true;
  mesh_right_sole_35.receiveShadow = options.receiveShadow ?? true;
  mesh_right_sole_35.userData.sculptComponent = {"id": "right-sole", "name": "Right dark boot sole", "level": "meso", "role": "support", "importance": 0.78, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right dark boot sole has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.38, 0.12, 0.23], "localEnd": [0.38, 0.33999999999999997, 0.23], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.333, "endRadius": 0.2812, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.74, "height": 0.22, "depth": 1.12, "units": "world", "confidence": 0.92}, "transform": {"position": [0.38, 0.12, 0.23], "rotation": [0, 0, 0], "scale": [0.74, 0.22, 1.12]}, "actionProfile": {"animationRole": "support", "pivot": {"mode": "joint-root", "localPosition": [0, -0.11, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-sole-tip", "position": [0, 0.11, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Right dark boot sole."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-sole", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "sole"}}, "material": "sole", "materialLayers": ["sole"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "refined", "colorMaterialRecipe": {"dominantAlbedo": "rgba(32, 32, 30, 1)", "secondaryAlbedo": "rgba(26, 26, 25, 1)", "materialClass": "rubber", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(26, 26, 25, 1)"}, {"at": 1, "color": "rgba(32, 32, 30, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_sole_35.add(mesh_right_sole_35);
  meshes["right-sole"] = mesh_right_sole_35;
  colliders["right-sole"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.74, 0.22, 1.12], "isTrigger": false, "notes": "Simplified gameplay collider for Right dark boot sole."};
  destructionGroups["right-sole"] ??= [];
  destructionGroups["right-sole"].push(node_right_sole_35);
  const socket_right_sole_right_sole_tip_0 = new THREE.Object3D();
  socket_right_sole_right_sole_tip_0.name = "right-sole-tip";
  socket_right_sole_right_sole_tip_0.position.set(0.0, 0.11, 0.0);
  socket_right_sole_right_sole_tip_0.rotation.set(0, 0, 0);
  socket_right_sole_right_sole_tip_0.userData.socket = {"id": "right-sole-tip", "position": [0, 0.11, 0]};
  node_right_sole_35.add(socket_right_sole_right_sole_tip_0);
  sockets["right-sole:right-sole-tip"] = socket_right_sole_right_sole_tip_0;

  const attachment_left_eye_36 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.2, 6.24, 0.43], "localEnd": [-0.2, 6.3500000000000005, 0.43], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.036000000000000004, "endRadius": 0.0304, "evidenceRefs": ["full-object"]};
  const endpoint_left_eye_36 = makeAttachmentEndpoint(attachment_left_eye_36);
  const node_left_eye_36 = new THREE.Group();
  node_left_eye_36.name = "Left eye__pivot";
  if (endpoint_left_eye_36) {
    node_left_eye_36.position.copy(endpoint_left_eye_36.start);
    node_left_eye_36.rotation.set(0, 0, 0);
    node_left_eye_36.scale.set(1, 1, 1);
  } else {
    node_left_eye_36.position.set(-0.2, 6.24, 0.43);
    node_left_eye_36.rotation.set(0.0, 0.0, 0.0);
    node_left_eye_36.scale.set(0.18, 0.11, 0.08);
  }
  node_left_eye_36.userData.sculptComponent = {"id": "left-eye", "name": "Left eye", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Left eye has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.2, 6.24, 0.43], "localEnd": [-0.2, 6.3500000000000005, 0.43], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.036000000000000004, "endRadius": 0.0304, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.18, "height": 0.11, "depth": 0.08, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.2, 6.24, 0.43], "rotation": [0, 0, 0], "scale": [0.18, 0.11, 0.08]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.055, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-eye-tip", "position": [0, 0.055, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Left eye."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-eye", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "eye"}}, "material": "eye", "materialLayers": ["eye"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(58, 37, 26, 1)", "secondaryAlbedo": "rgba(48, 30, 21, 1)", "materialClass": "glass", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(48, 30, 21, 1)"}, {"at": 1, "color": "rgba(58, 37, 26, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_eye_36.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.055, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-eye-tip", "position": [0, 0.055, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Left eye."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-eye", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "eye"}};
  (nodes["root"] ?? root).add(node_left_eye_36);
  nodes["left-eye"] = node_left_eye_36;
  const mesh_left_eye_36Geometry = endpoint_left_eye_36
    ? new THREE.CylinderGeometry(endpoint_left_eye_36.endRadius, endpoint_left_eye_36.baseRadius, endpoint_left_eye_36.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_left_eye_36 = new THREE.Mesh(
    mesh_left_eye_36Geometry,
    materialMap["eye"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_eye_36.name = "Left eye";
  if (endpoint_left_eye_36) {
    mesh_left_eye_36.position.copy(endpoint_left_eye_36.midpoint);
    mesh_left_eye_36.quaternion.copy(endpoint_left_eye_36.quaternion);
  }
  mesh_left_eye_36.castShadow = options.castShadow ?? true;
  mesh_left_eye_36.receiveShadow = options.receiveShadow ?? true;
  mesh_left_eye_36.userData.sculptComponent = {"id": "left-eye", "name": "Left eye", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Left eye has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.2, 6.24, 0.43], "localEnd": [-0.2, 6.3500000000000005, 0.43], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.036000000000000004, "endRadius": 0.0304, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.18, "height": 0.11, "depth": 0.08, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.2, 6.24, 0.43], "rotation": [0, 0, 0], "scale": [0.18, 0.11, 0.08]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.055, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-eye-tip", "position": [0, 0.055, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Left eye."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-eye", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "eye"}}, "material": "eye", "materialLayers": ["eye"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(58, 37, 26, 1)", "secondaryAlbedo": "rgba(48, 30, 21, 1)", "materialClass": "glass", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(48, 30, 21, 1)"}, {"at": 1, "color": "rgba(58, 37, 26, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_eye_36.add(mesh_left_eye_36);
  meshes["left-eye"] = mesh_left_eye_36;
  colliders["left-eye"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Left eye."};
  destructionGroups["left-eye"] ??= [];
  destructionGroups["left-eye"].push(node_left_eye_36);
  const socket_left_eye_left_eye_tip_0 = new THREE.Object3D();
  socket_left_eye_left_eye_tip_0.name = "left-eye-tip";
  socket_left_eye_left_eye_tip_0.position.set(0.0, 0.055, 0.0);
  socket_left_eye_left_eye_tip_0.rotation.set(0, 0, 0);
  socket_left_eye_left_eye_tip_0.userData.socket = {"id": "left-eye-tip", "position": [0, 0.055, 0]};
  node_left_eye_36.add(socket_left_eye_left_eye_tip_0);
  sockets["left-eye:left-eye-tip"] = socket_left_eye_left_eye_tip_0;

  const attachment_right_eye_37 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.2, 6.24, 0.43], "localEnd": [0.2, 6.3500000000000005, 0.43], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.036000000000000004, "endRadius": 0.0304, "evidenceRefs": ["full-object"]};
  const endpoint_right_eye_37 = makeAttachmentEndpoint(attachment_right_eye_37);
  const node_right_eye_37 = new THREE.Group();
  node_right_eye_37.name = "Right eye__pivot";
  if (endpoint_right_eye_37) {
    node_right_eye_37.position.copy(endpoint_right_eye_37.start);
    node_right_eye_37.rotation.set(0, 0, 0);
    node_right_eye_37.scale.set(1, 1, 1);
  } else {
    node_right_eye_37.position.set(0.2, 6.24, 0.43);
    node_right_eye_37.rotation.set(0.0, 0.0, 0.0);
    node_right_eye_37.scale.set(0.18, 0.11, 0.08);
  }
  node_right_eye_37.userData.sculptComponent = {"id": "right-eye", "name": "Right eye", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Right eye has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.2, 6.24, 0.43], "localEnd": [0.2, 6.3500000000000005, 0.43], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.036000000000000004, "endRadius": 0.0304, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.18, "height": 0.11, "depth": 0.08, "units": "world", "confidence": 0.92}, "transform": {"position": [0.2, 6.24, 0.43], "rotation": [0, 0, 0], "scale": [0.18, 0.11, 0.08]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.055, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-eye-tip", "position": [0, 0.055, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Right eye."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-eye", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "eye"}}, "material": "eye", "materialLayers": ["eye"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(58, 37, 26, 1)", "secondaryAlbedo": "rgba(48, 30, 21, 1)", "materialClass": "glass", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(48, 30, 21, 1)"}, {"at": 1, "color": "rgba(58, 37, 26, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_eye_37.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.055, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-eye-tip", "position": [0, 0.055, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Right eye."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-eye", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "eye"}};
  (nodes["root"] ?? root).add(node_right_eye_37);
  nodes["right-eye"] = node_right_eye_37;
  const mesh_right_eye_37Geometry = endpoint_right_eye_37
    ? new THREE.CylinderGeometry(endpoint_right_eye_37.endRadius, endpoint_right_eye_37.baseRadius, endpoint_right_eye_37.length, 32, 12)
    : new THREE.SphereGeometry(0.5, 64, 40);
  const mesh_right_eye_37 = new THREE.Mesh(
    mesh_right_eye_37Geometry,
    materialMap["eye"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_eye_37.name = "Right eye";
  if (endpoint_right_eye_37) {
    mesh_right_eye_37.position.copy(endpoint_right_eye_37.midpoint);
    mesh_right_eye_37.quaternion.copy(endpoint_right_eye_37.quaternion);
  }
  mesh_right_eye_37.castShadow = options.castShadow ?? true;
  mesh_right_eye_37.receiveShadow = options.receiveShadow ?? true;
  mesh_right_eye_37.userData.sculptComponent = {"id": "right-eye", "name": "Right eye", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "ellipsoid", "topologyClass": "assembled-solid", "topologyRationale": "Right eye has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.2, 6.24, 0.43], "localEnd": [0.2, 6.3500000000000005, 0.43], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.036000000000000004, "endRadius": 0.0304, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.18, "height": 0.11, "depth": 0.08, "units": "world", "confidence": 0.92}, "transform": {"position": [0.2, 6.24, 0.43], "rotation": [0, 0, 0], "scale": [0.18, 0.11, 0.08]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.055, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-eye-tip", "position": [0, 0.055, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Right eye."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-eye", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "eye"}}, "material": "eye", "materialLayers": ["eye"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(58, 37, 26, 1)", "secondaryAlbedo": "rgba(48, 30, 21, 1)", "materialClass": "glass", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(48, 30, 21, 1)"}, {"at": 1, "color": "rgba(58, 37, 26, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_eye_37.add(mesh_right_eye_37);
  meshes["right-eye"] = mesh_right_eye_37;
  colliders["right-eye"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.18, 0.11, 0.08], "isTrigger": false, "notes": "Simplified gameplay collider for Right eye."};
  destructionGroups["right-eye"] ??= [];
  destructionGroups["right-eye"].push(node_right_eye_37);
  const socket_right_eye_right_eye_tip_0 = new THREE.Object3D();
  socket_right_eye_right_eye_tip_0.name = "right-eye-tip";
  socket_right_eye_right_eye_tip_0.position.set(0.0, 0.055, 0.0);
  socket_right_eye_right_eye_tip_0.rotation.set(0, 0, 0);
  socket_right_eye_right_eye_tip_0.userData.socket = {"id": "right-eye-tip", "position": [0, 0.055, 0]};
  node_right_eye_37.add(socket_right_eye_right_eye_tip_0);
  sockets["right-eye:right-eye-tip"] = socket_right_eye_right_eye_tip_0;

  const attachment_left_brow_38 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.2, 6.38, 0.45], "localEnd": [-0.2, 6.43, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_left_brow_38 = makeAttachmentEndpoint(attachment_left_brow_38);
  const node_left_brow_38 = new THREE.Group();
  node_left_brow_38.name = "Left eyebrow__pivot";
  if (endpoint_left_brow_38) {
    node_left_brow_38.position.copy(endpoint_left_brow_38.start);
    node_left_brow_38.rotation.set(0, 0, 0);
    node_left_brow_38.scale.set(1, 1, 1);
  } else {
    node_left_brow_38.position.set(-0.2, 6.38, 0.45);
    node_left_brow_38.rotation.set(0.0, 0.0, 0.0);
    node_left_brow_38.scale.set(0.24, 0.05, 0.04);
  }
  node_left_brow_38.userData.sculptComponent = {"id": "left-brow", "name": "Left eyebrow", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left eyebrow has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.2, 6.38, 0.45], "localEnd": [-0.2, 6.43, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.24, "height": 0.05, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.2, 6.38, 0.45], "rotation": [0, 0, 0], "scale": [0.24, 0.05, 0.04]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.025, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-brow-tip", "position": [0, 0.025, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left eyebrow."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-brow", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_brow_38.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.025, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-brow-tip", "position": [0, 0.025, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left eyebrow."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-brow", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}};
  (nodes["root"] ?? root).add(node_left_brow_38);
  nodes["left-brow"] = node_left_brow_38;
  const mesh_left_brow_38Geometry = endpoint_left_brow_38
    ? new THREE.CylinderGeometry(endpoint_left_brow_38.endRadius, endpoint_left_brow_38.baseRadius, endpoint_left_brow_38.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_left_brow_38 = new THREE.Mesh(
    mesh_left_brow_38Geometry,
    materialMap["hair"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_left_brow_38.name = "Left eyebrow";
  if (endpoint_left_brow_38) {
    mesh_left_brow_38.position.copy(endpoint_left_brow_38.midpoint);
    mesh_left_brow_38.quaternion.copy(endpoint_left_brow_38.quaternion);
  }
  mesh_left_brow_38.castShadow = options.castShadow ?? true;
  mesh_left_brow_38.receiveShadow = options.receiveShadow ?? true;
  mesh_left_brow_38.userData.sculptComponent = {"id": "left-brow", "name": "Left eyebrow", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Left eyebrow has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [-0.2, 6.38, 0.45], "localEnd": [-0.2, 6.43, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.24, "height": 0.05, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [-0.2, 6.38, 0.45], "rotation": [0, 0, 0], "scale": [0.24, 0.05, 0.04]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.025, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "left-brow-tip", "position": [0, 0.025, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left eyebrow."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "left-brow", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_left_brow_38.add(mesh_left_brow_38);
  meshes["left-brow"] = mesh_left_brow_38;
  colliders["left-brow"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Left eyebrow."};
  destructionGroups["left-brow"] ??= [];
  destructionGroups["left-brow"].push(node_left_brow_38);
  const socket_left_brow_left_brow_tip_0 = new THREE.Object3D();
  socket_left_brow_left_brow_tip_0.name = "left-brow-tip";
  socket_left_brow_left_brow_tip_0.position.set(0.0, 0.025, 0.0);
  socket_left_brow_left_brow_tip_0.rotation.set(0, 0, 0);
  socket_left_brow_left_brow_tip_0.userData.socket = {"id": "left-brow-tip", "position": [0, 0.025, 0]};
  node_left_brow_38.add(socket_left_brow_left_brow_tip_0);
  sockets["left-brow:left-brow-tip"] = socket_left_brow_left_brow_tip_0;

  const attachment_right_brow_39 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.2, 6.38, 0.45], "localEnd": [0.2, 6.43, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]};
  const endpoint_right_brow_39 = makeAttachmentEndpoint(attachment_right_brow_39);
  const node_right_brow_39 = new THREE.Group();
  node_right_brow_39.name = "Right eyebrow__pivot";
  if (endpoint_right_brow_39) {
    node_right_brow_39.position.copy(endpoint_right_brow_39.start);
    node_right_brow_39.rotation.set(0, 0, 0);
    node_right_brow_39.scale.set(1, 1, 1);
  } else {
    node_right_brow_39.position.set(0.2, 6.38, 0.45);
    node_right_brow_39.rotation.set(0.0, 0.0, 0.0);
    node_right_brow_39.scale.set(0.24, 0.05, 0.04);
  }
  node_right_brow_39.userData.sculptComponent = {"id": "right-brow", "name": "Right eyebrow", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right eyebrow has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.2, 6.38, 0.45], "localEnd": [0.2, 6.43, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.24, "height": 0.05, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0.2, 6.38, 0.45], "rotation": [0, 0, 0], "scale": [0.24, 0.05, 0.04]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.025, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-brow-tip", "position": [0, 0.025, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right eyebrow."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-brow", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_brow_39.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.025, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-brow-tip", "position": [0, 0.025, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right eyebrow."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-brow", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}};
  (nodes["root"] ?? root).add(node_right_brow_39);
  nodes["right-brow"] = node_right_brow_39;
  const mesh_right_brow_39Geometry = endpoint_right_brow_39
    ? new THREE.CylinderGeometry(endpoint_right_brow_39.endRadius, endpoint_right_brow_39.baseRadius, endpoint_right_brow_39.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_right_brow_39 = new THREE.Mesh(
    mesh_right_brow_39Geometry,
    materialMap["hair"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_right_brow_39.name = "Right eyebrow";
  if (endpoint_right_brow_39) {
    mesh_right_brow_39.position.copy(endpoint_right_brow_39.midpoint);
    mesh_right_brow_39.quaternion.copy(endpoint_right_brow_39.quaternion);
  }
  mesh_right_brow_39.castShadow = options.castShadow ?? true;
  mesh_right_brow_39.receiveShadow = options.receiveShadow ?? true;
  mesh_right_brow_39.userData.sculptComponent = {"id": "right-brow", "name": "Right eyebrow", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Right eyebrow has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0.2, 6.38, 0.45], "localEnd": [0.2, 6.43, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02, "endRadius": 0.0152, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.24, "height": 0.05, "depth": 0.04, "units": "world", "confidence": 0.92}, "transform": {"position": [0.2, 6.38, 0.45], "rotation": [0, 0, 0], "scale": [0.24, 0.05, 0.04]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.025, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "right-brow-tip", "position": [0, 0.025, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right eyebrow."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "right-brow", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "hair"}}, "material": "hair", "materialLayers": ["hair"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(46, 33, 27, 1)", "secondaryAlbedo": "rgba(38, 27, 22, 1)", "materialClass": "unknown", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(38, 27, 22, 1)"}, {"at": 1, "color": "rgba(46, 33, 27, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_right_brow_39.add(mesh_right_brow_39);
  meshes["right-brow"] = mesh_right_brow_39;
  colliders["right-brow"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.24, 0.05, 0.04], "isTrigger": false, "notes": "Simplified gameplay collider for Right eyebrow."};
  destructionGroups["right-brow"] ??= [];
  destructionGroups["right-brow"].push(node_right_brow_39);
  const socket_right_brow_right_brow_tip_0 = new THREE.Object3D();
  socket_right_brow_right_brow_tip_0.name = "right-brow-tip";
  socket_right_brow_right_brow_tip_0.position.set(0.0, 0.025, 0.0);
  socket_right_brow_right_brow_tip_0.rotation.set(0, 0, 0);
  socket_right_brow_right_brow_tip_0.userData.socket = {"id": "right-brow-tip", "position": [0, 0.025, 0]};
  node_right_brow_39.add(socket_right_brow_right_brow_tip_0);
  sockets["right-brow:right-brow-tip"] = socket_right_brow_right_brow_tip_0;

  const attachment_nose_40 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.08, 0.49], "localEnd": [0, 6.36, 0.49], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.07200000000000001, "endRadius": 0.0608, "evidenceRefs": ["full-object"]};
  const endpoint_nose_40 = makeAttachmentEndpoint(attachment_nose_40);
  const node_nose_40 = new THREE.Group();
  node_nose_40.name = "Small tapered nose__pivot";
  if (endpoint_nose_40) {
    node_nose_40.position.copy(endpoint_nose_40.start);
    node_nose_40.rotation.set(0, 0, 0);
    node_nose_40.scale.set(1, 1, 1);
  } else {
    node_nose_40.position.set(0.0, 6.08, 0.49);
    node_nose_40.rotation.set(0.0, 0.0, 0.0);
    node_nose_40.scale.set(0.16, 0.28, 0.16);
  }
  node_nose_40.userData.sculptComponent = {"id": "nose", "name": "Small tapered nose", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Small tapered nose has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.08, 0.49], "localEnd": [0, 6.36, 0.49], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.07200000000000001, "endRadius": 0.0608, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.16, "height": 0.28, "depth": 0.16, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.08, 0.49], "rotation": [0, 0, 0], "scale": [0.16, 0.28, 0.16]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "nose-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.16, 0.28, 0.16], "isTrigger": false, "notes": "Simplified gameplay collider for Small tapered nose."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "nose", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_nose_40.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "nose-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.16, 0.28, 0.16], "isTrigger": false, "notes": "Simplified gameplay collider for Small tapered nose."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "nose", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}};
  (nodes["root"] ?? root).add(node_nose_40);
  nodes["nose"] = node_nose_40;
  const mesh_nose_40Geometry = endpoint_nose_40
    ? new THREE.CylinderGeometry(endpoint_nose_40.endRadius, endpoint_nose_40.baseRadius, endpoint_nose_40.length, 32, 12)
    : new THREE.ConeGeometry(0.5, 1, 48, 16);
  const mesh_nose_40 = new THREE.Mesh(
    mesh_nose_40Geometry,
    materialMap["skin"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_nose_40.name = "Small tapered nose";
  if (endpoint_nose_40) {
    mesh_nose_40.position.copy(endpoint_nose_40.midpoint);
    mesh_nose_40.quaternion.copy(endpoint_nose_40.quaternion);
  }
  mesh_nose_40.castShadow = options.castShadow ?? true;
  mesh_nose_40.receiveShadow = options.receiveShadow ?? true;
  mesh_nose_40.userData.sculptComponent = {"id": "nose", "name": "Small tapered nose", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "cone", "topologyClass": "assembled-solid", "topologyRationale": "Small tapered nose has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "faceted", "bevelRadius": 0, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 6.08, 0.49], "localEnd": [0, 6.36, 0.49], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.07200000000000001, "endRadius": 0.0608, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.16, "height": 0.28, "depth": 0.16, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 6.08, 0.49], "rotation": [0, 0, 0], "scale": [0.16, 0.28, 0.16]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.14, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "nose-tip", "position": [0, 0.14, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.16, 0.28, 0.16], "isTrigger": false, "notes": "Simplified gameplay collider for Small tapered nose."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "nose", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "skin"}}, "material": "skin", "materialLayers": ["skin"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(200, 143, 104, 1)", "secondaryAlbedo": "rgba(164, 117, 85, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(164, 117, 85, 1)"}, {"at": 1, "color": "rgba(200, 143, 104, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_nose_40.add(mesh_nose_40);
  meshes["nose"] = mesh_nose_40;
  colliders["nose"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.16, 0.28, 0.16], "isTrigger": false, "notes": "Simplified gameplay collider for Small tapered nose."};
  destructionGroups["nose"] ??= [];
  destructionGroups["nose"].push(node_nose_40);
  const socket_nose_nose_tip_0 = new THREE.Object3D();
  socket_nose_nose_tip_0.name = "nose-tip";
  socket_nose_nose_tip_0.position.set(0.0, 0.14, 0.0);
  socket_nose_nose_tip_0.rotation.set(0, 0, 0);
  socket_nose_nose_tip_0.userData.socket = {"id": "nose-tip", "position": [0, 0.14, 0]};
  node_nose_40.add(socket_nose_nose_tip_0);
  sockets["nose:nose-tip"] = socket_nose_nose_tip_0;

  const attachment_mouth_41 = {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.92, 0.45], "localEnd": [0, 5.975, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02475, "endRadius": 0.020900000000000002, "evidenceRefs": ["full-object"]};
  const endpoint_mouth_41 = makeAttachmentEndpoint(attachment_mouth_41);
  const node_mouth_41 = new THREE.Group();
  node_mouth_41.name = "Neutral closed lips__pivot";
  if (endpoint_mouth_41) {
    node_mouth_41.position.copy(endpoint_mouth_41.start);
    node_mouth_41.rotation.set(0, 0, 0);
    node_mouth_41.scale.set(1, 1, 1);
  } else {
    node_mouth_41.position.set(0.0, 5.92, 0.45);
    node_mouth_41.rotation.set(0.0, 0.0, 0.0);
    node_mouth_41.scale.set(0.28, 0.055, 0.055);
  }
  node_mouth_41.userData.sculptComponent = {"id": "mouth", "name": "Neutral closed lips", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Neutral closed lips has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.92, 0.45], "localEnd": [0, 5.975, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02475, "endRadius": 0.020900000000000002, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.28, "height": 0.055, "depth": 0.055, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 5.92, 0.45], "rotation": [0, 0, 0], "scale": [0.28, 0.055, 0.055]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.0275, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "mouth-tip", "position": [0, 0.0275, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.28, 0.055, 0.055], "isTrigger": false, "notes": "Simplified gameplay collider for Neutral closed lips."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "mouth", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "lips"}}, "material": "lips", "materialLayers": ["lips"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(169, 103, 93, 1)", "secondaryAlbedo": "rgba(139, 84, 76, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(139, 84, 76, 1)"}, {"at": 1, "color": "rgba(169, 103, 93, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_mouth_41.userData.actionProfile = {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.0275, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "mouth-tip", "position": [0, 0.0275, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.28, 0.055, 0.055], "isTrigger": false, "notes": "Simplified gameplay collider for Neutral closed lips."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "mouth", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "lips"}};
  (nodes["root"] ?? root).add(node_mouth_41);
  nodes["mouth"] = node_mouth_41;
  const mesh_mouth_41Geometry = endpoint_mouth_41
    ? new THREE.CylinderGeometry(endpoint_mouth_41.endRadius, endpoint_mouth_41.baseRadius, endpoint_mouth_41.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_mouth_41 = new THREE.Mesh(
    mesh_mouth_41Geometry,
    materialMap["lips"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_mouth_41.name = "Neutral closed lips";
  if (endpoint_mouth_41) {
    mesh_mouth_41.position.copy(endpoint_mouth_41.midpoint);
    mesh_mouth_41.quaternion.copy(endpoint_mouth_41.quaternion);
  }
  mesh_mouth_41.castShadow = options.castShadow ?? true;
  mesh_mouth_41.receiveShadow = options.receiveShadow ?? true;
  mesh_mouth_41.userData.sculptComponent = {"id": "mouth", "name": "Neutral closed lips", "level": "micro", "role": "detail", "importance": 0.52, "confidence": 0.92, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Neutral closed lips has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.", "geometryDescriptor": {"topologyIntent": "faceted low-poly real-time character part", "edgeTreatment": {"type": "chamfer", "bevelRadius": 0.025, "segments": 1}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "intentional flat/faceted normals with stable silhouette"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "root-surface", "localStart": [0, 5.92, 0.45], "localEnd": [0, 5.975, 0.45], "contactType": "overlap", "overlap": 0.04, "gapTolerance": 0.015, "baseRadius": 0.02475, "endRadius": 0.020900000000000002, "evidenceRefs": ["full-object"]}, "dimensions": {"width": 0.28, "height": 0.055, "depth": 0.055, "units": "world", "confidence": 0.92}, "transform": {"position": [0, 5.92, 0.45], "rotation": [0, 0, 0], "scale": [0.28, 0.055, 0.055]}, "actionProfile": {"animationRole": "detail", "pivot": {"mode": "joint-root", "localPosition": [0, -0.0275, 0], "axis": [0, 0, 1], "confidence": 0.9}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": false}, "sockets": [{"id": "mouth-tip", "position": [0, 0.0275, 0]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [0.28, 0.055, 0.055], "isTrigger": false, "notes": "Simplified gameplay collider for Neutral closed lips."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "mouth", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0, "debrisMaterial": "lips"}}, "material": "lips", "materialLayers": ["lips"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.12, "microRoughness": 0.06, "bumpAmplitude": 0.006, "normalPattern": "independent low-amplitude procedural field", "displacementPattern": "none", "occlusionPattern": "joint-and-seam cavity bias", "edgeWearPattern": "none", "notes": "Meso form is geometric; micro breakup remains subtle to preserve the low-poly style."}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "detail", "colorMaterialRecipe": {"dominantAlbedo": "rgba(169, 103, 93, 1)", "secondaryAlbedo": "rgba(139, 84, 76, 1)", "materialClass": "skin", "materialClassConfidence": 0.92, "colorGradient": {"type": "linear", "stops": [{"at": 0, "color": "rgba(139, 84, 76, 1)"}, {"at": 1, "color": "rgba(169, 103, 93, 1)"}]}, "evidenceRefs": ["full-object"]}};
  node_mouth_41.add(mesh_mouth_41);
  meshes["mouth"] = mesh_mouth_41;
  colliders["mouth"] = {"type": "box", "offset": [0, 0, 0], "scale": [0.28, 0.055, 0.055], "isTrigger": false, "notes": "Simplified gameplay collider for Neutral closed lips."};
  destructionGroups["mouth"] ??= [];
  destructionGroups["mouth"].push(node_mouth_41);
  const socket_mouth_mouth_tip_0 = new THREE.Object3D();
  socket_mouth_mouth_tip_0.name = "mouth-tip";
  socket_mouth_mouth_tip_0.position.set(0.0, 0.0275, 0.0);
  socket_mouth_mouth_tip_0.rotation.set(0, 0, 0);
  socket_mouth_mouth_tip_0.userData.socket = {"id": "mouth-tip", "position": [0, 0.0275, 0]};
  node_mouth_41.add(socket_mouth_mouth_tip_0);
  sockets["mouth:mouth-tip"] = socket_mouth_mouth_tip_0;

  root.userData.sculptRuntime = { nodes, meshes, sockets, colliders, destructionGroups } satisfies ProceduralModelRuntime;
  root.userData.lookDevTargets = {"qualityPriority": "stylized-realtime", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "independentMapChannels": ["procedural-albedo", "procedural-roughness", "procedural-ao"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "acceptedLimitation": "Flat-color low-poly reference does not justify image-projected PBR textures."}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim light", "ACES tone mapping", "exposure", "contact shadow"], "mustAvoid": ["ambient-only lighting", "clipped helmet highlights", "missing foot contact shadows"]}, "screenshotReview": ["Front silhouette against isolated front crop.", "Side depth and ponytail against admitted profile crop.", "Back vest-band continuity against admitted back crop.", "Grazing-light check for helmet ribs, vest trim, cargo pockets, and boot soles."]};
  root.userData.actionReadiness = {
    note: 'Use root.userData.sculptRuntime.nodes for transforms, sockets for attachments, colliders for physics proxies, and destructionGroups for breakable sets.',
  };
  return root;
}

export function createConstructionWorkerAvatarLookDevLights(
  mode: 'neutral' | 'grazing' | 'reference' = 'neutral',
): THREE.Group {
  const lights = new THREE.Group();
  lights.name = "Construction Worker Avatar look-dev lights";
  const hemi = new THREE.HemisphereLight(
    mode === 'reference' ? 0xfff0d6 : 0xf2f4ff,
    0x363b42,
    mode === 'grazing' ? 0.28 : mode === 'reference' ? 0.72 : 0.85,
  );
  lights.add(hemi);
  const key = new THREE.DirectionalLight(
    mode === 'reference' ? 0xffcf8a : 0xfff4e8,
    mode === 'grazing' ? 4.2 : mode === 'reference' ? 2.6 : 2.15,
  );
  if (mode === 'grazing') key.position.set(7.5, 1.1, 4.0);
  else if (mode === 'reference') key.position.set(-4.5, 7.5, 5.0);
  else key.position.set(-4.0, 6.0, 5.5);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.bias = -0.00025;
  key.shadow.normalBias = 0.018;
  key.shadow.radius = 7;
  key.shadow.blurSamples = 24;
  key.shadow.camera.near = 0.5;
  key.shadow.camera.far = 30;
  key.shadow.camera.left = -2.6;
  key.shadow.camera.right = 2.6;
  key.shadow.camera.top = 2.6;
  key.shadow.camera.bottom = -2.6;
  key.shadow.camera.updateProjectionMatrix();
  lights.add(key);
  const fill = new THREE.DirectionalLight(0xa8c4ff, mode === 'grazing' ? 0.12 : 0.42);
  fill.position.set(4.0, 3.0, 3.5);
  lights.add(fill);
  const rim = new THREE.DirectionalLight(0xfff1c4, mode === 'grazing' ? 0.28 : 0.85);
  rim.position.set(0.5, 4.5, -6.0);
  lights.add(rim);
  lights.userData.reviewMode = mode;
  lights.userData.lightingFromPhoto = [{"id": "key", "type": "directional key light", "color": "#FFFFFF", "direction": [0.55, 1, 0.7], "intensity": 2.2, "notes": "Soft high front-right key; ACES filmic tone mapping at exposure 1.0."}, {"id": "fill", "type": "cool directional fill light", "color": "#77BDE8", "direction": [-0.7, 0.5, 0.5], "intensity": 0.8, "notes": "Preserves facial and trouser shadow detail without flattening the low-poly planes."}, {"id": "rim", "type": "warm rim and contact-shadow support", "color": "#FFD59A", "direction": [0.2, 0.7, -0.8], "intensity": 1.4, "notes": "Separates helmet and ponytail from the background; ground contact shadow and AO anchor both soles."}];
  lights.userData.lookDevTargets = {"qualityPriority": "stylized-realtime", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "independentMapChannels": ["procedural-albedo", "procedural-roughness", "procedural-ao"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "acceptedLimitation": "Flat-color low-poly reference does not justify image-projected PBR textures."}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim light", "ACES tone mapping", "exposure", "contact shadow"], "mustAvoid": ["ambient-only lighting", "clipped helmet highlights", "missing foot contact shadows"]}, "screenshotReview": ["Front silhouette against isolated front crop.", "Side depth and ponytail against admitted profile crop.", "Back vest-band continuity against admitted back crop.", "Grazing-light check for helmet ribs, vest trim, cargo pockets, and boot soles."]};
  return lights;
}

// PBR materials (clearcoat/iridescence/transmission/anisotropy) need an environment
// map to visually behave as intended — call this once per renderer and assign the
// result to scene.environment before rendering. No external HDR asset required.
export function createConstructionWorkerAvatarEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const texture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  return texture;
}

// Plan 1.3 §3.2 — auto-framing by bounding box. The Divine Eye can only compare a
// render to the reference if the object is FRAMED consistently (an object framed
// differently scores as wrong even when its shape is right). This positions the camera
// deterministically from the object's bounding box so it fills the frame at a stable
// margin, and sets near/far to the object scale. Call after adding the model to the
// scene, and again on resize (after updating camera.aspect).
export function frameConstructionWorkerAvatarCamera(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
  options: { margin?: number; azimuthDeg?: number; elevationDeg?: number } = {},
): void {
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const margin = options.margin ?? 1.15;
  const maxDim = Math.max(size.x, size.y, size.z) * margin;
  const fov = (camera.fov * Math.PI) / 180;
  // distance so the largest object dimension fits vertically in the frame
  const distance = (maxDim / 2) / Math.tan(fov / 2);
  const az = ((options.azimuthDeg ?? 0) * Math.PI) / 180;
  const el = ((options.elevationDeg ?? 0) * Math.PI) / 180;
  const dir = new THREE.Vector3(
    Math.sin(az) * Math.cos(el),
    Math.sin(el),
    Math.cos(az) * Math.cos(el),
  );
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.near = Math.max(0.01, distance - maxDim);
  camera.far = distance + maxDim * 2;
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}

// Plan 1.3 §3.2c — PRESENTATION composer (DOF + bloom). CRITICAL (R-POSTFX): this is
// for the showcase/hero render ONLY. The Divine Eye's EVALUATION render MUST use a
// plain renderer with NO composer — bloom blows highlights and DOF blurs edges, which
// would corrupt the deterministic IoU/DCD/edge/blowout signals. Enable dof/bloom ONLY
// when the reference photo actually exhibits them (detect_reference_effects.py authorizes).
export function createConstructionWorkerAvatarPresentationComposer(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: { dof?: boolean; bloom?: boolean; bloomStrength?: number; dofFocus?: number; dofAperture?: number } = {},
): EffectComposer {
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  if (options.dof) {
    composer.addPass(new BokehPass(scene, camera, {
      focus: options.dofFocus ?? 10.0,
      aperture: options.dofAperture ?? 0.0002,
      maxblur: 0.01,
    }));
  }
  if (options.bloom) {
    const size = new THREE.Vector2();
    renderer.getSize(size);
    composer.addPass(new UnrealBloomPass(size, options.bloomStrength ?? 0.4, 0.4, 0.85));
  }
  return composer;
}
