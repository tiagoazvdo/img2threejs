import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { PlaygroundModelDefinition } from '../models/types';
import { PlaygroundScene } from '../three/PlaygroundScene';
import type {
  CameraView,
  RuntimeDiagnostics,
  SceneSettings,
} from '../types';

export interface ViewportHandle {
  reload: () => void;
  capture: () => void;
}

interface ViewportProps {
  model: PlaygroundModelDefinition;
  settings: SceneSettings;
  cameraView: CameraView;
  onCameraViewChange: (view: CameraView) => void;
  onDiagnostics: (diagnostics: RuntimeDiagnostics) => void;
}

const CAMERA_OPTIONS: Array<{ id: CameraView; label: string }> = [
  { id: 'three-quarter', label: '3/4' },
  { id: 'front', label: 'Front' },
  { id: 'side', label: 'Side' },
  { id: 'back', label: 'Back' },
  { id: 'top', label: 'Top' },
];

export const Viewport = forwardRef<ViewportHandle, ViewportProps>(
  function Viewport(
    {
      model,
      settings,
      cameraView,
      onCameraViewChange,
      onDiagnostics,
    },
    forwardedRef,
  ) {
    const hostRef = useRef<HTMLDivElement>(null);
    const sceneRef = useRef<PlaygroundScene | null>(null);

    useEffect(() => {
      if (!hostRef.current) return;
      const scene = new PlaygroundScene(
        hostRef.current,
        model.factory,
        onDiagnostics,
      );
      sceneRef.current = scene;
      scene.applySettings(settings);
      scene.setCameraView(cameraView);
      return () => {
        scene.dispose();
        sceneRef.current = null;
      };
    }, []);

    useEffect(() => {
      sceneRef.current?.setFactory(model.factory);
    }, [model]);

    useEffect(() => {
      sceneRef.current?.applySettings(settings);
    }, [settings]);

    useEffect(() => {
      sceneRef.current?.setCameraView(cameraView);
    }, [cameraView]);

    useImperativeHandle(
      forwardedRef,
      () => ({
        reload: () => sceneRef.current?.reloadModel(),
        capture: () => sceneRef.current?.capture(),
      }),
      [],
    );

    return (
      <main className="viewport-shell">
        <div className="viewport-toolbar" aria-label="Camera views">
          {CAMERA_OPTIONS.map((option) => (
            <button
              className={option.id === cameraView ? 'is-active' : ''}
              key={option.id}
              onClick={() => onCameraViewChange(option.id)}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="viewport-canvas" ref={hostRef} />
        {settings.showGrid ? (
          <div className="viewport-hint">Drag to orbit · Wheel to zoom</div>
        ) : null}
      </main>
    );
  },
);
