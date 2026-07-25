import * as THREE from 'three';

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

export function createMaterialRig(): THREE.Group {
  const root = new THREE.Group();
  root.name = 'material-rig';

  const teal = new THREE.MeshPhysicalMaterial({
    color: 0x0c7890,
    metalness: 0.72,
    roughness: 0.24,
    clearcoat: 0.6,
    clearcoatRoughness: 0.18,
  });
  const darkMetal = new THREE.MeshPhysicalMaterial({
    color: 0x161b20,
    metalness: 0.92,
    roughness: 0.28,
  });
  const brushedSteel = new THREE.MeshPhysicalMaterial({
    color: 0xb9c4ca,
    metalness: 0.96,
    roughness: 0.22,
    anisotropy: 0.45,
  });
  const gold = new THREE.MeshPhysicalMaterial({
    color: 0xb8893d,
    metalness: 0.9,
    roughness: 0.25,
  });
  const lens = new THREE.MeshPhysicalMaterial({
    color: 0x78dff3,
    emissive: 0x073742,
    emissiveIntensity: 0.85,
    metalness: 0.2,
    roughness: 0.12,
    transmission: 0.18,
    thickness: 0.6,
    clearcoat: 1,
  });

  const base = mesh(
    new THREE.CylinderGeometry(2.35, 2.65, 0.58, 96, 4),
    teal,
    'base-shell',
  );
  base.position.y = 0.32;
  root.add(base);

  const lowerRing = mesh(
    new THREE.TorusGeometry(2.42, 0.14, 20, 128),
    darkMetal,
    'lower-ring',
  );
  lowerRing.rotation.x = Math.PI / 2;
  lowerRing.position.y = 0.12;
  root.add(lowerRing);

  const upperRing = mesh(
    new THREE.TorusGeometry(2.12, 0.12, 20, 128),
    gold,
    'upper-ring',
  );
  upperRing.rotation.x = Math.PI / 2;
  upperRing.position.y = 0.63;
  root.add(upperRing);

  const pedestal = mesh(
    new THREE.CylinderGeometry(1.28, 1.52, 0.55, 96, 3),
    darkMetal,
    'pedestal',
  );
  pedestal.position.y = 0.82;
  root.add(pedestal);

  const orb = mesh(
    new THREE.SphereGeometry(1.52, 96, 64),
    teal,
    'orb-shell',
  );
  orb.position.y = 2.3;
  root.add(orb);

  const equator = mesh(
    new THREE.TorusGeometry(1.54, 0.1, 18, 128),
    darkMetal,
    'orb-equator',
  );
  equator.rotation.x = Math.PI / 2;
  equator.position.y = 2.3;
  root.add(equator);

  const faceRing = mesh(
    new THREE.TorusGeometry(1.18, 0.13, 24, 128),
    gold,
    'face-ring',
  );
  faceRing.position.set(0, 2.3, 1.04);
  root.add(faceRing);

  const face = mesh(
    new THREE.CylinderGeometry(1.04, 1.04, 0.2, 96),
    brushedSteel,
    'front-face',
  );
  face.rotation.x = Math.PI / 2;
  face.position.set(0, 2.3, 1.15);
  root.add(face);

  const innerLens = mesh(
    new THREE.CylinderGeometry(0.55, 0.55, 0.23, 96),
    lens,
    'inner-lens',
  );
  innerLens.rotation.x = Math.PI / 2;
  innerLens.position.set(0, 2.3, 1.28);
  root.add(innerLens);

  const ventGeometry = new THREE.BoxGeometry(0.16, 0.1, 0.34);
  const vents = new THREE.InstancedMesh(ventGeometry, darkMetal, 24);
  vents.name = 'radial-vents';
  vents.castShadow = true;
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3(1, 1, 1);
  for (let index = 0; index < 24; index += 1) {
    const angle = (index / 24) * Math.PI * 2;
    position.set(Math.cos(angle) * 2.12, 0.66, Math.sin(angle) * 2.12);
    quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), -angle);
    matrix.compose(position, quaternion, scale);
    vents.setMatrixAt(index, matrix);
  }
  root.add(vents);

  const boltGeometry = new THREE.CylinderGeometry(0.075, 0.075, 0.08, 20);
  const bolts = new THREE.InstancedMesh(boltGeometry, brushedSteel, 12);
  bolts.name = 'face-bolts';
  for (let index = 0; index < 12; index += 1) {
    const angle = (index / 12) * Math.PI * 2;
    position.set(Math.cos(angle) * 1.38, 2.3 + Math.sin(angle) * 1.38, 1.28);
    quaternion.setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    matrix.compose(position, quaternion, scale);
    bolts.setMatrixAt(index, matrix);
  }
  root.add(bolts);

  root.userData.sculptRuntime = {
    nodes: {
      root,
      base,
      pedestal,
      orb,
      face,
      innerLens,
    },
    sockets: {
      center: innerLens,
    },
    colliders: [],
    destructionGroups: {
      shell: [base, orb],
    },
  };

  return root;
}
