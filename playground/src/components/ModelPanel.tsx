import { useId, useRef, useState } from 'react';
import type { PlaygroundModelDefinition } from '../models/types';
import { ChevronIcon, ImageIcon } from './Icons';

interface ModelPanelProps {
  models: PlaygroundModelDefinition[];
  selectedModelId: string;
  onModelChange: (id: string) => void;
}

export function ModelPanel({
  models,
  selectedModelId,
  onModelChange,
}: ModelPanelProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [reference, setReference] = useState<{
    name: string;
    url: string;
  }>();
  const selectedModel =
    models.find((model) => model.id === selectedModelId) ?? models[0];
  const effectiveReference =
    reference ??
    (selectedModel.referenceUrl
      ? {
          name: selectedModel.referenceLabel ?? 'reference image',
          url: selectedModel.referenceUrl,
        }
      : undefined);

  const setReferenceFile = (file?: File) => {
    if (!file?.type.startsWith('image/')) return;
    if (reference) URL.revokeObjectURL(reference.url);
    setReference({ name: file.name, url: URL.createObjectURL(file) });
  };

  return (
    <aside className="panel model-panel" aria-label="Model controls">
      <div className="panel-heading">
        <h2>Model</h2>
        <ChevronIcon />
      </div>

      <div className="panel-content">
        <label className="field-label" htmlFor="sample-library">
          Sample library
        </label>
        <div className="select-wrap">
          <select
            id="sample-library"
            onChange={(event) => onModelChange(event.target.value)}
            value={selectedModelId}
          >
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name}
              </option>
            ))}
          </select>
          <ChevronIcon />
        </div>

        <article className="model-card is-selected">
          <div className="model-preview" aria-hidden="true">
            {selectedModel.previewUrl ? (
              <img alt="" src={selectedModel.previewUrl} />
            ) : (
              <span />
            )}
          </div>
          <div>
            <strong>{selectedModel.name}</strong>
            <small>{selectedModel.description}</small>
          </div>
        </article>

        <section className="panel-section">
          <h3>Reference</h3>
          <input
            accept="image/*"
            className="visually-hidden"
            id={inputId}
            onChange={(event) => setReferenceFile(event.target.files?.[0])}
            ref={inputRef}
            type="file"
          />
          <button
            className={`reference-drop ${effectiveReference ? 'has-reference' : ''}`}
            onClick={() => inputRef.current?.click()}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault();
              setReferenceFile(event.dataTransfer.files[0]);
            }}
            type="button"
          >
            {effectiveReference ? (
              <>
                <img alt="" src={effectiveReference.url} />
                <span>{effectiveReference.name}</span>
              </>
            ) : (
              <>
                <ImageIcon />
                <span>Drop reference image here</span>
                <small>or click to browse</small>
              </>
            )}
          </button>
        </section>

        <section className="panel-section generated-model">
          <h3>
            Generated model
            <span className="ready-indicator">Ready</span>
          </h3>
          <div className="file-row">
            <span>{selectedModel.sourceLabel}</span>
            <small>local</small>
          </div>
        </section>
      </div>
    </aside>
  );
}
