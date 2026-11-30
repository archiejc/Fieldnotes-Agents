import React, { useState } from 'react';
import { Check, Plus, X } from 'lucide-react';
import {
  STAGED_PRESET_SOURCES,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import { MODALITY_SHORT } from './EvidenceLocker';
import { ModalityVisualIcon } from './ModalityVisualIcon';

interface AddSourceModalProps {
  open: boolean;
  existingSources: ProjectSource[];
  onClose: () => void;
  onAddPreset: (presetId: string) => void;
  onAddCustom: (title: string, modality: SourceModality, content: string) => string | null;
}

export function AddSourceModal({
  open,
  existingSources,
  onClose,
  onAddPreset,
  onAddCustom,
}: AddSourceModalProps) {
  const [tab, setTab] = useState<'presets' | 'custom'>('presets');
  const [title, setTitle] = useState('');
  const [modality, setModality] = useState<SourceModality>('document');
  const [content, setContent] = useState('');
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const existingIds = new Set(existingSources.map((s) => s.id));

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const err = onAddCustom(title, modality, content);
    if (err) {
      setError(err);
      return;
    }
    setTitle('');
    setContent('');
    setError(null);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-black/30 backdrop-blur-[8px]"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-source-modal-title"
        className="relative z-10 w-full sm:max-w-lg lg-card rounded-t-3xl sm:rounded-[28px] p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] space-y-5"
      >
        <div className="flex items-center justify-between gap-3">
          <h2
            id="add-source-modal-title"
            className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--ink)]"
          >
            Add Source
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Add Source modal"
            className="h-8 w-8 rounded-full inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="inline-flex p-1 rounded-full lg-track">
          <button
            type="button"
            onClick={() => setTab('presets')}
            className={`min-h-[32px] px-4 rounded-full text-[12.5px] transition-all cursor-pointer ${
              tab === 'presets'
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            Case Files
          </button>
          <button
            type="button"
            onClick={() => setTab('custom')}
            className={`min-h-[32px] px-4 rounded-full text-[12.5px] transition-all cursor-pointer ${
              tab === 'custom'
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            Paste Note
          </button>
        </div>

        {tab === 'presets' ? (
          <div className="space-y-2.5">
            {STAGED_PRESET_SOURCES.map((preset) => {
              const alreadyAdded = existingIds.has(preset.source.id);
              return (
                <div
                  key={preset.presetId}
                  className="rounded-2xl border border-[var(--border)] p-3.5 flex items-start justify-between gap-4 bg-[var(--surface-solid)]/80"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <ModalityVisualIcon kind={preset.source.modality} size="sm" decorative />
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] font-mono text-[var(--ink-muted)]">
                        <span>{MODALITY_SHORT[preset.source.modality]}</span>
                        <span>·</span>
                        <span className="truncate">{preset.source.filename}</span>
                      </div>
                      <h3 className="text-[13.5px] font-semibold text-[var(--ink)]">
                        {preset.source.title}
                      </h3>
                      <p className="text-[12px] leading-relaxed text-[var(--ink-muted)]">
                        {preset.source.summary}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onAddPreset(preset.presetId)}
                    className={`min-h-[32px] px-3.5 rounded-full text-[12px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                      alreadyAdded
                        ? 'lg-btn text-[var(--ink-muted)]'
                        : 'bg-[var(--accent)] hover:opacity-90 text-white'
                    }`}
                  >
                    {alreadyAdded ? (
                      <>
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Added</span>
                      </>
                    ) : (
                      <>
                        <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Add</span>
                      </>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <form onSubmit={handleCustomSubmit} className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label htmlFor="custom-src-title" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                  Title
                </label>
                <input
                  id="custom-src-title"
                  type="text"
                  placeholder="e.g. Shopkeeper Witness Memo"
                  value={title}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (error) setError(null);
                  }}
                  className="w-full h-10 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13.5px] text-[var(--ink)]"
                />
              </div>
              <div>
                <label htmlFor="custom-src-mod" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                  Modality
                </label>
                <select
                  id="custom-src-mod"
                  value={modality}
                  onChange={(e) => setModality(e.target.value as SourceModality)}
                  className="w-full h-10 rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                >
                  <option value="document">Document (.pdf / .txt)</option>
                  <option value="audio">Audio (.mp3)</option>
                  <option value="image">Photo (.jpg)</option>
                  <option value="video">Video (.mp4)</option>
                </select>
              </div>
            </div>

            <div>
              <label htmlFor="custom-src-body" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                Excerpt or Transcript
              </label>
              <textarea
                id="custom-src-body"
                rows={4}
                placeholder="Paste interview lines, field note, or caption mentioning Lamp #07, East Alley, or South Street…"
                value={content}
                onChange={(e) => {
                  setContent(e.target.value);
                  if (error) setError(null);
                }}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] p-3 text-[13.5px] text-[var(--ink)] resize-none"
              />
            </div>

            {error && (
              <p role="alert" className="text-[12.5px] text-[#FF3B30] dark:text-[#FF453A]">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="lg-btn min-h-[36px] px-4 rounded-full text-[13px] font-medium text-[var(--ink-muted)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[36px] px-5 rounded-full bg-[var(--accent)] hover:opacity-90 text-white text-[13px] font-medium whitespace-nowrap cursor-pointer"
              >
                Add Source
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
