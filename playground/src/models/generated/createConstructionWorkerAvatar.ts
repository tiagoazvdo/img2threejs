import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export type ConstructionWorkerAnimation = 'idle' | 'walk' | 'wave';

export interface ConstructionWorkerRuntime {
  nodes: Record<string, THREE.Object3D>;
  sockets: Record<string, THREE.Object3D>;
  colliders: Array<{
    id: string;
    type: 'box' | 'capsule' | 'sphere';
    node: string;
    size: THREE.Vector3Tuple;
    offset?: THREE.Vector3Tuple;
  }>;
  destructionGroups: Record<string, THREE.Object3D[]>;
  animation: ConstructionWorkerAnimation;
  animationNames: ConstructionWorkerAnimation[];
  setAnimation: (name: ConstructionWorkerAnimation) => void;
  updateAnimation: (delta: number, elapsed: number) => void;
}

type Materials = ReturnType<typeof createMaterials>;

const DEG = Math.PI / 180;

function createMaterials() {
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
    skin: standard(0xc88f68, 0.62),
    skinLight: standard(0xd5a07a, 0.58),
    hair: standard(0x2e211b, 0.48),
    hairDark: standard(0x201714, 0.54),
    shirt: standard(0xc9cac5, 0.86),
    shirtShadow: standard(0xaeb0ac, 0.88),
    vest: standard(0x91ae00, 0.7),
    vestShadow: standard(0x788f00, 0.74),
    reflective: standard(0x646a65, 0.38),
    trouser: standard(0x303337, 0.8),
    trouserShadow: standard(0x25282b, 0.84),
    belt: standard(0x171819, 0.54),
    boot: standard(0x8d6841, 0.76),
    bootLight: standard(0xa27b4e, 0.7),
    sole: standard(0x20201e, 0.9),
    lace: standard(0x29231d, 0.82),
    eyeWhite: standard(0xded7cd, 0.34),
    eye: new THREE.MeshPhysicalMaterial({
      color: 0x3a251a,
      roughness: 0.12,
      clearcoat: 0.9,
      clearcoatRoughness: 0.08,
    }),
    pupil: standard(0x090706, 0.25),
    lips: standard(0x8f504b, 0.5),
    buckle: new THREE.MeshPhysicalMaterial({
      color: 0x8a8d88,
      roughness: 0.2,
      metalness: 0.82,
      clearcoat: 0.45,
      flatShading: true,
    }),
    helmet: new THREE.MeshPhysicalMaterial({
      color: 0xf3b51f,
      roughness: 0.34,
      clearcoat: 0.5,
      clearcoatRoughness: 0.22,
      flatShading: true,
    }),
    helmetShadow: new THREE.MeshPhysicalMaterial({
      color: 0xca8c12,
      roughness: 0.42,
      clearcoat: 0.25,
      flatShading: true,
    }),
  };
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

function taperedBoxGeometry(
  topWidth: number,
  bottomWidth: number,
  height: number,
  topDepth: number,
  bottomDepth: number,
) {
  const yTop = height / 2;
  const yBottom = -height / 2;
  const positions = new Float32Array([
    -bottomWidth / 2, yBottom, bottomDepth / 2,
    bottomWidth / 2, yBottom, bottomDepth / 2,
    bottomWidth / 2, yBottom, -bottomDepth / 2,
    -bottomWidth / 2, yBottom, -bottomDepth / 2,
    -topWidth / 2, yTop, topDepth / 2,
    topWidth / 2, yTop, topDepth / 2,
    topWidth / 2, yTop, -topDepth / 2,
    -topWidth / 2, yTop, -topDepth / 2,
  ]);
  const indices = [
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
    4, 5, 6, 4, 6, 7,
    3, 2, 1, 3, 1, 0,
  ];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function bootToeGeometry() {
  const positions = new Float32Array([
    -0.32, -0.16, -0.34,
    0.32, -0.16, -0.34,
    0.36, -0.16, 0.48,
    -0.36, -0.16, 0.48,
    -0.27, 0.2, -0.28,
    0.27, 0.2, -0.28,
    0.31, 0.13, 0.43,
    -0.31, 0.13, 0.43,
  ]);
  const indices = [
    0, 1, 5, 0, 5, 4,
    1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6,
    3, 0, 4, 3, 4, 7,
    4, 5, 6, 4, 6, 7,
    3, 2, 1, 3, 1, 0,
  ];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function extrudedPanel(
  points: Array<[number, number]>,
  depth: number,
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
  geometry.computeVertexNormals();
  return geometry;
}

function createEllipsoid(
  name: string,
  scale: THREE.Vector3Tuple,
  material: THREE.Material,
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

function createJoint(name: string, nodes: Record<string, THREE.Object3D>) {
  const joint = new THREE.Group();
  joint.name = name;
  nodes[name] = joint;
  return joint;
}

function createHangingSegment(
  name: string,
  length: number,
  radiusTop: number,
  radiusBottom: number,
  material: THREE.Material,
  segments = 7,
) {
  const result = mesh(
    new THREE.CylinderGeometry(
      radiusBottom,
      radiusTop,
      length,
      segments,
      1,
      false,
    ),
    material,
    name,
  );
  result.position.y = -length / 2;
  return result;
}

function cylinderBetween(
  name: string,
  start: THREE.Vector3,
  end: THREE.Vector3,
  radius: number,
  material: THREE.Material,
  segments = 6,
) {
  const direction = end.clone().sub(start);
  const result = mesh(
    new THREE.CylinderGeometry(radius, radius, direction.length(), segments, 1),
    material,
    name,
  );
  result.position.copy(start).add(end).multiplyScalar(0.5);
  result.quaternion.setFromUnitVectors(
    new THREE.Vector3(0, 1, 0),
    direction.normalize(),
  );
  return result;
}

function addSocket(
  parent: THREE.Object3D,
  id: string,
  position: THREE.Vector3Tuple,
  sockets: Record<string, THREE.Object3D>,
) {
  const socket = new THREE.Object3D();
  socket.name = id;
  socket.position.set(...position);
  socket.userData.socket = { id };
  parent.add(socket);
  sockets[id] = socket;
  return socket;
}

function createHand(
  side: 'left' | 'right',
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const hand = createJoint(`${side}-hand`, nodes);
  const palm = createEllipsoid(
    `${side}-palm`,
    [0.28, 0.42, 0.2],
    materials.skin,
    7,
    5,
  );
  palm.position.y = -0.19;
  hand.add(palm);

  const spread = side === 'left' ? -1 : 1;
  const fingerGeometry = new THREE.CylinderGeometry(0.03, 0.038, 0.24, 5, 1);
  const fingers = new THREE.InstancedMesh(fingerGeometry, materials.skin, 4);
  fingers.name = `${side}-fingers`;
  fingers.castShadow = false;
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  for (let index = 0; index < 4; index += 1) {
    position.set(spread * (0.085 - index * 0.055), -0.49, 0);
    quaternion.identity();
    scale.set(1, 1 - index * 0.07, 1);
    matrix.compose(position, quaternion, scale);
    fingers.setMatrixAt(index, matrix);
  }
  fingers.instanceMatrix.needsUpdate = true;
  hand.add(fingers);
  const thumb = createHangingSegment(
    `${side}-thumb`,
    0.24,
    0.052,
    0.036,
    materials.skin,
    5,
  );
  thumb.position.set(spread * 0.17, -0.22, 0.015);
  thumb.rotation.z = spread * 42 * DEG;
  hand.add(thumb);
  return hand;
}

function createArm(
  side: 'left' | 'right',
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
  sockets: Record<string, THREE.Object3D>,
) {
  const sign = side === 'left' ? -1 : 1;
  const shoulder = createJoint(`${side}-shoulder`, nodes);
  shoulder.position.set(sign * 0.78, 1.35, 0);
  shoulder.rotation.z = sign * 8 * DEG;

  shoulder.add(
    createHangingSegment(
      `${side}-upper-arm`,
      1.12,
      0.24,
      0.2,
      materials.shirt,
    ),
  );

  const elbow = createJoint(`${side}-elbow`, nodes);
  elbow.position.y = -1.08;
  elbow.rotation.z = sign * 1.5 * DEG;
  shoulder.add(elbow);

  const cuff = mesh(
    new THREE.CylinderGeometry(0.23, 0.21, 0.23, 7, 1),
    materials.shirtShadow,
    `${side}-rolled-cuff`,
  );
  cuff.position.y = -0.06;
  elbow.add(cuff);

  const forearm = createHangingSegment(
    `${side}-forearm`,
    1.08,
    0.19,
    0.14,
    materials.skin,
  );
  forearm.position.y -= 0.17;
  elbow.add(forearm);

  const wrist = createJoint(`${side}-wrist`, nodes);
  wrist.position.y = -1.2;
  elbow.add(wrist);
  const hand = createHand(side, materials, nodes);
  wrist.add(hand);
  addSocket(hand, `${side}-hand-socket`, [0, -0.48, 0], sockets);
  return shoulder;
}

function createBoot(
  side: 'left' | 'right',
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const boot = createJoint(`${side}-boot`, nodes);
  const shaft = mesh(
    taperedBoxGeometry(0.46, 0.55, 0.72, 0.42, 0.5),
    materials.boot,
    `${side}-boot-shaft`,
  );
  shaft.position.y = -0.34;
  boot.add(shaft);

  const toe = mesh(bootToeGeometry(), materials.bootLight, `${side}-boot-toe`);
  toe.position.set(0, -0.64, 0.24);
  boot.add(toe);

  const sole = mesh(
    new THREE.BoxGeometry(0.74, 0.18, 1.16, 1, 1, 1),
    materials.sole,
    `${side}-boot-sole`,
  );
  sole.position.set(0, -0.86, 0.18);
  boot.add(sole);

  const heel = mesh(
    new THREE.BoxGeometry(0.74, 0.18, 0.36),
    materials.sole,
    `${side}-boot-heel`,
  );
  heel.position.set(0, -0.96, -0.22);
  boot.add(heel);

  const lacePoints: THREE.Vector3[] = [];
  for (let row = 0; row < 5; row += 1) {
    const y = -0.3 - row * 0.09;
    const z = 0.49 + row * 0.035;
    const halfWidth = 0.16 - row * 0.008;
    lacePoints.push(
      new THREE.Vector3(-halfWidth, y, z),
      new THREE.Vector3(halfWidth, y - 0.065, z + 0.012),
      new THREE.Vector3(halfWidth, y, z + 0.014),
      new THREE.Vector3(-halfWidth, y - 0.065, z + 0.026),
    );
  }
  const laces = new THREE.LineSegments(
    new THREE.BufferGeometry().setFromPoints(lacePoints),
    new THREE.LineBasicMaterial({ color: 0x29231d }),
  );
  laces.name = `${side}-boot-laces`;
  boot.add(laces);
  return boot;
}

function createLeg(
  side: 'left' | 'right',
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const sign = side === 'left' ? -1 : 1;
  const hip = createJoint(`${side}-hip`, nodes);
  hip.position.set(sign * 0.4, 0, 0);
  hip.rotation.z = sign * 1.5 * DEG;

  hip.add(
    createHangingSegment(
      `${side}-thigh`,
      1.74,
      0.38,
      0.33,
      materials.trouser,
      8,
    ),
  );

  const pocket = mesh(
    taperedBoxGeometry(0.28, 0.3, 0.62, 0.1, 0.12),
    materials.trouserShadow,
    `${side}-cargo-pocket`,
  );
  pocket.position.set(sign * 0.35, -0.68, 0.04);
  pocket.rotation.z = -sign * 2 * DEG;
  hip.add(pocket);
  const flap = mesh(
    new THREE.BoxGeometry(0.31, 0.12, 0.14),
    materials.trouser,
    `${side}-cargo-pocket-flap`,
  );
  flap.position.set(sign * 0.36, -0.41, 0.04);
  hip.add(flap);

  const knee = createJoint(`${side}-knee`, nodes);
  knee.position.y = -1.68;
  hip.add(knee);
  knee.add(
    createHangingSegment(
      `${side}-shin`,
      1.6,
      0.3,
      0.26,
      materials.trouser,
      8,
    ),
  );

  const ankle = createJoint(`${side}-ankle`, nodes);
  ankle.position.y = -1.55;
  knee.add(ankle);
  const boot = createBoot(side, materials, nodes);
  boot.scale.x = 1.23;
  ankle.add(boot);
  return hip;
}

function createFace(
  head: THREE.Group,
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const eyeGroups: THREE.Group[] = [];
  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const eyeGroup = createJoint(`${side}-eye`, nodes);
    eyeGroup.position.set(sign * 0.205, 0.11, 0.405);
    const white = createEllipsoid(
      `${side}-eye-white`,
      [0.19, 0.085, 0.06],
      materials.eyeWhite,
      8,
      5,
    );
    const iris = createEllipsoid(
      `${side}-iris`,
      [0.082, 0.072, 0.04],
      materials.eye,
      8,
      5,
    );
    iris.position.z = 0.055;
    const pupil = createEllipsoid(
      `${side}-pupil`,
      [0.038, 0.045, 0.026],
      materials.pupil,
      7,
      5,
    );
    pupil.position.z = 0.083;
    const catchlight = createEllipsoid(
      `${side}-eye-catchlight`,
      [0.018, 0.018, 0.012],
      materials.eyeWhite,
      6,
      4,
    );
    catchlight.position.set(-0.02, 0.025, 0.104);
    eyeGroup.add(white, iris, pupil, catchlight);
    eyeGroup.traverse((object) => {
      if (object instanceof THREE.Mesh) object.castShadow = false;
    });
    head.add(eyeGroup);
    eyeGroups.push(eyeGroup);

    const brow = mesh(
      new THREE.BoxGeometry(0.26, 0.06, 0.05),
      materials.hair,
      `${side}-eyebrow`,
    );
    brow.position.set(sign * 0.205, 0.255, 0.445);
    brow.rotation.z = -sign * 7 * DEG;
    head.add(brow);
  }

  const nose = mesh(
    new THREE.ConeGeometry(0.085, 0.24, 5, 1),
    materials.skinLight,
    'nose',
  );
  nose.position.set(0, -0.06, 0.47);
  nose.rotation.x = 83 * DEG;
  head.add(nose);

  const mouth = mesh(
    taperedBoxGeometry(0.18, 0.28, 0.055, 0.05, 0.055),
    materials.lips,
    'mouth',
  );
  mouth.position.set(0, -0.25, 0.43);
  mouth.rotation.z = 90 * DEG;
  head.add(mouth);

  return eyeGroups;
}

function createHairAndHelmet(
  head: THREE.Group,
  materials: Materials,
  nodes: Record<string, THREE.Object3D>,
) {
  const hairCap = mesh(
    new THREE.SphereGeometry(0.54, 9, 5, 0, Math.PI * 2, 0, Math.PI * 0.52),
    materials.hair,
    'hair-cap',
  );
  hairCap.position.set(0, 0.19, -0.04);
  hairCap.scale.set(0.95, 0.9, 0.93);
  head.add(hairCap);

  for (const side of ['left', 'right'] as const) {
    const sign = side === 'left' ? -1 : 1;
    const sideLock = createHangingSegment(
      `${side}-hair-lock`,
      0.48,
      0.1,
      0.055,
      materials.hairDark,
      6,
    );
    sideLock.position.set(sign * 0.36, 0.08, 0.02);
    sideLock.rotation.z = -sign * 5 * DEG;
    head.add(sideLock);
  }

  const ponytail = createJoint('ponytail-pivot', nodes);
  ponytail.position.set(0, 0.17, -0.47);
  head.add(ponytail);
  const tie = mesh(
    new THREE.TorusGeometry(0.11, 0.035, 5, 8),
    materials.hairDark,
    'ponytail-tie',
  );
  tie.rotation.x = 90 * DEG;
  ponytail.add(tie);
  const clumpSpecs = [
    [-0.08, -0.64, -0.03, -8],
    [0.08, -0.7, 0, 7],
    [0, -1.24, -0.02, 1],
  ] as const;
  for (let index = 0; index < clumpSpecs.length; index += 1) {
    const [x, y, z, angle] = clumpSpecs[index];
    const length = index === 2 ? 0.88 : 0.78;
    const clump = createHangingSegment(
      `ponytail-clump-${index + 1}`,
      length,
      index === 2 ? 0.17 : 0.2,
      index === 2 ? 0.06 : 0.09,
      index === 1 ? materials.hairDark : materials.hair,
      7,
    );
    clump.position.set(x, y + length / 2, z);
    clump.rotation.z = angle * DEG;
    ponytail.add(clump);
  }

  const helmetPivot = createJoint('helmet', nodes);
  helmetPivot.position.y = 0.33;
  head.add(helmetPivot);
  const shell = mesh(
    new THREE.SphereGeometry(
      0.61,
      12,
      5,
      0,
      Math.PI * 2,
      0,
      Math.PI / 2,
    ),
    materials.helmet,
    'helmet-shell',
  );
  shell.scale.set(0.7, 0.86, 0.96);
  helmetPivot.add(shell);
  const brim = mesh(
    new THREE.CylinderGeometry(0.7, 0.7, 0.09, 12, 1),
    materials.helmet,
    'helmet-brim',
  );
  brim.position.set(0, -0.02, 0.055);
  brim.scale.set(0.86, 1, 1.04);
  helmetPivot.add(brim);
  const band = mesh(
    new THREE.CylinderGeometry(0.62, 0.63, 0.09, 12, 1),
    materials.helmetShadow,
    'helmet-lower-band',
  );
  band.position.y = 0.04;
  band.scale.x = 0.88;
  helmetPivot.add(band);

  const ribOffsets = [-0.3, -0.15, 0, 0.15, 0.3];
  const ribGeometries: THREE.BufferGeometry[] = [];
  for (let index = 0; index < ribOffsets.length; index += 1) {
    const x = ribOffsets[index];
    const curve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(x * 0.74, 0.02, 0.57 - Math.abs(x) * 0.12),
      new THREE.Vector3(x * 0.42, 0.53 - Math.abs(x) * 0.22, 0.03),
      new THREE.Vector3(x * 0.74, 0.02, -0.52 + Math.abs(x) * 0.1),
    );
    ribGeometries.push(new THREE.TubeGeometry(curve, 8, 0.015, 4, false));
  }
  const ribs = mesh(
    mergeGeometries(ribGeometries, false),
    materials.helmetShadow,
    'helmet-ribs',
  );
  ribs.castShadow = false;
  helmetPivot.add(ribs);
  return ponytail;
}

function addVest(
  torso: THREE.Group,
  materials: Materials,
) {
  const leftPanel = mesh(
    extrudedPanel(
      [
        [-0.64, 1.48],
        [-0.32, 1.55],
        [-0.055, 1.08],
        [-0.055, 0.05],
        [-0.64, 0.02],
        [-0.7, 0.3],
        [-0.78, 1.12],
      ],
      0.06,
    ),
    materials.vest,
    'vest-left-panel',
  );
  leftPanel.position.z = 0.35;
  torso.add(leftPanel);

  const rightPanel = mesh(
    extrudedPanel(
      [
        [0.64, 1.48],
        [0.32, 1.55],
        [0.055, 1.08],
        [0.055, 0.05],
        [0.64, 0.02],
        [0.7, 0.3],
        [0.78, 1.12],
      ],
      0.06,
    ),
    materials.vest,
    'vest-right-panel',
  );
  rightPanel.position.z = 0.35;
  torso.add(rightPanel);

  const backPanel = mesh(
    extrudedPanel(
      [
        [-0.54, 1.55],
        [0.54, 1.55],
        [0.7, 1.25],
        [0.67, 0.08],
        [-0.67, 0.08],
        [-0.7, 1.25],
      ],
      0.055,
    ),
    materials.vestShadow,
    'vest-back-panel',
  );
  backPanel.position.z = -0.35;
  backPanel.rotation.y = Math.PI;
  torso.add(backPanel);

  for (const sign of [-1, 1]) {
    const vertical = mesh(
      new THREE.BoxGeometry(0.12, 1.17, 0.035),
      materials.reflective,
      `${sign < 0 ? 'left' : 'right'}-vest-vertical-reflector`,
    );
    vertical.position.set(sign * 0.51, 0.86, 0.405);
    vertical.rotation.z = -sign * 2.5 * DEG;
    torso.add(vertical);

    const waistFront = mesh(
      new THREE.BoxGeometry(0.59, 0.13, 0.04),
      materials.reflective,
      `${sign < 0 ? 'left' : 'right'}-vest-waist-reflector`,
    );
    waistFront.position.set(sign * 0.36, 0.47, 0.408);
    torso.add(waistFront);
  }

  const waistBack = mesh(
    new THREE.BoxGeometry(1.37, 0.13, 0.04),
    materials.reflective,
    'vest-back-waist-reflector',
  );
  waistBack.position.set(0, 0.47, -0.408);
  torso.add(waistBack);
}

function addShirtDetails(torso: THREE.Group, materials: Materials) {
  const collarLeft = mesh(
    extrudedPanel(
      [
        [-0.28, 1.58],
        [-0.03, 1.52],
        [-0.19, 1.1],
        [-0.42, 1.34],
      ],
      0.045,
    ),
    materials.shirt,
    'shirt-collar-left',
  );
  collarLeft.position.z = 0.39;
  torso.add(collarLeft);
  const collarRight = collarLeft.clone();
  collarRight.name = 'shirt-collar-right';
  collarRight.scale.x = -1;
  torso.add(collarRight);

  const placket = mesh(
    new THREE.BoxGeometry(0.1, 1.15, 0.035),
    materials.shirtShadow,
    'shirt-placket',
  );
  placket.position.set(0, 0.76, 0.382);
  torso.add(placket);
  for (let index = 0; index < 4; index += 1) {
    const button = mesh(
      new THREE.CylinderGeometry(0.025, 0.025, 0.025, 6),
      materials.shirtShadow,
      `shirt-button-${index + 1}`,
    );
    button.rotation.x = 90 * DEG;
    button.position.set(0, 1.13 - index * 0.22, 0.412);
    torso.add(button);
  }
}

function addBeltAndBuckle(
  hips: THREE.Group,
  materials: Materials,
) {
  const beltFront = mesh(
    new THREE.BoxGeometry(1.32, 0.16, 0.12),
    materials.belt,
    'belt-front',
  );
  beltFront.position.set(0, 0.13, 0.36);
  hips.add(beltFront);
  const beltBack = beltFront.clone();
  beltBack.name = 'belt-back';
  beltBack.position.z = -0.36;
  hips.add(beltBack);
  for (const sign of [-1, 1]) {
    const beltSide = mesh(
      new THREE.BoxGeometry(0.12, 0.16, 0.62),
      materials.belt,
      `${sign < 0 ? 'left' : 'right'}-belt-side`,
    );
    beltSide.position.x = sign * 0.66;
    beltSide.position.y = 0.13;
    hips.add(beltSide);
  }

  const buckle = createJoint('belt-buckle', {});
  buckle.position.set(0, 0.13, 0.435);
  const top = mesh(
    new THREE.BoxGeometry(0.38, 0.055, 0.055),
    materials.buckle,
    'buckle-top',
  );
  top.position.y = 0.12;
  const bottom = top.clone();
  bottom.name = 'buckle-bottom';
  bottom.position.y = -0.12;
  const left = mesh(
    new THREE.BoxGeometry(0.055, 0.29, 0.055),
    materials.buckle,
    'buckle-left',
  );
  left.position.x = -0.165;
  const right = left.clone();
  right.name = 'buckle-right';
  right.position.x = 0.165;
  buckle.add(top, bottom, left, right);
  hips.add(buckle);
}

export function createConstructionWorkerAvatar(): THREE.Group {
  const root = new THREE.Group();
  root.name = 'construction-worker-avatar';
  const materials = createMaterials();
  const nodes: Record<string, THREE.Object3D> = { root };
  const sockets: Record<string, THREE.Object3D> = {};

  const hips = createJoint('hips', nodes);
  hips.position.y = 3.92;
  root.add(hips);
  const pelvis = mesh(
    taperedBoxGeometry(1.2, 1.28, 0.36, 0.58, 0.64),
    materials.trouser,
    'pelvis',
  );
  pelvis.position.y = -0.02;
  hips.add(pelvis);
  addBeltAndBuckle(hips, materials);

  const leftHip = createLeg('left', materials, nodes);
  const rightHip = createLeg('right', materials, nodes);
  hips.add(leftHip, rightHip);

  const torso = createJoint('torso', nodes);
  torso.position.y = 3.92;
  root.add(torso);
  const shirtTorso = mesh(
    extrudedPanel(
      [
        [-0.28, 0.81],
        [-0.84, 0.57],
        [-0.62, -0.81],
        [0.62, -0.81],
        [0.84, 0.57],
        [0.28, 0.81],
      ],
      0.68,
    ),
    materials.shirt,
    'shirt-torso',
  );
  shirtTorso.position.y = 0.82;
  torso.add(shirtTorso);
  addShirtDetails(torso, materials);
  addVest(torso, materials);

  const leftShoulder = createArm('left', materials, nodes, sockets);
  const rightShoulder = createArm('right', materials, nodes, sockets);
  torso.add(leftShoulder, rightShoulder);

  const neck = createJoint('neck', nodes);
  neck.position.set(0, 1.62, 0);
  torso.add(neck);
  const neckMesh = mesh(
    new THREE.CylinderGeometry(0.2, 0.23, 0.42, 7, 1),
    materials.skin,
    'neck-mesh',
  );
  neckMesh.position.y = 0.17;
  neck.add(neckMesh);

  const head = createJoint('head', nodes);
  head.position.set(0, 0.48, 0.01);
  head.scale.set(0.95, 0.9, 0.95);
  neck.add(head);
  const face = createEllipsoid(
    'head-mesh',
    [0.86, 1.05, 0.82],
    materials.skin,
    10,
    7,
  );
  face.position.y = 0.12;
  head.add(face);
  const leftEar = createEllipsoid(
    'left-ear',
    [0.13, 0.27, 0.1],
    materials.skin,
    7,
    5,
  );
  leftEar.position.set(-0.46, 0.12, -0.01);
  const rightEar = leftEar.clone();
  rightEar.name = 'right-ear';
  rightEar.position.x = 0.46;
  head.add(leftEar, rightEar);
  const eyes = createFace(head, materials, nodes);
  const ponytail = createHairAndHelmet(head, materials, nodes);
  addSocket(head, 'head-top-socket', [0, 0.92, 0], sockets);

  const colliders: ConstructionWorkerRuntime['colliders'] = [
    { id: 'body', type: 'capsule', node: 'torso', size: [1.55, 3.15, 0.76], offset: [0, -0.45, 0] },
    { id: 'head', type: 'sphere', node: 'head', size: [0.9, 1.1, 0.86] },
    { id: 'left-leg', type: 'capsule', node: 'left-hip', size: [0.58, 3.15, 0.62] },
    { id: 'right-leg', type: 'capsule', node: 'right-hip', size: [0.58, 3.15, 0.62] },
  ];

  const baseRotations = {
    leftShoulderZ: leftShoulder.rotation.z,
    rightShoulderZ: rightShoulder.rotation.z,
    leftHipZ: leftHip.rotation.z,
    rightHipZ: rightHip.rotation.z,
  };

  const runtime: ConstructionWorkerRuntime = {
    nodes,
    sockets,
    colliders,
    destructionGroups: {
      helmet: [nodes.helmet],
      hair: [nodes['ponytail-pivot']],
      leftArm: [nodes['left-shoulder']],
      rightArm: [nodes['right-shoulder']],
      leftLeg: [nodes['left-hip']],
      rightLeg: [nodes['right-hip']],
    },
    animation: 'idle',
    animationNames: ['idle', 'walk', 'wave'],
    setAnimation(name) {
      this.animation = name;
    },
    updateAnimation(_delta, elapsed) {
      const resetPose = () => {
        hips.position.y = 3.92;
        torso.position.y = 3.92;
        torso.rotation.set(0, 0, 0);
        head.rotation.set(0, 0, 0);
        ponytail.rotation.set(0, 0, 0);
        leftShoulder.rotation.set(0, 0, baseRotations.leftShoulderZ);
        rightShoulder.rotation.set(0, 0, baseRotations.rightShoulderZ);
        leftHip.rotation.set(0, 0, baseRotations.leftHipZ);
        rightHip.rotation.set(0, 0, baseRotations.rightHipZ);
        nodes['left-elbow'].rotation.set(0, 0, -1.5 * DEG);
        nodes['right-elbow'].rotation.set(0, 0, 1.5 * DEG);
        nodes['left-knee'].rotation.set(0, 0, 0);
        nodes['right-knee'].rotation.set(0, 0, 0);
      };
      resetPose();

      if (this.animation === 'walk') {
        const stride = Math.sin(elapsed * 5.2);
        const counter = Math.cos(elapsed * 5.2);
        hips.position.y += Math.abs(counter) * 0.055;
        torso.rotation.y = stride * 0.035;
        leftHip.rotation.x = stride * 0.42;
        rightHip.rotation.x = -stride * 0.42;
        nodes['left-knee'].rotation.x = Math.max(0, -stride) * 0.55;
        nodes['right-knee'].rotation.x = Math.max(0, stride) * 0.55;
        leftShoulder.rotation.x = -stride * 0.38;
        rightShoulder.rotation.x = stride * 0.38;
        nodes['left-elbow'].rotation.x = Math.max(0, stride) * 0.24;
        nodes['right-elbow'].rotation.x = Math.max(0, -stride) * 0.24;
        ponytail.rotation.x = -0.08 + counter * 0.08;
      } else if (this.animation === 'wave') {
        const wave = Math.sin(elapsed * 6);
        rightShoulder.rotation.z = 145 * DEG;
        rightShoulder.rotation.x = -12 * DEG;
        nodes['right-elbow'].rotation.z = -105 * DEG + wave * 12 * DEG;
        nodes['right-wrist'].rotation.y = wave * 20 * DEG;
        torso.rotation.z = -2 * DEG;
        head.rotation.z = 2.5 * DEG;
        ponytail.rotation.z = -0.04 + wave * 0.025;
      } else {
        const breathe = Math.sin(elapsed * 1.8);
        const sway = Math.sin(elapsed * 0.72);
        hips.position.y += breathe * 0.012;
        torso.position.y += breathe * 0.012;
        torso.rotation.z = sway * 0.008;
        torso.rotation.x = breathe * 0.004;
        head.rotation.y = sway * 0.045;
        head.rotation.z = -sway * 0.009;
        leftShoulder.rotation.z += breathe * 0.008;
        rightShoulder.rotation.z -= breathe * 0.008;
        ponytail.rotation.z = -sway * 0.028;
        ponytail.rotation.x = breathe * 0.018;
      }

      const blinkPhase = elapsed % 4.2;
      const blink =
        blinkPhase > 3.82 && blinkPhase < 4.02
          ? Math.max(0.08, Math.abs(blinkPhase - 3.92) / 0.1)
          : 1;
      for (const eye of eyes) eye.scale.y = blink;
    },
  };

  root.userData.sculptRuntime = runtime;
  root.userData.sourceReference =
    '/references/construction-worker-turnaround.png';
  root.userData.style = 'stylized-low-poly';
  root.userData.headUnits = 6.5;
  return root;
}
