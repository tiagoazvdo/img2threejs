import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { PlaygroundModelFactory } from '../models/types';
import type {
  CameraView,
  RuntimeDiagnostics,
  SceneSettings,
} from '../types';

type DiagnosticsListener = (diagnostics: RuntimeDiagnostics) => void;

interface AnimatedSculptRuntime {
  updateAnimation?: (delta: number, elapsed: number) => void;
  setAnimation?: (name: SceneSettings['animation']) => void;
}

export class PlaygroundScene {
  readonly renderer: THREE.WebGLRenderer;

  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(45, 1, 0.05, 150);
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;
  private readonly grid = new THREE.GridHelper(18, 36, 0x384653, 0x1e2831);
  private readonly axes = new THREE.AxesHelper(1.2);
  private readonly key = new THREE.DirectionalLight(0xffffff, 2.2);
  private readonly fill = new THREE.DirectionalLight(0x77bde8, 0.8);
  private readonly rim = new THREE.DirectionalLight(0xffd59a, 1.4);
  private readonly ambient = new THREE.HemisphereLight(0xddeeff, 0x11151a, 0.75);
  private readonly timer = new THREE.Timer();
  private readonly diagnosticsListener: DiagnosticsListener;

  private factory: PlaygroundModelFactory;
  private model?: THREE.Group;
  private animationFrame = 0;
  private frameCount = 0;
  private frameAccumulator = 0;
  private currentFps = 60;
  private currentFrameTime = 16.7;
  private lastDiagnosticsAt = 0;
  private elapsedTime = 0;
  private currentView: CameraView = 'three-quarter';
  private modelSize = new THREE.Vector3(4, 4, 4);
  private modelTarget = new THREE.Vector3(0, 1.8, 0);

  constructor(
    private readonly host: HTMLElement,
    factory: PlaygroundModelFactory,
    diagnosticsListener: DiagnosticsListener,
  ) {
    this.factory = factory;
    this.diagnosticsListener = diagnosticsListener;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.domElement.setAttribute('aria-label', 'Interactive Three.js model viewport');
    this.host.append(this.renderer.domElement);

    this.scene.background = new THREE.Color(0x0a0d11);
    this.scene.fog = new THREE.Fog(0x0a0d11, 12, 26);
    this.timer.connect(document);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const environment = pmrem.fromScene(new RoomEnvironment()).texture;
    this.scene.environment = environment;
    pmrem.dispose();

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.minDistance = 3.5;
    this.controls.maxDistance = 18;
    this.controls.target.set(0, 1.8, 0);

    this.grid.position.y = 0.01;
    this.scene.add(this.grid);
    this.axes.position.set(3.4, 0.04, 3.4);
    this.axes.visible = false;
    this.scene.add(this.axes);

    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(50, 128),
      new THREE.MeshStandardMaterial({
        color: 0x0e1318,
        metalness: 0.18,
        roughness: 0.78,
      }),
    );
    floor.name = 'review-floor';
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    this.key.position.set(5, 8, 5);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.camera.near = 0.5;
    this.key.shadow.camera.far = 30;
    this.fill.position.set(-5, 4, 4);
    this.rim.position.set(2, 5, -6);
    this.scene.add(this.key, this.fill, this.rim, this.ambient);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
    this.reloadModel();
    this.setCameraView('three-quarter');
    this.resize();
    this.animate();
  }

  setFactory(factory: PlaygroundModelFactory) {
    this.factory = factory;
    this.reloadModel();
  }

  reloadModel() {
    if (this.model) {
      this.scene.remove(this.model);
      this.disposeObject(this.model);
    }
    this.model = this.factory();
    this.scene.add(this.model);
    this.frameModel();
    this.setCameraView(this.currentView);
  }

  applySettings(settings: SceneSettings) {
    this.camera.fov = settings.fov;
    this.camera.updateProjectionMatrix();
    this.renderer.toneMappingExposure = settings.exposure;
    this.controls.autoRotate = settings.autoRotate;
    this.controls.autoRotateSpeed = 0.75;
    this.grid.visible = settings.showGrid;
    const floor = this.scene.getObjectByName('review-floor');
    if (floor instanceof THREE.Mesh) {
      floor.visible = true;
      const material = floor.material as THREE.MeshStandardMaterial;
      material.color.setHex(settings.showGrid ? 0x0e1318 : 0xf4f4f2);
      material.metalness = settings.showGrid ? 0.18 : 0;
      material.roughness = settings.showGrid ? 0.78 : 1;
    }
    const background = settings.showGrid ? 0x0a0d11 : 0xf4f4f2;
    (this.scene.background as THREE.Color).setHex(background);
    this.scene.fog?.color.setHex(background);
    this.axes.visible = settings.showAxes;
    this.getAnimatedRuntime()?.setAnimation?.(settings.animation);

    const modeScale = {
      studio: [1, 1, 1],
      neutral: [0.72, 1.15, 0.65],
      grazing: [0.48, 0.38, 1.55],
    }[settings.lightingMode];
    this.key.intensity = settings.keyIntensity * modeScale[0];
    this.fill.intensity = settings.fillIntensity * modeScale[1];
    this.rim.intensity = settings.rimIntensity * modeScale[2];

    this.model?.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material];
      for (const material of materials) {
        if ('wireframe' in material) {
          (material as THREE.MeshStandardMaterial).wireframe = settings.wireframe;
        }
      }
    });
  }

  setCameraView(view: CameraView) {
    this.currentView = view;
    const target = this.modelTarget;
    const verticalFov = THREE.MathUtils.degToRad(this.camera.fov);
    const distance =
      (this.modelSize.y * 0.56) / Math.tan(verticalFov / 2);
    this.controls.target.copy(target);
    if (view === 'front') {
      this.camera.position.set(0, target.y, distance);
    } else if (view === 'back') {
      this.camera.position.set(0, target.y, -distance);
    } else if (view === 'side') {
      this.camera.position.set(distance, target.y, 0);
    } else if (view === 'top') {
      this.camera.position.set(
        0.01,
        target.y + distance,
        0.01,
      );
    } else {
      this.camera.position.set(
        distance * 0.62,
        target.y + this.modelSize.y * 0.08,
        distance * 0.72,
      );
    }
    this.camera.up.set(0, 1, 0);
    if (view === 'top') {
      this.camera.up.set(0, 0, -1);
    }
    this.camera.lookAt(target);
    this.controls.update();
  }

  capture(filename = 'img2threejs-review.png') {
    this.renderer.render(this.scene, this.camera);
    const anchor = document.createElement('a');
    anchor.download = filename;
    anchor.href = this.renderer.domElement.toDataURL('image/png');
    anchor.click();
  }

  dispose() {
    cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.timer.dispose();
    if (this.model) this.disposeObject(this.model);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private animate = (timestamp?: DOMHighResTimeStamp) => {
    this.animationFrame = requestAnimationFrame(this.animate);
    this.timer.update(timestamp);
    const delta = Math.min(this.timer.getDelta(), 0.1);
    this.elapsedTime += delta;
    this.frameCount += 1;
    this.frameAccumulator += delta;
    if (this.frameAccumulator >= 0.5) {
      this.currentFps = this.frameCount / this.frameAccumulator;
      this.currentFrameTime = 1000 / Math.max(this.currentFps, 1);
      this.frameAccumulator = 0;
      this.frameCount = 0;
    }

    this.controls.update();
    this.getAnimatedRuntime()?.updateAnimation?.(delta, this.elapsedTime);
    this.renderer.render(this.scene, this.camera);

    const now = performance.now();
    if (now - this.lastDiagnosticsAt > 350) {
      this.lastDiagnosticsAt = now;
      this.diagnosticsListener({
        fps: Math.round(this.currentFps),
        frameTime: Number(this.currentFrameTime.toFixed(1)),
        drawCalls: this.renderer.info.render.calls,
        triangles: this.renderer.info.render.triangles,
        geometries: this.renderer.info.memory.geometries,
        textures: this.renderer.info.memory.textures,
      });
    }
  };

  private resize() {
    const width = Math.max(this.host.clientWidth, 1);
    const height = Math.max(this.host.clientHeight, 1);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  private frameModel() {
    if (!this.model) return;
    const box = new THREE.Box3().setFromObject(this.model);
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    this.model.position.x -= center.x;
    this.model.position.z -= center.z;
    this.model.position.y -= box.min.y;
    this.modelSize.copy(size);
    this.modelTarget.set(0, Math.max(size.y * 0.49, 1), 0);
    this.controls.target.copy(this.modelTarget);
    this.controls.update();
  }

  private getAnimatedRuntime() {
    return this.model?.userData.sculptRuntime as
      | AnimatedSculptRuntime
      | undefined;
  }

  private disposeObject(root: THREE.Object3D) {
    root.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      const materials = Array.isArray(object.material)
        ? object.material
        : [object.material];
      for (const material of materials) material.dispose();
    });
  }
}
