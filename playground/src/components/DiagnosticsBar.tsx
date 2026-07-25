import type { RuntimeDiagnostics } from '../types';
import { ChevronIcon } from './Icons';

interface DiagnosticsBarProps {
  diagnostics: RuntimeDiagnostics;
}

function formatNumber(value: number) {
  return new Intl.NumberFormat('en-US').format(value);
}

export function DiagnosticsBar({ diagnostics }: DiagnosticsBarProps) {
  return (
    <footer className="diagnostics" aria-label="Runtime diagnostics">
      <div className="diagnostics-heading">
        <h2>Diagnostics</h2>
        <ChevronIcon />
      </div>
      <div className="diagnostics-grid">
        <div className="compile-status">
          <span>Runtime status</span>
          <strong>
            <i />
            Success
          </strong>
          <small>Local Three.js module loaded</small>
        </div>
        <dl>
          <div>
            <dt>Draw calls</dt>
            <dd>{formatNumber(diagnostics.drawCalls)}</dd>
          </div>
          <div>
            <dt>Triangles</dt>
            <dd>{formatNumber(diagnostics.triangles)}</dd>
          </div>
          <div>
            <dt>Geometries</dt>
            <dd>{formatNumber(diagnostics.geometries)}</dd>
          </div>
          <div>
            <dt>Textures</dt>
            <dd>{formatNumber(diagnostics.textures)}</dd>
          </div>
          <div className="fps-metric">
            <dt>FPS</dt>
            <dd>{diagnostics.fps}</dd>
            <small>{diagnostics.frameTime} ms</small>
          </div>
        </dl>
      </div>
    </footer>
  );
}
