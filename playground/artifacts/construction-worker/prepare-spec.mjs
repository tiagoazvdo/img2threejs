import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const artifactDir = path.dirname(fileURLToPath(import.meta.url));
const specPath = path.join(artifactDir, 'construction-worker-sculpt-spec.json');
const assessmentPath = path.join(artifactDir, 'assessment.json');
const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const assessment = JSON.parse(fs.readFileSync(assessmentPath, 'utf8'));

const clone = (value) => JSON.parse(JSON.stringify(value));
const componentTemplate = clone(spec.componentTree.find((item) => item.id === 'torso'));
const materialTemplate = clone(spec.materials.find((item) => item.id === 'base'));

const materialDefinitions = {
  hidden: ['#000000', 1, 0, 'unknown'],
  skin: ['#C88F68', 0.58, 0, 'skin'],
  hair: ['#2E211B', 0.46, 0, 'unknown'],
  shirt: ['#D9D8D2', 0.82, 0, 'fabric'],
  vest: ['#D6EE2E', 0.68, 0, 'fabric'],
  reflective: ['#858A83', 0.38, 0.05, 'fabric'],
  trouser: ['#2F3235', 0.78, 0, 'fabric'],
  belt: ['#171819', 0.52, 0, 'rubber'],
  buckle: ['#8A8D88', 0.22, 0.82, 'metal'],
  boot: ['#8D6841', 0.74, 0, 'leather'],
  sole: ['#20201E', 0.88, 0, 'rubber'],
  eye: ['#3A251A', 0.12, 0, 'glass'],
  lips: ['#A9675D', 0.5, 0, 'skin'],
};

const hexToRgb = (hex) => {
  const value = hex.slice(1);
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
};

const shade = (hex, factor) => {
  const rgb = hexToRgb(hex).map((value) => Math.max(0, Math.min(255, Math.round(value * factor))));
  return `#${rgb.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
};

const rgba = (hex, alpha = 1) => {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
};

const materialOverrides = {
  vest: [
    {
      id: 'vest-reflective-vertical',
      region: 'paired front shoulder-to-waist strips',
      baseColor: '#858A83',
      roughness: 0.38,
      evidenceRef: 'full-object',
    },
    {
      id: 'vest-reflective-waist',
      region: 'continuous waist band, front and back',
      baseColor: '#858A83',
      roughness: 0.38,
      evidenceRef: 'full-object',
    },
  ],
  buckle: [
    {
      id: 'buckle-polished-edge',
      region: 'raised rectangular rim',
      roughness: 0.16,
      clearcoat: 0.5,
      evidenceRef: 'full-object',
    },
  ],
  eye: [
    {
      id: 'eye-catchlight',
      region: 'upper outer iris',
      roughness: 0.04,
      clearcoat: 1,
      evidenceRef: 'full-object',
    },
  ],
};

spec.materials = Object.entries(materialDefinitions).map(
  ([id, [color, roughness, metalness, materialClass]]) => {
    const result = clone(materialTemplate);
    result.id = id;
    result.name = id.replaceAll('-', ' ');
    result.baseColor = color;
    result.color = color;
    result.albedo = { dominant: color, secondary: [shade(color, 0.82)] };
    result.colorVariation = {
      palette: [color, shade(color, 0.82)],
      pattern: 'faceted-object-space',
      amplitude: id === 'hidden' ? 0 : 0.055,
      heightCorrelation: 0,
    };
    result.roughness = { base: roughness, variation: id === 'hidden' ? 0 : 0.08 };
    result.metalness = { base: metalness, variation: 0.02 };
    result.normal = {
      pattern: id === 'hidden' ? 'none' : 'independent-procedural-fabric-or-surface-field',
      strength: id === 'hidden' ? 0 : 0.12,
      scale: 28,
      space: 'tangent',
    };
    result.ambientOcclusion = {
      cavityStrength: id === 'hidden' ? 0 : 0.2,
      contactShadowBias: id === 'hidden' ? 0 : 0.35,
      notes: 'Independent crease and contact response; never sourced from albedo.',
    };
    result.localOverrides = materialOverrides[id] ?? [];
    result.wear = {
      edgeWear: ['boot', 'sole', 'helmet'].includes(id) ? 0.08 : 0.02,
      scratches: [],
      chips: [],
    };
    result.dirt = {
      amount: ['boot', 'sole', 'trouser'].includes(id) ? 0.08 : 0.01,
      cavityBias: 0.65,
      color: '#2F2A22',
    };
    result.notes = `Stylized low-poly ${materialClass} response sampled from the turnaround palette.`;
    result.qualityTier = id === 'hidden' ? 'utility' : 'hero-realtime';
    if (id === 'hidden') result.opacity = { base: 0 };
    return result;
  },
);

const topologyFor = (primitive, role) => {
  if (role === 'hidden') return 'material-only';
  if (primitive === 'plane-card') return 'conforming-shell';
  if (primitive === 'tube') return 'fiber-strand';
  if (['ellipsoid', 'capsule'].includes(primitive)) return 'assembled-solid';
  return 'assembled-solid';
};

const recipeFor = (materialId) => {
  const [color, , , rawClass] = materialDefinitions[materialId] ?? materialDefinitions.hidden;
  const materialClass = rawClass === 'leather' ? 'fabric' : rawClass;
  return {
    dominantAlbedo: rgba(color),
    secondaryAlbedo: rgba(shade(color, 0.82)),
    materialClass,
    materialClassConfidence: materialId === 'hidden' ? 0.7 : 0.92,
    colorGradient: {
      type: 'linear',
      stops: [
        { at: 0, color: rgba(shade(color, 0.82)) },
        { at: 1, color: rgba(color) },
      ],
    },
    evidenceRefs: ['full-object'],
  };
};

const makeAttachment = (parent, position, scale) => ({
  parentId: parent,
  parentSocket: `${parent}-surface`,
  localStart: position,
  localEnd: [position[0], position[1] + Math.max(scale[1], 0.05), position[2]],
  contactType: 'overlap',
  overlap: 0.04,
  gapTolerance: 0.015,
  baseRadius: Math.max(Math.min(scale[0], scale[2]) * 0.45, 0.02),
  endRadius: Math.max(Math.min(scale[0], scale[2]) * 0.38, 0.015),
  evidenceRefs: ['full-object'],
});

const feature = (id, type, description) => ({
  id,
  type,
  description,
  evidenceRefs: ['full-object'],
  confidence: 0.94,
});

const definitions = [
  ['root', 'Avatar root', 'box', null, [0, 0, 0], [1, 1, 1], 'hidden', 'macro', 'hidden', []],
  ['pelvis', 'Pelvis and trouser waist', 'box', 'root', [0, 3.78, 0], [1.28, 0.7, 0.64], 'trouser', 'macro', 'body', []],
  ['torso', 'Shirt torso', 'capsule', 'root', [0, 4.78, 0], [1.46, 1.82, 0.72], 'shirt', 'macro', 'body', [feature('shirt-buttons', 'fastener', 'Four buttons along the visible front placket')]],
  ['head', 'Faceted head', 'ellipsoid', 'root', [0, 6.2, 0.03], [0.88, 1.1, 0.86], 'skin', 'macro', 'body', []],
  ['left-upper-arm', 'Left upper arm and sleeve', 'capsule', 'root', [-0.93, 4.68, 0], [0.42, 1.33, 0.44], 'shirt', 'macro', 'arm', []],
  ['right-upper-arm', 'Right upper arm and sleeve', 'capsule', 'root', [0.93, 4.68, 0], [0.42, 1.33, 0.44], 'shirt', 'macro', 'arm', []],
  ['left-thigh', 'Left trouser thigh', 'capsule', 'root', [-0.37, 3.03, 0], [0.6, 1.75, 0.64], 'trouser', 'macro', 'leg', []],
  ['right-thigh', 'Right trouser thigh', 'capsule', 'root', [0.37, 3.03, 0], [0.6, 1.75, 0.64], 'trouser', 'macro', 'leg', []],
  ['vest-back', 'Reflective vest back shell', 'plane-card', 'root', [0, 4.82, -0.39], [1.55, 1.72, 0.04], 'vest', 'macro', 'shell', []],
  ['neck', 'Neck', 'cylinder', 'root', [0, 5.62, 0], [0.38, 0.46, 0.38], 'skin', 'meso', 'support', []],
  ['hair-cap', 'Hair cap under helmet', 'ellipsoid', 'root', [0, 6.37, -0.08], [0.94, 0.82, 0.88], 'hair', 'meso', 'hair', []],
  ['left-ear', 'Left ear', 'ellipsoid', 'root', [-0.49, 6.2, 0], [0.13, 0.28, 0.11], 'skin', 'meso', 'detail', []],
  ['right-ear', 'Right ear', 'ellipsoid', 'root', [0.49, 6.2, 0], [0.13, 0.28, 0.11], 'skin', 'meso', 'detail', []],
  ['helmet-shell', 'Yellow hard-hat crown', 'ellipsoid', 'root', [0, 6.72, 0], [1.08, 0.72, 1.02], 'vest', 'meso', 'shell', [feature('helmet-ribs', 'ridge', 'Five raised crown ribs')]],
  ['helmet-brim', 'Hard-hat projecting brim', 'cylinder', 'root', [0, 6.45, 0.08], [1.18, 0.12, 1.12], 'vest', 'meso', 'shell', [feature('helmet-brim-bevel', 'bevel', 'Single-segment low-poly bevel around brim')]],
  ['ponytail', 'Layered low ponytail', 'capsule', 'root', [0, 5.82, -0.54], [0.42, 1.18, 0.4], 'hair', 'meso', 'tail', [feature('ponytail-clumps', 'ridge', 'Three overlapping tapered hair clumps')]],
  ['vest-left', 'Left fluorescent vest panel', 'plane-card', 'root', [-0.4, 4.82, 0.39], [0.68, 1.68, 0.04], 'vest', 'meso', 'shell', [feature('vest-front-opening', 'seam', 'Open center split between vest panels')]],
  ['vest-right', 'Right fluorescent vest panel', 'plane-card', 'root', [0.4, 4.82, 0.39], [0.68, 1.68, 0.04], 'vest', 'meso', 'shell', []],
  ['collar-left', 'Left shirt collar', 'plane-card', 'root', [-0.21, 5.47, 0.39], [0.36, 0.42, 0.04], 'shirt', 'meso', 'shell', [feature('shirt-collar-seam', 'seam', 'Folded pointed collar edge')]],
  ['collar-right', 'Right shirt collar', 'plane-card', 'root', [0.21, 5.47, 0.39], [0.36, 0.42, 0.04], 'shirt', 'meso', 'shell', []],
  ['left-cuff', 'Left rolled sleeve cuff', 'cylinder', 'root', [-1.03, 4.12, 0], [0.48, 0.24, 0.46], 'shirt', 'meso', 'shell', [feature('sleeve-cuff-fold', 'ridge', 'Raised double fold at the rolled sleeve')]],
  ['right-cuff', 'Right rolled sleeve cuff', 'cylinder', 'root', [1.03, 4.12, 0], [0.48, 0.24, 0.46], 'shirt', 'meso', 'shell', []],
  ['left-forearm', 'Left forearm', 'capsule', 'root', [-1.11, 3.52, 0], [0.34, 1.16, 0.36], 'skin', 'meso', 'arm', []],
  ['right-forearm', 'Right forearm', 'capsule', 'root', [1.11, 3.52, 0], [0.34, 1.16, 0.36], 'skin', 'meso', 'arm', []],
  ['left-hand', 'Left simplified hand', 'ellipsoid', 'root', [-1.13, 2.91, 0.02], [0.3, 0.58, 0.24], 'skin', 'meso', 'appendage', []],
  ['right-hand', 'Right simplified hand', 'ellipsoid', 'root', [1.13, 2.91, 0.02], [0.3, 0.58, 0.24], 'skin', 'meso', 'appendage', []],
  ['belt', 'Black work belt', 'torus', 'root', [0, 4.0, 0], [1.34, 0.13, 0.68], 'belt', 'meso', 'shell', []],
  ['buckle', 'Rectangular metal buckle', 'box', 'root', [0, 4.0, 0.42], [0.38, 0.27, 0.1], 'buckle', 'meso', 'detail', []],
  ['left-pocket', 'Left cargo pocket', 'box', 'root', [-0.68, 3.15, 0.02], [0.26, 0.68, 0.54], 'trouser', 'meso', 'shell', [feature('cargo-pocket-flap', 'seam', 'Raised rectangular cargo-pocket flap')]],
  ['right-pocket', 'Right cargo pocket', 'box', 'root', [0.68, 3.15, 0.02], [0.26, 0.68, 0.54], 'trouser', 'meso', 'shell', []],
  ['left-shin', 'Left trouser shin', 'capsule', 'root', [-0.37, 1.58, 0], [0.48, 1.6, 0.52], 'trouser', 'meso', 'leg', []],
  ['right-shin', 'Right trouser shin', 'capsule', 'root', [0.37, 1.58, 0], [0.48, 1.6, 0.52], 'trouser', 'meso', 'leg', []],
  ['left-boot', 'Left tan work boot', 'box', 'root', [-0.38, 0.53, 0.2], [0.68, 0.88, 1.05], 'boot', 'meso', 'appendage', [feature('boot-laces', 'linework', 'Five dark criss-cross lace pairs')]],
  ['right-boot', 'Right tan work boot', 'box', 'root', [0.38, 0.53, 0.2], [0.68, 0.88, 1.05], 'boot', 'meso', 'appendage', []],
  ['left-sole', 'Left dark boot sole', 'box', 'root', [-0.38, 0.12, 0.23], [0.74, 0.22, 1.12], 'sole', 'meso', 'support', [feature('boot-sole-ridge', 'ridge', 'Thick projecting sole and defined heel')]],
  ['right-sole', 'Right dark boot sole', 'box', 'root', [0.38, 0.12, 0.23], [0.74, 0.22, 1.12], 'sole', 'meso', 'support', []],
  ['left-eye', 'Left eye', 'ellipsoid', 'root', [-0.2, 6.24, 0.43], [0.18, 0.11, 0.08], 'eye', 'micro', 'detail', []],
  ['right-eye', 'Right eye', 'ellipsoid', 'root', [0.2, 6.24, 0.43], [0.18, 0.11, 0.08], 'eye', 'micro', 'detail', []],
  ['left-brow', 'Left eyebrow', 'box', 'root', [-0.2, 6.38, 0.45], [0.24, 0.05, 0.04], 'hair', 'micro', 'detail', []],
  ['right-brow', 'Right eyebrow', 'box', 'root', [0.2, 6.38, 0.45], [0.24, 0.05, 0.04], 'hair', 'micro', 'detail', []],
  ['nose', 'Small tapered nose', 'cone', 'root', [0, 6.08, 0.49], [0.16, 0.28, 0.16], 'skin', 'micro', 'detail', []],
  ['mouth', 'Neutral closed lips', 'box', 'root', [0, 5.92, 0.45], [0.28, 0.055, 0.055], 'lips', 'micro', 'detail', []],
];

spec.componentTree = definitions.map(
  ([id, name, primitive, parent, position, scale, material, level, role, localFeatures]) => {
    const item = clone(componentTemplate);
    item.id = id;
    item.name = name;
    item.primitive = primitive;
    item.parent = parent;
    item.level = level;
    item.role = role;
    item.importance = level === 'macro' ? 1 : level === 'meso' ? 0.78 : 0.52;
    item.confidence = 0.92;
    item.material = material;
    item.materialLayers = [material];
    item.topologyClass = topologyFor(primitive, role);
    item.topologyRationale = `${name} has a visible volumetric or fitted-shell footprint in the admitted front, side, and back views.`;
    item.geometryDescriptor.topologyIntent = 'faceted low-poly real-time character part';
    item.geometryDescriptor.edgeTreatment = {
      type: ['box', 'plane-card'].includes(primitive) ? 'chamfer' : 'faceted',
      bevelRadius: ['box', 'plane-card'].includes(primitive) ? 0.025 : 0,
      segments: 1,
    };
    item.geometryDescriptor.normalStrategy = 'intentional flat/faceted normals with stable silhouette';
    item.dimensions = {
      width: scale[0],
      height: scale[1],
      depth: scale[2],
      units: 'world',
      confidence: 0.92,
    };
    item.transform = {
      position,
      rotation: [0, 0, 0],
      scale,
    };
    item.attachment = parent ? makeAttachment(parent, position, scale) : null;
    item.actionProfile.animationRole = id === 'root' ? 'root' : role;
    item.actionProfile.pivot = {
      mode: id === 'root' ? 'ground-root' : 'joint-root',
      localPosition: [0, -scale[1] * 0.5, 0],
      axis: [0, 0, 1],
      confidence: 0.9,
    };
    item.actionProfile.sockets = parent
      ? [{ id: `${id}-tip`, position: [0, scale[1] * 0.5, 0] }]
      : [
          { id: 'left-hand-socket', position: [-1.13, 2.75, 0] },
          { id: 'right-hand-socket', position: [1.13, 2.75, 0] },
          { id: 'head-top-socket', position: [0, 6.75, 0] },
        ];
    item.actionProfile.collider = {
      type: ['head', 'pelvis'].includes(id) ? 'sphere' : 'box',
      offset: [0, 0, 0],
      scale,
      isTrigger: false,
      notes: `Simplified gameplay collider for ${name}.`,
    };
    item.actionProfile.destruction = {
      breakable: false,
      fractureGroup: id,
      seamRefs: [],
      detachableFragments: [],
      breakImpulse: 0,
      debrisMaterial: material,
    };
    item.localFeatures = localFeatures;
    item.surfaceDetail = {
      macroRoughness: 0.12,
      microRoughness: 0.06,
      bumpAmplitude: material === 'shirt' || material === 'trouser' ? 0.018 : 0.006,
      normalPattern: 'independent low-amplitude procedural field',
      displacementPattern: 'none',
      occlusionPattern: 'joint-and-seam cavity bias',
      edgeWearPattern: ['boot', 'sole', 'helmet-shell'].includes(id) ? 'contact-edge wear' : 'none',
      notes: 'Meso form is geometric; micro breakup remains subtle to preserve the low-poly style.',
    };
    item.colorMaterialRecipe = recipeFor(material);
    item.evidenceRefs = ['full-object'];
    item.fidelityTier = level === 'macro' ? 'blockout' : level === 'meso' ? 'refined' : 'detail';
    return item;
  },
);

spec.repetitionSystems = [
  {
    id: 'helmet-ribs-system',
    componentRef: 'helmet-shell',
    sourceFeatureRef: 'helmet-ribs',
    count: 5,
    distribution: 'radial crown-to-brim',
    implementation: 'shared low-poly ridge geometry',
  },
  {
    id: 'shirt-buttons-system',
    componentRef: 'torso',
    sourceFeatureRef: 'shirt-buttons',
    count: 4,
    distribution: 'vertical center placket',
    implementation: 'InstancedMesh',
  },
  {
    id: 'boot-laces-system',
    componentRef: 'left-boot',
    sourceFeatureRef: 'boot-laces',
    count: 20,
    distribution: 'five crossed pairs per boot',
    implementation: 'shared cylinder geometry',
  },
];

const allComponentIds = spec.componentTree.map((item) => item.id);
spec.buildPasses = [
  {
    id: 'blockout',
    goal: 'Lock the 6.5-head full-body silhouette and neutral A-pose.',
    componentRefs: allComponentIds,
    acceptance: ['Head, torso, pelvis, limbs, and boots match the front-view proportions.'],
  },
  {
    id: 'structural-pass',
    goal: 'Verify all articulated chains, garment layers, and accessory attachments.',
    componentRefs: allComponentIds,
    acceptance: ['No floating joints; vest, helmet, hair, pockets, and soles remain attached from all views.'],
  },
  {
    id: 'form-refinement',
    goal: 'Refine the face, helmet, ponytail, hands, cargo pockets, boots, and low-poly planes.',
    componentRefs: allComponentIds,
    acceptance: ['Identity-defining meso forms remain readable under neutral and grazing light.'],
  },
  {
    id: 'material-pass',
    goal: 'Match skin, hair, shirt, vest, reflective trim, trousers, belt, buckle, and boot palette.',
    componentRefs: allComponentIds,
    acceptance: ['Palette and roughness separation match the admitted turnaround.'],
  },
  {
    id: 'lighting-pass',
    goal: 'Prove form with studio key, cool fill, warm rim, ACES tone mapping, and contact shadow.',
    componentRefs: allComponentIds,
    acceptance: ['Face and outfit remain readable without highlight clipping or flat ambient lighting.'],
  },
  {
    id: 'interaction-pass',
    goal: 'Expose animation pivots, semantic sockets, collider proxies, and the idle animation hook.',
    componentRefs: allComponentIds,
    acceptance: ['Runtime can target every major joint without traversing unnamed meshes.'],
  },
  {
    id: 'optimization-pass',
    goal: 'Reuse geometry and materials while staying comfortably within the playground budget.',
    componentRefs: allComponentIds,
    acceptance: ['The avatar holds 60 FPS in the playground and retains silhouette-critical detail.'],
  },
];

spec.qualityTargets = {
  targetFidelity: 0.78,
  mustMatch: [
    '6.5-head full-body silhouette',
    'hard-hat and ponytail head system',
    'reflective vest color blocking and trim',
    'cargo-trouser and work-boot silhouette',
    'stable animation-ready joint pivots',
  ],
  niceToHave: [
    'individual finger separation at hero distance',
    'subtle cloth roughness breakup',
  ],
  fpsTarget: 60,
  reviewViewpoints: ['front', 'three-quarter', 'side', 'back'],
};

spec.featureReviewTargets = [
  {
    id: 'anatomy-proportion',
    name: '6.5-head proportions and relaxed A-pose',
    tier: 'critical',
    passIds: ['blockout', 'structural-pass'],
    minimumScore: 0.76,
    mustPass: true,
    componentRefs: ['root', 'head', 'torso', 'pelvis', 'left-thigh', 'right-thigh'],
    evidenceRefs: ['full-object'],
  },
  {
    id: 'face-landmark-placement',
    name: 'Face, hair, ponytail, and hard-hat system',
    tier: 'critical',
    passIds: ['form-refinement'],
    minimumScore: 0.73,
    mustPass: true,
    componentRefs: ['head', 'hair-cap', 'ponytail', 'helmet-shell', 'helmet-brim'],
    evidenceRefs: ['full-object'],
  },
  {
    id: 'pose-silhouette',
    name: 'Limb chains and attachment continuity',
    tier: 'critical',
    passIds: ['blockout', 'structural-pass', 'interaction-pass'],
    minimumScore: 0.75,
    mustPass: true,
    componentRefs: ['left-upper-arm', 'right-upper-arm', 'left-thigh', 'right-thigh', 'left-shin', 'right-shin'],
    evidenceRefs: ['full-object'],
  },
  {
    id: 'outfit-and-palette',
    name: 'Reflective vest, shirt, cargo trousers, belt, and boots',
    tier: 'critical',
    passIds: ['material-pass', 'lighting-pass'],
    minimumScore: 0.74,
    mustPass: true,
    componentRefs: ['vest-left', 'vest-right', 'vest-back', 'belt', 'left-pocket', 'left-boot'],
    evidenceRefs: ['full-object'],
  },
  {
    id: 'performance-and-runtime',
    name: 'Runtime hierarchy and real-time budget',
    tier: 'important',
    passIds: ['interaction-pass', 'optimization-pass'],
    minimumScore: 0.68,
    mustPass: false,
    componentRefs: ['root'],
    evidenceRefs: ['full-object'],
  },
];

spec.viewEvidence = [
  {
    id: 'full-object',
    view: 'front-side-back-turnaround',
    imageRegion: { x: 0, y: 0, width: 1, height: 1, units: 'normalized' },
    observations: [
      'Front view establishes proportions, outfit layout, face landmarks, and neutral A-pose.',
      'Profiles establish body depth, nose, ponytail, helmet brim, cargo pockets, and boot profile.',
      'Back view establishes vest continuity, rear pockets, ponytail mass, and heel silhouette.',
    ],
    confidence: 0.96,
  },
];

spec.lookDevTargets = {
  qualityPriority: 'stylized-realtime',
  materialPass: {
    albedoPaletteRequired: true,
    roughnessVariationRequired: true,
    normalOrBumpRequired: true,
    localOverridesRequired: true,
    independentMapChannels: ['procedural-albedo', 'procedural-roughness', 'procedural-ao'],
    requiredSurfaceFrequencyBands: ['macro', 'meso', 'micro'],
    geometryReliefRequiredWhenSilhouetteAffected: true,
    acceptedLimitation: 'Flat-color low-poly reference does not justify image-projected PBR textures.',
  },
  lightingPass: {
    requiredTerms: ['key light', 'fill light', 'rim light', 'ACES tone mapping', 'exposure', 'contact shadow'],
    mustAvoid: ['ambient-only lighting', 'clipped helmet highlights', 'missing foot contact shadows'],
  },
  screenshotReview: [
    'Front silhouette against isolated front crop.',
    'Side depth and ponytail against admitted profile crop.',
    'Back vest-band continuity against admitted back crop.',
    'Grazing-light check for helmet ribs, vest trim, cargo pockets, and boot soles.',
  ],
};

spec.lightingFromPhoto = [
  {
    id: 'key',
    type: 'directional key light',
    color: '#FFFFFF',
    direction: [0.55, 1, 0.7],
    intensity: 2.2,
    notes: 'Soft high front-right key; ACES filmic tone mapping at exposure 1.0.',
  },
  {
    id: 'fill',
    type: 'cool directional fill light',
    color: '#77BDE8',
    direction: [-0.7, 0.5, 0.5],
    intensity: 0.8,
    notes: 'Preserves facial and trouser shadow detail without flattening the low-poly planes.',
  },
  {
    id: 'rim',
    type: 'warm rim and contact-shadow support',
    color: '#FFD59A',
    direction: [0.2, 0.7, -0.8],
    intensity: 1.4,
    notes: 'Separates helmet and ponytail from the background; ground contact shadow and AO anchor both soles.',
  },
];

const passOrder = spec.buildPasses.map((item) => item.id);
spec.sculptPipeline = {
  passGateMode: 'locked-sequential',
  passOrder,
  currentPass: 'blockout',
  completedPasses: [],
  lastCompletedPass: '',
  blockedReason: 'blockout requires browser render evidence and an AI-vision comparison review',
  nextRequiredEvidence: [
    'browser render screenshot',
    'reference/render comparison sheet',
    'AI vision score at or above 0.7',
    'critical feature scores at their individual thresholds',
  ],
};
spec.selfCorrectLoop.reviewAfterPasses = passOrder;
spec.selfCorrectLoop.screenshotPolicy.requiredForPasses = passOrder;
spec.reviewHistory = [];
spec.performanceBudget = {
  qualityPriority: 'stylized-realtime',
  targetTriangles: 45000,
  maxDrawCalls: 80,
  textureSize: 0,
  fpsTarget: 60,
  optimizationPolicy: 'Reuse low-poly geometry and shared materials; retain silhouette-critical meso geometry.',
};
spec.proceduralStrategy = [
  'Build the avatar from low-segment primitives and authored low-poly shapes.',
  'Keep every major joint as a named Group pivot.',
  'Reuse geometry and materials for symmetric limb parts and repeated trim.',
  'Expose named nodes, sockets, collider metadata, and an updateAnimation(delta, elapsed) hook.',
  'Keep the source turnaround separate from renderer objects and use it only for review evidence.',
];

fs.writeFileSync(specPath, `${JSON.stringify(spec, null, 2)}\n`);
console.log(specPath);
