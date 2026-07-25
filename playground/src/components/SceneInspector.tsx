import type { Dispatch, SetStateAction } from 'react';
import type {
  LightingMode,
  ModelAnimation,
  SceneSettings,
} from '../types';
import { ChevronIcon } from './Icons';

interface SceneInspectorProps {
  settings: SceneSettings;
  onSettingsChange: Dispatch<SetStateAction<SceneSettings>>;
  onResetCamera: () => void;
}

interface SliderProps {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
}

function Slider({
  label,
  min,
  max,
  step,
  value,
  onChange,
}: SliderProps) {
  return (
    <label className="slider-row">
      <span>{label}</span>
      <output>{value.toFixed(step < 1 ? 2 : 0)}</output>
      <input
        max={max}
        min={min}
        onChange={(event) => onChange(Number(event.target.value))}
        step={step}
        type="range"
        value={value}
      />
    </label>
  );
}

function Toggle({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="toggle-row">
      <span>{label}</span>
      <input
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        type="checkbox"
      />
      <i aria-hidden="true" />
    </label>
  );
}

export function SceneInspector({
  settings,
  onSettingsChange,
  onResetCamera,
}: SceneInspectorProps) {
  const update = <Key extends keyof SceneSettings>(
    key: Key,
    value: SceneSettings[Key],
  ) => {
    onSettingsChange((current) => ({ ...current, [key]: value }));
  };

  return (
    <aside className="panel scene-panel" aria-label="Scene inspector">
      <div className="panel-heading">
        <h2>Scene</h2>
        <ChevronIcon />
      </div>
      <div className="panel-content">
        <section className="inspector-section">
          <h3>Animation</h3>
          <label className="select-row">
            <span>Preview clip</span>
            <span className="select-wrap">
              <select
                onChange={(event) =>
                  update('animation', event.target.value as ModelAnimation)
                }
                value={settings.animation}
              >
                <option value="idle">Idle</option>
                <option value="walk">Walk cycle</option>
                <option value="wave">Wave</option>
              </select>
              <ChevronIcon />
            </span>
          </label>
        </section>

        <section className="inspector-section">
          <h3>Camera</h3>
          <div className="static-row">
            <span>Projection</span>
            <strong>Perspective</strong>
          </div>
          <Slider
            label="FOV"
            max={75}
            min={25}
            onChange={(value) => update('fov', value)}
            step={1}
            value={settings.fov}
          />
          <button
            className="secondary-button full-width"
            onClick={onResetCamera}
            type="button"
          >
            Reset camera
          </button>
        </section>

        <section className="inspector-section">
          <h3>Lighting</h3>
          <label className="select-row">
            <span>Mode</span>
            <span className="select-wrap">
              <select
                onChange={(event) =>
                  update('lightingMode', event.target.value as LightingMode)
                }
                value={settings.lightingMode}
              >
                <option value="studio">Studio (3 point)</option>
                <option value="neutral">Neutral</option>
                <option value="grazing">Grazing detail</option>
              </select>
              <ChevronIcon />
            </span>
          </label>
          <Slider
            label="Key intensity"
            max={4}
            min={0}
            onChange={(value) => update('keyIntensity', value)}
            step={0.05}
            value={settings.keyIntensity}
          />
          <Slider
            label="Fill intensity"
            max={3}
            min={0}
            onChange={(value) => update('fillIntensity', value)}
            step={0.05}
            value={settings.fillIntensity}
          />
          <Slider
            label="Rim intensity"
            max={4}
            min={0}
            onChange={(value) => update('rimIntensity', value)}
            step={0.05}
            value={settings.rimIntensity}
          />
        </section>

        <section className="inspector-section">
          <h3>Scene</h3>
          <Toggle
            checked={settings.showGrid}
            label="Show grid"
            onChange={(value) => update('showGrid', value)}
          />
          <Toggle
            checked={settings.showAxes}
            label="Show axes"
            onChange={(value) => update('showAxes', value)}
          />
          <Toggle
            checked={settings.wireframe}
            label="Wireframe"
            onChange={(value) => update('wireframe', value)}
          />
          <Toggle
            checked={settings.autoRotate}
            label="Auto-rotate"
            onChange={(value) => update('autoRotate', value)}
          />
        </section>

        <section className="inspector-section">
          <h3>Renderer</h3>
          <div className="static-row">
            <span>Tone mapping</span>
            <strong>ACESFilmic</strong>
          </div>
          <Slider
            label="Exposure"
            max={2}
            min={0.25}
            onChange={(value) => update('exposure', value)}
            step={0.05}
            value={settings.exposure}
          />
        </section>
      </div>
    </aside>
  );
}
