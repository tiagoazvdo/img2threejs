import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export type ConstructionWorkerAnimation = 'idle' | 'walk' | 'wave';

interface ColliderSpec {
  id: string;
  type: 'box' | 'capsule' | 'sphere';
  node: string;
  size: THREE.Vector3Tuple;
  offset?: THREE.Vector3Tuple;
}

export interface ConstructionWorkerRuntime {
  nodes: Record<string, THREE.Object3D>;
  bones: Record<string, THREE.Bone>;
  sockets: Record<string, THREE.Object3D>;
  colliders: ColliderSpec[];
  destructionGroups: Record<string, THREE.Object3D[]>;
  skeleton: THREE.Skeleton;
  mixer: THREE.AnimationMixer;
  clips: THREE.AnimationClip[];
  animation: ConstructionWorkerAnimation;
  animationNames: ConstructionWorkerAnimation[];
  setAnimation: (name: ConstructionWorkerAnimation) => void;
  updateAnimation: (delta: number, elapsed: number) => void;
}

type LoftRing = {
  y: number;
  rx: number;
  front: number;
  back?: number;
  x?: number;
  z?: number;
};

type SegmentRing = {
  t: number;
  rx: number;
  rz: number;
};

type VestRow = {
  y: number;
  inner: number;
  outer: number;
  rx: number;
  front: number;
  back: number;
};

type SkinInfluence = [bone: number, weight: number];

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

function deterministicWeave(seed: number, repeat: THREE.Vector2) {
  const size = 32;
  const data = new Uint8Array(size * size * 4);
  let state = seed >>> 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      state = (state * 1664525 + 1013904223) >>> 0;
      const weave = ((x % 4 === 0 ? 15 : 0) + (y % 5 === 0 ? 11 : 0));
      const noise = ((state >>> 24) - 128) * 0.08;
      const value = Math.round(128 + weave + noise);
      const offset = (y * size + x) * 4;
      data[offset] = value;
      data[offset + 1] = value;
      data[offset + 2] = value;
      data[offset + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.copy(repeat);
  texture.needsUpdate = true;
  return texture;
}

function createMaterials() {
  const clothBump = deterministicWeave(0x51f15e, new THREE.Vector2(7, 18));
  const heavyClothBump = deterministicWeave(0x78ac31, new THREE.Vector2(5, 12));
  const standard = (
    color: number,
    roughness: number,
    options: Partial<THREE.MeshStandardMaterialParameters> = {},
  ) =>
    new THREE.MeshStandardMaterial({
      color,
      roughness,
      metalness: 0,
      flatShading: true,
      ...options,
    });

  return {
    skin: standard(0xbd825c, 0.64),
    faceSkin: standard(0xbd825c, 0.62, { flatShading: false }),
    skinLight: standard(0xc98d65, 0.58),
    skinShadow: standard(0x95573f, 0.7),
    shirt: standard(0xa0a5a2, 0.84, {
      bumpMap: clothBump,
      bumpScale: 0.012,
      side: THREE.DoubleSide,
    }),
    shirtShadow: standard(0x858b88, 0.9, {
      bumpMap: clothBump,
      bumpScale: 0.011,
      side: THREE.DoubleSide,
    }),
    vest: standard(0xb7cf16, 0.7, {
      bumpMap: clothBump,
      bumpScale: 0.009,
      side: THREE.DoubleSide,
    }),
    vestShadow: standard(0x91a40c, 0.76, {
      bumpMap: clothBump,
      bumpScale: 0.009,
      side: THREE.DoubleSide,
    }),
    reflective: new THREE.MeshPhysicalMaterial({
      color: 0x929892,
      roughness: 0.33,
      metalness: 0.08,
      clearcoat: 0.24,
      clearcoatRoughness: 0.34,
      flatShading: true,
      side: THREE.DoubleSide,
    }),
    trouser: standard(0x2d3136, 0.82, {
      bumpMap: heavyClothBump,
      bumpScale: 0.018,
    }),
    trouserShadow: standard(0x22262b, 0.88, {
      bumpMap: heavyClothBump,
      bumpScale: 0.018,
    }),
    belt: standard(0x141618, 0.56),
    boot: standard(0x67462d, 0.72, {
      bumpMap: heavyClothBump,
      bumpScale: 0.015,
    }),
    bootLight: standard(0x7d5735, 0.68, {
      bumpMap: heavyClothBump,
      bumpScale: 0.014,
    }),
    sole: standard(0x171819, 0.91),
    lace: standard(0x241e19, 0.86),
    hair: standard(0x2a1c17, 0.5),
    hairLight: standard(0x3b2820, 0.46),
    eyeWhite: standard(0xd7d2c9, 0.38),
    iris: new THREE.MeshPhysicalMaterial({
      color: 0x3a2115,
      roughness: 0.1,
      clearcoat: 0.95,
      clearcoatRoughness: 0.06,
    }),
    pupil: standard(0x070504, 0.2),
    brow: standard(0x221712, 0.55),
    lips: standard(0x874b43, 0.54),
    helmet: standard(0xffa10a, 0.48),
    helmetDark: standard(0xb57105, 0.56),
    buckle: new THREE.MeshPhysicalMaterial({
      color: 0x858a86,
      roughness: 0.2,
      metalness: 0.8,
      clearcoat: 0.36,
      flatShading: true,
    }),
  };
}

type Materials = ReturnType<typeof createMaterials>;

function finishGeometry(geometry: THREE.BufferGeometry) {
  geometry.computeVertexNormals();
  if (!geometry.getAttribute('uv')) {
    const position = geometry.getAttribute('position');
    const uv = new Float32Array(position.count * 2);
    for (let index = 0; index < position.count; index += 1) {
      uv[index * 2] = position.getX(index) * 0.25 + 0.5;
      uv[index * 2 + 1] = position.getY(index) * 0.13;
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  }
  return geometry;
}

function radialLoftGeometry(
  rings: LoftRing[],
  segments = 12,
  caps = true,
) {
  const positions: number[] = [];
  const indices: number[] = [];

  rings.forEach((ring, ringIndex) => {
    const ringOffset =
      (ringIndex % 2 === 0 ? -0.14 : 0.14) * (TAU / segments);
    for (let segment = 0; segment < segments; segment += 1) {
      const angle = (segment / segments) * TAU + ringOffset;
      const cosine = Math.cos(angle);
      const sine = Math.sin(angle);
      const depth = sine >= 0 ? ring.front : (ring.back ?? ring.front);
      positions.push(
        (ring.x ?? 0) + cosine * ring.rx,
        ring.y,
        (ring.z ?? 0) + sine * depth,
      );
    }
  });

  for (let row = 0; row < rings.length - 1; row += 1) {
    for (let segment = 0; segment < segments; segment += 1) {
      const next = (segment + 1) % segments;
      const a = row * segments + segment;
      const b = row * segments + next;
      const c = (row + 1) * segments + next;
      const d = (row + 1) * segments + segment;
      indices.push(a, d, c, a, c, b);
    }
  }

  if (caps) {
    const bottomCenter = positions.length / 3;
    positions.push(
      rings[0].x ?? 0,
      rings[0].y,
      rings[0].z ?? 0,
    );
    const topCenter = positions.length / 3;
    const last = rings[rings.length - 1];
    positions.push(last.x ?? 0, last.y, last.z ?? 0);
    for (let segment = 0; segment < segments; segment += 1) {
      const next = (segment + 1) % segments;
      indices.push(bottomCenter, segment, next);
      const topOffset = (rings.length - 1) * segments;
      indices.push(topCenter, topOffset + next, topOffset + segment);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setIndex(indices);
  return finishGeometry(geometry);
}

function segmentLoftGeometry(
  start: THREE.Vector3,
  end: THREE.Vector3,
  rings: SegmentRing[],
  segments = 10,
) {
  const direction = end.clone().sub(start);
  const length = direction.length();
  const geometry = radialLoftGeometry(
    rings.map((ring) => ({
      y: -length * ring.t,
      rx: ring.rx,
      front: ring.rz,
      back: ring.rz,
    })),
    segments,
    false,
  );
  const quaternion = new THREE.Quaternion().setFromUnitVectors(
    new THREE.Vector3(0, -1, 0),
    direction.normalize(),
  );
  geometry.applyMatrix4(
    new THREE.Matrix4().compose(
      start,
      quaternion,
      new THREE.Vector3(1, 1, 1),
    ),
  );
  return finishGeometry(geometry);
}

function frontPatchGeometry(
  rows: VestRow[],
  side: 'left' | 'right',
  across = 4,
  offset = 0.045,
) {
  const positions: number[] = [];
  const indices: number[] = [];
  const sign = side === 'left' ? -1 : 1;
  for (const row of rows) {
    for (let column = 0; column <= across; column += 1) {
      const t = column / across;
      const magnitude = THREE.MathUtils.lerp(row.inner, row.outer, t);
      const x = sign * magnitude;
      const normalized = Math.min(Math.abs(x / row.rx), 0.995);
      const z =
        row.front * Math.sqrt(Math.max(0, 1 - normalized * normalized)) +
        offset;
      positions.push(x, row.y, z);
    }
  }
  const stride = across + 1;
  for (let row = 0; row < rows.length - 1; row += 1) {
    for (let column = 0; column < across; column += 1) {
      const a = row * stride + column;
      const b = a + 1;
      const d = (row + 1) * stride + column;
      const c = d + 1;
      if (side === 'right') indices.push(a, d, c, a, c, b);
      else indices.push(a, c, d, a, b, c);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setIndex(indices);
  return finishGeometry(geometry);
}

function backShellGeometry(
  rows: VestRow[],
  around = 12,
  offset = 0.035,
) {
  const positions: number[] = [];
  const indices: number[] = [];
  for (const row of rows) {
    for (let segment = 0; segment <= around; segment += 1) {
      const angle = Math.PI + (segment / around) * Math.PI;
      positions.push(
        Math.cos(angle) * row.rx,
        row.y,
        Math.sin(angle) * row.back - offset,
      );
    }
  }
  const stride = around + 1;
  for (let row = 0; row < rows.length - 1; row += 1) {
    for (let segment = 0; segment < around; segment += 1) {
      const a = row * stride + segment;
      const b = a + 1;
      const d = (row + 1) * stride + segment;
      const c = d + 1;
      indices.push(a, d, c, a, c, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setIndex(indices);
  return finishGeometry(geometry);
}

function backPatchGeometry(
  rows: VestRow[],
  side: 'left' | 'right',
  across = 3,
  offset = 0.055,
) {
  const positions: number[] = [];
  const indices: number[] = [];
  const sign = side === 'left' ? -1 : 1;
  for (const row of rows) {
    for (let column = 0; column <= across; column += 1) {
      const t = column / across;
      const magnitude = THREE.MathUtils.lerp(row.inner, row.outer, t);
      const x = sign * magnitude;
      const normalized = Math.min(Math.abs(x / row.rx), 0.995);
      const z =
        -row.back * Math.sqrt(Math.max(0, 1 - normalized * normalized)) -
        offset;
      positions.push(x, row.y, z);
    }
  }
  const stride = across + 1;
  for (let row = 0; row < rows.length - 1; row += 1) {
    for (let column = 0; column < across; column += 1) {
      const a = row * stride + column;
      const b = a + 1;
      const d = (row + 1) * stride + column;
      const c = d + 1;
      if (side === 'right') indices.push(a, c, d, a, b, c);
      else indices.push(a, d, c, a, c, b);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setIndex(indices);
  return finishGeometry(geometry);
}

function extrudedPanelGeometry(
  points: Array<[number, number]>,
  depth = 0.025,
) {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (const [x, y] of points.slice(1)) shape.lineTo(x, y);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: false,
    curveSegments: 1,
    steps: 1,
  });
  geometry.translate(0, 0, -depth / 2);
  return finishGeometry(geometry);
}

function pathLoftGeometry(
  points: THREE.Vector3[],
  radii: number[],
  pathSegments = 12,
  radialSegments = 8,
) {
  const curve = new THREE.CatmullRomCurve3(points, false, 'centripetal');
  const positions: number[] = [];
  const indices: number[] = [];
  const reference = new THREE.Vector3(1, 0, 0);

  for (let step = 0; step <= pathSegments; step += 1) {
    const t = step / pathSegments;
    const center = curve.getPointAt(t);
    const tangent = curve.getTangentAt(t).normalize();
    const normal = reference
      .clone()
      .sub(tangent.clone().multiplyScalar(reference.dot(tangent)))
      .normalize();
    if (normal.lengthSq() < 0.1) normal.set(0, 0, 1);
    const binormal = tangent.clone().cross(normal).normalize();
    const radius = THREE.MathUtils.lerp(
      radii[0],
      radii[radii.length - 1],
      t,
    );
    for (let segment = 0; segment < radialSegments; segment += 1) {
      const angle = (segment / radialSegments) * TAU;
      const point = center
        .clone()
        .addScaledVector(normal, Math.cos(angle) * radius)
        .addScaledVector(binormal, Math.sin(angle) * radius * 0.8);
      positions.push(point.x, point.y, point.z);
    }
  }

  for (let row = 0; row < pathSegments; row += 1) {
    for (let segment = 0; segment < radialSegments; segment += 1) {
      const next = (segment + 1) % radialSegments;
      const a = row * radialSegments + segment;
      const b = row * radialSegments + next;
      const c = (row + 1) * radialSegments + next;
      const d = (row + 1) * radialSegments + segment;
      indices.push(a, d, c, a, c, b);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setIndex(indices);
  return finishGeometry(geometry);
}

function addSkinAttributes(
  geometry: THREE.BufferGeometry,
  resolve: (position: THREE.Vector3) => SkinInfluence[],
) {
  const position = geometry.getAttribute('position');
  const skinIndex = new Uint16Array(position.count * 4);
  const skinWeight = new Float32Array(position.count * 4);
  const point = new THREE.Vector3();
  for (let index = 0; index < position.count; index += 1) {
    point.fromBufferAttribute(position, index);
    const influences = resolve(point)
      .filter(([, weight]) => weight > 0)
      .slice(0, 4);
    const total =
      influences.reduce((sum, [, weight]) => sum + weight, 0) || 1;
    for (let slot = 0; slot < influences.length; slot += 1) {
      skinIndex[index * 4 + slot] = influences[slot][0];
      skinWeight[index * 4 + slot] = influences[slot][1] / total;
    }
  }
  geometry.setAttribute(
    'skinIndex',
    new THREE.Uint16BufferAttribute(skinIndex, 4),
  );
  geometry.setAttribute(
    'skinWeight',
    new THREE.Float32BufferAttribute(skinWeight, 4),
  );
  return geometry;
}

function mesh(
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  name: string,
) {
  const result = new THREE.Mesh(geometry, material);
  result.name = name;
  result.castShadow = true;
  result.receiveShadow = true;
  return result;
}

function ellipsoid(
  name: string,
  material: THREE.Material,
  scale: THREE.Vector3Tuple,
  segments = 10,
  rings = 7,
) {
  const result = mesh(
    new THREE.SphereGeometry(0.5, segments, rings),
    material,
    name,
  );
  result.scale.set(...scale);
  return result;
}

function createBone(
  name: string,
  parent: THREE.Object3D,
  position: THREE.Vector3Tuple,
  bones: Record<string, THREE.Bone>,
) {
  const bone = new THREE.Bone();
  bone.name = name;
  bone.position.set(...position);
  parent.add(bone);
  bones[name] = bone;
  return bone;
}

function addSocket(
  parent: THREE.Object3D,
  name: string,
  position: THREE.Vector3Tuple,
  sockets: Record<string, THREE.Object3D>,
) {
  const socket = new THREE.Object3D();
  socket.name = name;
  socket.position.set(...position);
  socket.userData.socket = { id: name };
  parent.add(socket);
  sockets[name] = socket;
  return socket;
}

function addFace(
  head: THREE.Bone,
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const blinking: THREE.Object3D[] = [];
  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const eye = new THREE.Group();
    eye.name = `${side}-eye`;
    eye.position.set(sign * 0.18, 0.55, 0.425);
    const white = ellipsoid(
      `${side}-eye-white`,
      materials.eyeWhite,
      [0.165, 0.057, 0.045],
      10,
      6,
    );
    const iris = ellipsoid(
      `${side}-iris`,
      materials.iris,
      [0.058, 0.052, 0.03],
      9,
      6,
    );
    iris.position.z = 0.048;
    const pupil = ellipsoid(
      `${side}-pupil`,
      materials.pupil,
      [0.027, 0.034, 0.017],
      8,
      5,
    );
    pupil.position.z = 0.073;
    const catchlight = ellipsoid(
      `${side}-catchlight`,
      materials.eyeWhite,
      [0.018, 0.018, 0.01],
      6,
      4,
    );
    catchlight.position.set(-0.018, 0.022, 0.092);
    eye.add(white, iris, pupil, catchlight);
    head.add(eye);
    nodes[eye.name] = eye;
    blinking.push(eye);

    const browCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(sign * 0.29, 0.69, 0.445),
      new THREE.Vector3(sign * 0.19, 0.72, 0.46),
      new THREE.Vector3(sign * 0.09, 0.69, 0.45),
    ]);
    const brow = mesh(
      new THREE.TubeGeometry(browCurve, 5, 0.018, 5, false),
      materials.brow,
      `${side}-eyebrow`,
    );
    head.add(brow);

    const lidCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(sign * 0.27, 0.57, 0.456),
      new THREE.Vector3(sign * 0.18, 0.592, 0.468),
      new THREE.Vector3(sign * 0.09, 0.57, 0.456),
    ]);
    const lid = mesh(
      new THREE.TubeGeometry(lidCurve, 5, 0.012, 5, false),
      materials.brow,
      `${side}-upper-lid`,
    );
    lid.castShadow = false;
    head.add(lid);
  }

  const nose = mesh(
    radialLoftGeometry(
      [
        { y: 0.54, rx: 0.026, front: 0.025, back: 0.02, z: 0.405 },
        { y: 0.39, rx: 0.045, front: 0.045, back: 0.025, z: 0.425 },
        { y: 0.28, rx: 0.07, front: 0.065, back: 0.035, z: 0.44 },
      ],
      6,
    ),
    materials.skin,
    'nose',
  );
  head.add(nose);

  const mouthCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.14, 0.18, 0.435),
    new THREE.Vector3(0, 0.16, 0.45),
    new THREE.Vector3(0.14, 0.18, 0.435),
  ]);
  const mouth = mesh(
    new THREE.TubeGeometry(mouthCurve, 8, 0.018, 5, false),
    materials.lips,
    'mouth',
  );
  head.add(mouth);

  const lowerLip = mesh(
    new THREE.CapsuleGeometry(0.02, 0.11, 2, 6),
    materials.lips,
    'lower-lip-highlight',
  );
  lowerLip.rotation.z = 90 * DEG;
  lowerLip.scale.set(1, 1, 0.45);
  lowerLip.position.set(0, 0.125, 0.425);
  head.add(lowerLip);

  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const ear = ellipsoid(
      `${side}-ear`,
      materials.faceSkin,
    [0.12, 0.24, 0.09],
      8,
      6,
    );
    ear.position.set(sign * 0.44, 0.47, -0.015);
    head.add(ear);
  }
  return blinking;
}

function addHairAndHelmet(
  head: THREE.Bone,
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const hairCap = mesh(
    new THREE.SphereGeometry(0.5, 12, 7, 0, TAU, 0, Math.PI * 0.64),
    materials.hair,
    'hair-cap',
  );
  hairCap.scale.set(0.9, 1, 0.88);
  hairCap.position.set(0, 0.66, -0.045);
  head.add(hairCap);

  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const lock = mesh(
      pathLoftGeometry(
        [
          new THREE.Vector3(sign * 0.38, 0.72, 0.02),
          new THREE.Vector3(sign * 0.42, 0.42, 0.04),
          new THREE.Vector3(sign * 0.39, 0.12, 0.02),
        ],
        [0.095, 0.035],
        7,
        6,
      ),
      materials.hair,
      `${side}-hair-lock`,
    );
    head.add(lock);
  }

  const ponytail = new THREE.Group();
  ponytail.name = 'ponytail';
  ponytail.position.set(0.1, 0.6, -0.43);
  head.add(ponytail);
  nodes.ponytail = ponytail;
  const tie = mesh(
    new THREE.TorusGeometry(0.105, 0.035, 5, 9),
    materials.hair,
    'ponytail-tie',
  );
  tie.rotation.x = 90 * DEG;
  ponytail.add(tie);
  const ponytailMasses = [
    radialLoftGeometry(
      [
        { y: -0.02, rx: 0.2, front: 0.15, back: 0.16 },
        { y: -0.32, rx: 0.27, front: 0.2, back: 0.2, x: -0.03 },
        { y: -0.68, rx: 0.22, front: 0.17, back: 0.18, x: 0.02 },
        { y: -1.04, rx: 0.075, front: 0.07, back: 0.08, x: -0.02 },
      ],
      9,
    ),
    radialLoftGeometry(
      [
        { y: -0.09, rx: 0.13, front: 0.12, back: 0.12, x: -0.1, z: 0.01 },
        { y: -0.45, rx: 0.16, front: 0.13, back: 0.14, x: -0.17 },
        { y: -0.82, rx: 0.055, front: 0.055, back: 0.06, x: -0.12 },
      ],
      8,
    ),
    radialLoftGeometry(
      [
        { y: -0.11, rx: 0.12, front: 0.11, back: 0.12, x: 0.1, z: -0.005 },
        { y: -0.5, rx: 0.15, front: 0.13, back: 0.14, x: 0.17 },
        { y: -0.87, rx: 0.05, front: 0.05, back: 0.06, x: 0.1 },
      ],
      8,
    ),
  ];
  ponytailMasses.forEach((geometry, index) => {
    ponytail.add(
      mesh(
        geometry,
        index === 2 ? materials.hairLight : materials.hair,
        `ponytail-clump-${index + 1}`,
      ),
    );
  });

  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const fringe = mesh(
      pathLoftGeometry(
        [
          new THREE.Vector3(sign * 0.34, 0.84, 0.18),
          new THREE.Vector3(sign * 0.39, 0.58, 0.2),
          new THREE.Vector3(sign * 0.36, 0.28, 0.16),
        ],
        [0.075, 0.028],
        7,
        6,
      ),
      materials.hair,
      `${side}-face-fringe`,
    );
    head.add(fringe);
  }

  const helmet = new THREE.Group();
  helmet.name = 'helmet';
  head.add(helmet);
  nodes.helmet = helmet;
  const shell = mesh(
    radialLoftGeometry(
      [
        { y: 0.91, rx: 0.54, front: 0.49, back: 0.46 },
        { y: 1.03, rx: 0.55, front: 0.49, back: 0.47 },
        { y: 1.22, rx: 0.5, front: 0.45, back: 0.43 },
        { y: 1.4, rx: 0.35, front: 0.34, back: 0.33 },
        { y: 1.5, rx: 0.11, front: 0.12, back: 0.12 },
      ],
      14,
    ),
    materials.helmet,
    'helmet-shell',
  );
  helmet.add(shell);
  const brim = mesh(
    radialLoftGeometry(
      [
        { y: 0.88, rx: 0.64, front: 0.67, back: 0.52, z: 0.035 },
        { y: 0.96, rx: 0.62, front: 0.64, back: 0.5, z: 0.03 },
      ],
      16,
    ),
    materials.helmet,
    'helmet-brim',
  );
  helmet.add(brim);
  const lowerBand = mesh(
    radialLoftGeometry(
      [
        { y: 0.93, rx: 0.555, front: 0.5, back: 0.47 },
        { y: 1.01, rx: 0.56, front: 0.5, back: 0.47 },
      ],
      14,
    ),
    materials.helmetDark,
    'helmet-band',
  );
  helmet.add(lowerBand);

  for (const x of [-0.3, -0.15, 0, 0.15, 0.3]) {
    const curve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(x, 0.99, 0.47 - Math.abs(x) * 0.12),
      new THREE.Vector3(x * 0.55, 1.48 - Math.abs(x) * 0.22, 0),
      new THREE.Vector3(x, 0.99, -0.43 + Math.abs(x) * 0.1),
    );
    const rib = mesh(
      new THREE.TubeGeometry(curve, 8, 0.013, 4, false),
      materials.helmetDark,
      `helmet-rib-${x}`,
    );
    rib.castShadow = false;
    helmet.add(rib);
  }
  return ponytail;
}

function addHand(
  wrist: THREE.Bone,
  side: 'left' | 'right',
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const hand = new THREE.Group();
  hand.name = `${side}-hand`;
  const sign = side === 'left' ? -1 : 1;
  hand.rotation.z = sign * 0.12;
  wrist.add(hand);
  nodes[hand.name] = hand;
  const palm = ellipsoid(
    `${side}-palm`,
    materials.skin,
    [0.24, 0.43, 0.17],
    8,
    6,
  );
  palm.position.y = -0.22;
  hand.add(palm);
  for (let index = 0; index < 4; index += 1) {
    const finger = mesh(
      radialLoftGeometry(
        [
          { y: -0.36, rx: 0.026, front: 0.027 },
          {
            y: -0.72 + Math.abs(index - 1.5) * 0.024,
            rx: 0.021,
            front: 0.022,
          },
        ],
        6,
      ),
      materials.skin,
      `${side}-finger-${index + 1}`,
    );
    finger.position.x = (index - 1.5) * 0.047;
    hand.add(finger);
  }
  const thumb = mesh(
    segmentLoftGeometry(
      new THREE.Vector3(sign * 0.1, -0.17, 0),
      new THREE.Vector3(sign * 0.18, -0.5, 0.02),
      [
        { t: 0, rx: 0.037, rz: 0.037 },
        { t: 1, rx: 0.025, rz: 0.025 },
      ],
      6,
    ),
    materials.skin,
    `${side}-thumb`,
  );
  hand.add(thumb);
  return hand;
}

function addBootDetails(
  ankle: THREE.Bone,
  side: 'left' | 'right',
  materials: Materials,
) {
  const laces = new THREE.Group();
  laces.name = `${side}-boot-laces`;
  for (let row = 0; row < 5; row += 1) {
    const y = -0.1 - row * 0.075;
    const z = 0.52 + row * 0.012;
    const halfWidth = 0.17 - row * 0.01;
    const points = [
      new THREE.Vector3(-halfWidth, y, z),
      new THREE.Vector3(halfWidth, y - 0.055, z + 0.014),
      new THREE.Vector3(halfWidth, y, z + 0.008),
      new THREE.Vector3(-halfWidth, y - 0.055, z + 0.024),
    ];
    const line = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(points),
      new THREE.LineBasicMaterial({ color: 0x241e19 }),
    );
    laces.add(line);
  }
  ankle.add(laces);
}

function addRigidClothingDetails(
  bones: Record<string, THREE.Bone>,
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const hips = bones.hips;
  const belt = mesh(
    radialLoftGeometry(
      [
        { y: 0.1, rx: 0.61, front: 0.35, back: 0.32 },
        { y: 0.18, rx: 0.62, front: 0.36, back: 0.33 },
      ],
      14,
    ),
    materials.belt,
    'belt',
  );
  hips.add(belt);
  nodes.belt = belt;

  const buckle = new THREE.Group();
  buckle.name = 'belt-buckle';
  buckle.position.set(0, 0.15, 0.385);
  hips.add(buckle);
  nodes[buckle.name] = buckle;
  const top = mesh(
    new THREE.BoxGeometry(0.34, 0.045, 0.045),
    materials.buckle,
    'buckle-top',
  );
  top.position.y = 0.1;
  const bottom = top.clone();
  bottom.name = 'buckle-bottom';
  bottom.position.y = -0.1;
  const left = mesh(
    new THREE.BoxGeometry(0.045, 0.24, 0.045),
    materials.buckle,
    'buckle-left',
  );
  left.position.x = -0.148;
  const right = left.clone();
  right.name = 'buckle-right';
  right.position.x = 0.148;
  buckle.add(top, bottom, left, right);

  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const thigh = bones[`${side}-thigh`];
    const pocket = mesh(
      new THREE.BoxGeometry(0.13, 0.5, 0.22),
      materials.trouser,
      `${side}-cargo-pocket`,
    );
    pocket.position.set(sign * 0.31, -0.76, 0.015);
    thigh.add(pocket);
    const flap = mesh(
      new THREE.BoxGeometry(0.15, 0.09, 0.24),
      materials.trouserShadow,
      `${side}-cargo-pocket-flap`,
    );
    flap.position.set(sign * 0.31, -0.51, 0.015);
    thigh.add(flap);
  }

  for (const sign of [-1, 1]) {
    const backPocket = mesh(
      extrudedPanelGeometry(
        [
          [-0.2, -0.18],
          [0.2, -0.18],
          [0.17, 0.18],
          [-0.17, 0.18],
        ],
        0.035,
      ),
      materials.trouserShadow,
      `${sign < 0 ? 'left' : 'right'}-back-pocket`,
    );
    backPocket.position.set(sign * 0.31, -0.13, -0.37);
    backPocket.rotation.y = Math.PI;
    hips.add(backPocket);
  }
}

function quaternionValues(eulers: THREE.Vector3[]) {
  return eulers.flatMap((value) => {
    const quaternion = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(value.x, value.y, value.z, 'XYZ'),
    );
    return [quaternion.x, quaternion.y, quaternion.z, quaternion.w];
  });
}

function quaternionTrack(
  boneName: string,
  times: number[],
  rotations: THREE.Vector3[],
) {
  return new THREE.QuaternionKeyframeTrack(
    `.bones[${boneName}].quaternion`,
    times,
    quaternionValues(rotations),
  );
}

function createAnimationClips(baseHipY: number) {
  const idleTimes = [0, 1.5, 3];
  const idle = new THREE.AnimationClip('idle', 3, [
    new THREE.VectorKeyframeTrack(
      '.bones[hips].position',
      idleTimes,
      [
        0, baseHipY, 0,
        0, baseHipY + 0.018, 0,
        0, baseHipY, 0,
      ],
    ),
    quaternionTrack('chest', idleTimes, [
      new THREE.Vector3(0, 0, -0.006),
      new THREE.Vector3(0.005, 0.012, 0.006),
      new THREE.Vector3(0, 0, -0.006),
    ]),
    quaternionTrack('head', idleTimes, [
      new THREE.Vector3(0, -0.025, 0.006),
      new THREE.Vector3(0, 0.035, -0.006),
      new THREE.Vector3(0, -0.025, 0.006),
    ]),
  ]);

  const walkTimes = [0, 0.25, 0.5, 0.75, 1];
  const walk = new THREE.AnimationClip('walk', 1, [
    new THREE.VectorKeyframeTrack(
      '.bones[hips].position',
      walkTimes,
      [
        0, baseHipY, 0,
        0, baseHipY + 0.045, 0,
        0, baseHipY, 0,
        0, baseHipY + 0.045, 0,
        0, baseHipY, 0,
      ],
    ),
    quaternionTrack('left-thigh', walkTimes, [
      new THREE.Vector3(0.42, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(-0.42, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.42, 0, 0),
    ]),
    quaternionTrack('right-thigh', walkTimes, [
      new THREE.Vector3(-0.42, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.42, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(-0.42, 0, 0),
    ]),
    quaternionTrack('left-knee', walkTimes, [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.18, 0, 0),
      new THREE.Vector3(0.58, 0, 0),
      new THREE.Vector3(0.1, 0, 0),
      new THREE.Vector3(0, 0, 0),
    ]),
    quaternionTrack('right-knee', walkTimes, [
      new THREE.Vector3(0.58, 0, 0),
      new THREE.Vector3(0.1, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.18, 0, 0),
      new THREE.Vector3(0.58, 0, 0),
    ]),
    quaternionTrack('left-shoulder', walkTimes, [
      new THREE.Vector3(-0.34, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.34, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(-0.34, 0, 0),
    ]),
    quaternionTrack('right-shoulder', walkTimes, [
      new THREE.Vector3(0.34, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(-0.34, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0.34, 0, 0),
    ]),
  ]);

  const waveTimes = [0, 0.5, 1, 1.5, 2];
  const wave = new THREE.AnimationClip('wave', 2, [
    quaternionTrack('right-shoulder', waveTimes, [
      new THREE.Vector3(-0.08, 0, 1.48),
      new THREE.Vector3(-0.14, 0, 1.58),
      new THREE.Vector3(-0.08, 0, 1.48),
      new THREE.Vector3(-0.14, 0, 1.58),
      new THREE.Vector3(-0.08, 0, 1.48),
    ]),
    quaternionTrack('right-elbow', waveTimes, [
      new THREE.Vector3(0, 0, 0.9),
      new THREE.Vector3(0, 0.25, 1.05),
      new THREE.Vector3(0, -0.25, 0.9),
      new THREE.Vector3(0, 0.25, 1.05),
      new THREE.Vector3(0, 0, 0.9),
    ]),
    quaternionTrack('right-wrist', waveTimes, [
      new THREE.Vector3(0, -0.35, 0),
      new THREE.Vector3(0, 0.35, 0),
      new THREE.Vector3(0, -0.35, 0),
      new THREE.Vector3(0, 0.35, 0),
      new THREE.Vector3(0, -0.35, 0),
    ]),
    quaternionTrack('chest', waveTimes, [
      new THREE.Vector3(0, 0, 0.02),
      new THREE.Vector3(0, 0, 0.035),
      new THREE.Vector3(0, 0, 0.02),
      new THREE.Vector3(0, 0, 0.035),
      new THREE.Vector3(0, 0, 0.02),
    ]),
  ]);
  return [idle, walk, wave];
}

export function createConstructionWorkerRefined(): THREE.Group {
  const root = new THREE.Group();
  root.name = 'construction-worker-avatar-refined';
  const materials = createMaterials();
  const nodes: Record<string, THREE.Object3D> = { root };
  const bones: Record<string, THREE.Bone> = {};
  const sockets: Record<string, THREE.Object3D> = {};

  const rigRoot = createBone('rig-root', root, [0, 0, 0], bones);
  const hips = createBone('hips', rigRoot, [0, 3.54, 0], bones);
  const spine = createBone('spine', hips, [0, 0.4, 0], bones);
  const chest = createBone('chest', spine, [0, 0.72, 0], bones);
  const neck = createBone('neck', chest, [0, 0.72, 0], bones);
  const head = createBone('head', neck, [0, 0.26, 0], bones);

  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const shoulder = createBone(
      `${side}-shoulder`,
      chest,
      [sign * 0.68, 0.68, 0],
      bones,
    );
    const elbow = createBone(
      `${side}-elbow`,
      shoulder,
      [sign * 0.3, -1.2, 0],
      bones,
    );
    createBone(
      `${side}-wrist`,
      elbow,
      [sign * 0.25, -0.79, 0],
      bones,
    );
    const thigh = createBone(
      `${side}-thigh`,
      hips,
      [sign * 0.42, -0.04, 0],
      bones,
    );
    const knee = createBone(
      `${side}-knee`,
      thigh,
      [sign * 0.08, -1.48, 0],
      bones,
    );
    createBone(
      `${side}-ankle`,
      knee,
      [sign * 0.09, -1.35, 0],
      bones,
    );
  }

  root.updateMatrixWorld(true);
  const skeletonBones = Object.values(bones);
  const skeleton = new THREE.Skeleton(skeletonBones);
  const boneIndex = Object.fromEntries(
    skeletonBones.map((bone, index) => [bone.name, index]),
  ) as Record<string, number>;
  const world = (name: string) =>
    bones[name].getWorldPosition(new THREE.Vector3());

  const piecesByMaterial = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const materialOrder: THREE.Material[] = [];
  const addPiece = (
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    resolve: (position: THREE.Vector3) => SkinInfluence[],
  ) => {
    addSkinAttributes(geometry, resolve);
    if (!piecesByMaterial.has(material)) {
      piecesByMaterial.set(material, []);
      materialOrder.push(material);
    }
    piecesByMaterial.get(material)?.push(geometry);
  };
  const rigid = (boneName: string) => () =>
    [[boneIndex[boneName], 1] as SkinInfluence];

  addPiece(
    radialLoftGeometry(
      [
        { y: 3.68, rx: 0.58, front: 0.33, back: 0.31 },
        { y: 4.12, rx: 0.62, front: 0.36, back: 0.33 },
        { y: 4.62, rx: 0.69, front: 0.4, back: 0.35, z: 0.035 },
        { y: 5.08, rx: 0.8, front: 0.37, back: 0.34, z: 0.018 },
        { y: 5.38, rx: 0.6, front: 0.31, back: 0.3 },
      ],
      14,
    ),
    materials.shirt,
    (point) => {
      const blend = THREE.MathUtils.clamp((point.y - 4.2) / 0.75, 0, 1);
      return [
        [boneIndex.spine, 1 - blend],
        [boneIndex.chest, blend],
      ];
    },
  );

  addPiece(
    radialLoftGeometry(
      [
        { y: 3.18, rx: 0.72, front: 0.36, back: 0.38 },
        { y: 3.45, rx: 0.78, front: 0.38, back: 0.41, z: -0.025 },
        { y: 3.72, rx: 0.66, front: 0.35, back: 0.35 },
      ],
      14,
      false,
    ),
    materials.trouser,
    rigid('hips'),
  );

  const vestRows: VestRow[] = [
    { y: 3.76, inner: 0.07, outer: 0.59, rx: 0.62, front: 0.38, back: 0.35 },
    { y: 4.38, inner: 0.08, outer: 0.64, rx: 0.67, front: 0.41, back: 0.36 },
    { y: 4.92, inner: 0.14, outer: 0.72, rx: 0.76, front: 0.4, back: 0.36 },
    { y: 5.38, inner: 0.27, outer: 0.63, rx: 0.66, front: 0.34, back: 0.32 },
  ];
  for (const side of ['left', 'right'] as const) {
    addPiece(
      frontPatchGeometry(vestRows, side),
      materials.vest,
      (point) => {
        const blend = THREE.MathUtils.clamp((point.y - 4.2) / 0.75, 0, 1);
        return [
          [boneIndex.spine, 1 - blend],
          [boneIndex.chest, blend],
        ];
      },
    );
  }
  addPiece(
    backShellGeometry(vestRows),
    materials.vest,
    (point) => {
      const blend = THREE.MathUtils.clamp((point.y - 4.2) / 0.75, 0, 1);
      return [
        [boneIndex.spine, 1 - blend],
        [boneIndex.chest, blend],
      ];
    },
  );

  const reflectorRows: VestRow[] = vestRows.map((row) => ({
    ...row,
    inner: 0.43,
    outer: 0.53,
  }));
  for (const side of ['left', 'right'] as const) {
    addPiece(
      frontPatchGeometry(reflectorRows, side, 2, 0.068),
      materials.reflective,
      (point) => {
        const blend = THREE.MathUtils.clamp((point.y - 4.2) / 0.75, 0, 1);
        return [
          [boneIndex.spine, 1 - blend],
          [boneIndex.chest, blend],
        ];
      },
    );
    const waistRows = [
      { ...vestRows[0], y: 4.02 },
      { ...vestRows[1], y: 4.18 },
    ];
    addPiece(
      frontPatchGeometry(waistRows, side, 4, 0.07),
      materials.reflective,
      rigid('spine'),
    );
  }
  addPiece(
    backShellGeometry(
      [
        { ...vestRows[0], y: 4.02 },
        { ...vestRows[1], y: 4.18 },
      ],
      12,
      0.06,
    ),
    materials.reflective,
    rigid('spine'),
  );
  for (const side of ['left', 'right'] as const) {
    addPiece(
      backPatchGeometry(reflectorRows, side),
      materials.reflective,
      (point) => {
        const blend = THREE.MathUtils.clamp((point.y - 4.2) / 0.75, 0, 1);
        return [
          [boneIndex.spine, 1 - blend],
          [boneIndex.chest, blend],
        ];
      },
    );
  }

  addPiece(
    radialLoftGeometry(
      [
        { y: 5.27, rx: 0.17, front: 0.17, back: 0.16 },
        { y: 5.72, rx: 0.15, front: 0.15, back: 0.14 },
      ],
      10,
    ),
    materials.skin,
    rigid('neck'),
  );
  addPiece(
    radialLoftGeometry(
      [
        { y: 5.68, rx: 0.12, front: 0.18, back: 0.18 },
        { y: 5.78, rx: 0.25, front: 0.31, back: 0.29 },
        { y: 5.95, rx: 0.37, front: 0.41, back: 0.36 },
        { y: 6.23, rx: 0.44, front: 0.44, back: 0.4 },
        { y: 6.48, rx: 0.41, front: 0.39, back: 0.4 },
        { y: 6.6, rx: 0.3, front: 0.3, back: 0.33 },
      ],
      14,
    ),
    materials.faceSkin,
    rigid('head'),
  );

  for (const side of ['left', 'right'] as const) {
    const shoulder = world(`${side}-shoulder`);
    const elbow = world(`${side}-elbow`);
    const wrist = world(`${side}-wrist`);
    const thigh = world(`${side}-thigh`);
    const knee = world(`${side}-knee`);
    const ankle = world(`${side}-ankle`);

    addPiece(
      segmentLoftGeometry(
        shoulder,
        elbow.clone().lerp(wrist, -0.03),
        [
          { t: 0, rx: 0.11, rz: 0.12 },
          { t: 0.2, rx: 0.24, rz: 0.22 },
          { t: 0.82, rx: 0.19, rz: 0.18 },
          { t: 1, rx: 0.2, rz: 0.19 },
        ],
        10,
      ),
      materials.shirt,
      rigid(`${side}-shoulder`),
    );
    addPiece(
      segmentLoftGeometry(
        elbow.clone().add(new THREE.Vector3(0, 0.02, 0)),
        wrist,
        [
          { t: 0, rx: 0.185, rz: 0.175 },
          { t: 0.55, rx: 0.13, rz: 0.125 },
          { t: 1, rx: 0.085, rz: 0.085 },
        ],
        9,
      ),
      materials.skin,
      rigid(`${side}-elbow`),
    );
    addPiece(
      segmentLoftGeometry(
        shoulder.clone().lerp(elbow, 0.82),
        shoulder.clone().lerp(elbow, 1.08),
        [
          { t: 0, rx: 0.215, rz: 0.2 },
          { t: 1, rx: 0.195, rz: 0.18 },
        ],
        10,
      ),
      materials.shirtShadow,
      rigid(`${side}-elbow`),
    );

    addPiece(
      segmentLoftGeometry(
        thigh,
        knee,
        [
          { t: 0, rx: 0.42, rz: 0.38 },
          { t: 0.4, rx: 0.4, rz: 0.36 },
          { t: 0.82, rx: 0.305, rz: 0.29 },
          { t: 1, rx: 0.3, rz: 0.29 },
        ],
        11,
      ),
      materials.trouser,
      rigid(`${side}-thigh`),
    );
    addPiece(
      segmentLoftGeometry(
        knee,
        ankle,
        [
          { t: 0, rx: 0.295, rz: 0.285 },
          { t: 0.45, rx: 0.3, rz: 0.285 },
          { t: 0.82, rx: 0.265, rz: 0.25 },
          { t: 1, rx: 0.255, rz: 0.24 },
        ],
        11,
      ),
      materials.trouser,
      rigid(`${side}-knee`),
    );
    addPiece(
      segmentLoftGeometry(
        knee.clone().add(new THREE.Vector3(0, 0.11, 0)),
        knee.clone().add(new THREE.Vector3(0, -0.14, 0)),
        [
          { t: 0, rx: 0.295, rz: 0.285 },
          { t: 0.5, rx: 0.31, rz: 0.295 },
          { t: 1, rx: 0.295, rz: 0.28 },
        ],
        11,
      ),
      materials.trouser,
      rigid(`${side}-knee`),
    );
    addPiece(
      segmentLoftGeometry(
        ankle.clone().add(new THREE.Vector3(0, 0.13, 0)),
        ankle.clone().add(new THREE.Vector3(0, -0.12, 0)),
        [
          { t: 0, rx: 0.265, rz: 0.25 },
          { t: 0.5, rx: 0.28, rz: 0.265 },
          { t: 1, rx: 0.26, rz: 0.25 },
        ],
        11,
      ),
      materials.trouser,
      rigid(`${side}-ankle`),
    );

    addPiece(
      segmentLoftGeometry(
        ankle.clone().add(new THREE.Vector3(0, -0.12, 0)),
        ankle.clone().add(new THREE.Vector3(0, -0.42, 0)),
        [
          { t: 0, rx: 0.22, rz: 0.21 },
          { t: 0.6, rx: 0.255, rz: 0.25 },
          { t: 1, rx: 0.275, rz: 0.28 },
        ],
        10,
      ),
      materials.boot,
      rigid(`${side}-ankle`),
    );
    addPiece(
      radialLoftGeometry(
        [
          {
            y: -0.02,
            rx: 0.33,
            front: 0.62,
            back: 0.3,
            x: ankle.x,
            z: 0.08,
          },
          {
            y: 0.15,
            rx: 0.33,
            front: 0.62,
            back: 0.3,
            x: ankle.x,
            z: 0.08,
          },
        ],
        12,
      ),
      materials.sole,
      rigid(`${side}-ankle`),
    );
    addPiece(
      radialLoftGeometry(
        [
          {
            y: 0.15,
            rx: 0.31,
            front: 0.57,
            back: 0.27,
            x: ankle.x,
            z: 0.08,
          },
          {
            y: 0.39,
            rx: 0.28,
            front: 0.49,
            back: 0.24,
            x: ankle.x,
            z: 0.08,
          },
          {
            y: 0.45,
            rx: 0.255,
            front: 0.37,
            back: 0.22,
            x: ankle.x,
            z: 0.04,
          },
        ],
        12,
      ),
      materials.bootLight,
      rigid(`${side}-ankle`),
    );
  }

  const mergedByMaterial = materialOrder.map((material) => {
    const geometries = piecesByMaterial.get(material) ?? [];
    return geometries.length === 1
      ? geometries[0]
      : mergeGeometries(geometries, false);
  });
  if (mergedByMaterial.some((geometry) => !geometry)) {
    throw new Error('Unable to merge construction worker material geometry.');
  }
  const merged = mergeGeometries(
    mergedByMaterial as THREE.BufferGeometry[],
    true,
  );
  if (!merged) throw new Error('Unable to merge construction worker geometry.');

  root.remove(rigRoot);
  const skinned = new THREE.SkinnedMesh(merged, materialOrder);
  skinned.name = 'construction-worker-skinned-mesh';
  skinned.castShadow = true;
  skinned.receiveShadow = true;
  skinned.frustumCulled = false;
  skinned.add(rigRoot);
  root.add(skinned);
  root.updateMatrixWorld(true);
  skeleton.calculateInverses();
  skinned.bind(skeleton);
  skinned.normalizeSkinWeights();
  // The reference has a compact adult head (including the hardhat), not the
  // oversized mascot proportions that the first procedural pass produced.
  // Apply this after binding so it deforms both the rigidly skinned head
  // vertices and all socketed facial/hair/helmet details.
  head.scale.set(0.72, 0.78, 0.78);
  head.updateMatrixWorld(true);
  skinned.computeBoundingBox();
  skinned.computeBoundingSphere();
  nodes.skinnedMesh = skinned;
  Object.assign(nodes, bones);

  const blinking = addFace(head, materials, nodes);
  const ponytail = addHairAndHelmet(head, materials, nodes);
  for (const side of ['left', 'right'] as const) {
    const shoulderCover = ellipsoid(
      `${side}-shoulder-cover`,
      materials.shirt,
      [0.18, 0.18, 0.2],
      8,
      6,
    );
    shoulderCover.position.y = -0.08;
    bones[`${side}-shoulder`].add(shoulderCover);
    addHand(bones[`${side}-wrist`], side, materials, nodes);
    addBootDetails(bones[`${side}-ankle`], side, materials);
  }
  addRigidClothingDetails(bones, materials, nodes);

  const collarOriginY = world('chest').y;
  const collarLeftGeometry = extrudedPanelGeometry(
    [
      [-0.34, 5.38],
      [-0.08, 5.32],
      [-0.16, 5.17],
      [-0.35, 5.28],
    ],
    0.028,
  );
  collarLeftGeometry.translate(0, -collarOriginY, 0.405);
  const collarLeft = mesh(
    collarLeftGeometry,
    materials.shirtShadow,
    'shirt-collar-left',
  );
  chest.add(collarLeft);
  const collarRightGeometry = extrudedPanelGeometry(
    [
      [0.34, 5.38],
      [0.08, 5.32],
      [0.16, 5.17],
      [0.35, 5.28],
    ],
    0.028,
  );
  collarRightGeometry.translate(0, -collarOriginY, 0.405);
  const collarRight = mesh(
    collarRightGeometry,
    materials.shirtShadow,
    'shirt-collar-right',
  );
  chest.add(collarRight);

  const placket = mesh(
    new THREE.BoxGeometry(0.065, 1.35, 0.025),
    materials.shirtShadow,
    'shirt-placket',
  );
  placket.position.set(0, -0.05, 0.414);
  chest.add(placket);
  for (let index = 0; index < 4; index += 1) {
    const button = mesh(
      new THREE.CylinderGeometry(0.022, 0.022, 0.018, 7),
      materials.shirtShadow,
      `shirt-button-${index + 1}`,
    );
    button.rotation.x = 90 * DEG;
    button.position.set(0, 0.15 - index * 0.22, 0.436);
    chest.add(button);
  }

  addSocket(head, 'head-top-socket', [0, 1.5, 0], sockets);
  addSocket(
    bones['left-wrist'],
    'left-hand-socket',
    [0, -0.62, 0],
    sockets,
  );
  addSocket(
    bones['right-wrist'],
    'right-hand-socket',
    [0, -0.62, 0],
    sockets,
  );

  const clips = createAnimationClips(hips.position.y);
  const mixer = new THREE.AnimationMixer(skinned);
  const actions = Object.fromEntries(
    clips.map((clip) => {
      const action = mixer.clipAction(clip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      return [clip.name, action];
    }),
  ) as Record<ConstructionWorkerAnimation, THREE.AnimationAction>;
  let activeAnimation: ConstructionWorkerAnimation = 'idle';
  let activeAction = actions.idle;
  activeAction.play();

  const runtime: ConstructionWorkerRuntime = {
    nodes,
    bones,
    sockets,
    colliders: [
      {
        id: 'body',
        type: 'capsule',
        node: 'spine',
        size: [1.45, 2.35, 0.82],
        offset: [0, 0.35, 0],
      },
      {
        id: 'head',
        type: 'sphere',
        node: 'head',
        size: [0.95, 1.15, 0.88],
        offset: [0, 0.52, 0],
      },
      {
        id: 'left-leg',
        type: 'capsule',
        node: 'left-thigh',
        size: [0.58, 2.72, 0.58],
      },
      {
        id: 'right-leg',
        type: 'capsule',
        node: 'right-thigh',
        size: [0.58, 2.72, 0.58],
      },
    ],
    destructionGroups: {
      helmet: [nodes.helmet],
      hair: [nodes.ponytail],
      leftArm: [bones['left-shoulder']],
      rightArm: [bones['right-shoulder']],
      leftLeg: [bones['left-thigh']],
      rightLeg: [bones['right-thigh']],
    },
    skeleton,
    mixer,
    clips,
    animation: 'idle',
    animationNames: ['idle', 'walk', 'wave'],
    setAnimation(name) {
      if (name === activeAnimation) return;
      const next = actions[name];
      next.reset().fadeIn(0.22).play();
      activeAction.fadeOut(0.22);
      activeAction = next;
      activeAnimation = name;
      this.animation = name;
    },
    updateAnimation(delta, elapsed) {
      mixer.update(delta);
      const blinkPhase = elapsed % 4.4;
      const blink =
        blinkPhase > 4.02 && blinkPhase < 4.2
          ? Math.max(0.09, Math.abs(blinkPhase - 4.11) / 0.09)
          : 1;
      blinking.forEach((eye) => {
        eye.scale.y = blink;
      });
      ponytail.rotation.z =
        activeAnimation === 'walk'
          ? Math.sin(elapsed * 5.2) * 0.055
          : Math.sin(elapsed * 0.9) * 0.018;
    },
  };

  root.userData.sculptRuntime = runtime;
  root.userData.sourceReference =
    '/references/construction-worker-turnaround.png';
  root.userData.style = 'reference-matched-low-poly';
  root.userData.headUnits = 6.45;
  root.userData.rigType = 'three-skeleton-skinned-mesh';
  return root;
}
