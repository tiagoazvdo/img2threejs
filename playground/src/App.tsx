import { useRef, useState } from 'react';
import { REVISION } from 'three';
import { DiagnosticsBar } from './components/DiagnosticsBar';
import { CameraIcon, CodeIcon, RefreshIcon } from './components/Icons';
import { ModelPanel } from './components/ModelPanel';
import { SceneInspector } from './components/SceneInspector';
import { Viewport, type ViewportHandle } from './components/Viewport';
import { modelRegistry } from './models/registry';
import type {
  CameraView,
  RuntimeDiagnostics,
  SceneSettings,
} from './types';

const DEFAULT_SETTINGS: SceneSettings = {
  fov: 45,
  exposure: 0.8,
  keyIntensity: 1.15,
  fillIntensity: 0.44,
  rimIntensity: 0.72,
  lightingMode: 'studio',
  showGrid: true,
  showAxes: false,
  wireframe: false,
  autoRotate: true,
  animation: 'idle',
};

const EMPTY_DIAGNOSTICS: RuntimeDiagnostics = {
  fps: 0,
  frameTime: 0,
  drawCalls: 0,
  triangles: 0,
  geometries: 0,
  textures: 0,
};

export function App() {
  const viewportRef = useRef<ViewportHandle>(null);
  const [selectedModelId, setSelectedModelId] = useState(modelRegistry[0].id);
  const [cameraView, setCameraView] = useState<CameraView>('three-quarter');
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [diagnostics, setDiagnostics] =
    useState<RuntimeDiagnostics>(EMPTY_DIAGNOSTICS);
  const [captureStatus, setCaptureStatus] = useState('');
  const selectedModel =
    modelRegistry.find((model) => model.id === selectedModelId) ??
    modelRegistry[0];

  const resetCamera = () => {
    setCameraView('three-quarter');
  };

  const captureReview = () => {
    viewportRef.current?.capture();
    setCaptureStatus('Review captured · PNG downloaded');
    window.setTimeout(() => setCaptureStatus(''), 2800);
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="wordmark">
          <CodeIcon />
          <span>img2threejs playground</span>
        </div>
        <nav aria-label="Playground actions">
          <span className="runtime-label">
            <i />
            Three.js r{REVISION} · local fork
          </span>
          <button
            className="header-button"
            onClick={() => viewportRef.current?.reload()}
            type="button"
          >
            <RefreshIcon />
            Reload model
          </button>
          <button
            className="header-button primary"
            onClick={captureReview}
            type="button"
          >
            <CameraIcon />
            Capture review
          </button>
        </nav>
      </header>

      <div className="workspace">
        <ModelPanel
          models={modelRegistry}
          onModelChange={setSelectedModelId}
          selectedModelId={selectedModelId}
        />
        <Viewport
          cameraView={cameraView}
          model={selectedModel}
          onCameraViewChange={setCameraView}
          onDiagnostics={setDiagnostics}
          ref={viewportRef}
          settings={settings}
        />
        <SceneInspector
          onResetCamera={resetCamera}
          onSettingsChange={setSettings}
          settings={settings}
        />
      </div>

      <DiagnosticsBar diagnostics={diagnostics} />
      <div
        aria-live="polite"
        className={`capture-toast ${captureStatus ? 'is-visible' : ''}`}
        role="status"
      >
        <CameraIcon />
        {captureStatus}
      </div>
    </div>
  );
}
