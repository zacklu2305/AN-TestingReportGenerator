import {
  Component,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Check, Loader2, Pencil, Plus, X } from 'lucide-react';
import { getForgetfulInputAttrs } from '../api';
import {
  MAX_SAMPLES,
  MAX_SAMPLE_NAME_LENGTH,
  SAMPLE_PRESETS,
  isDuplicateSampleName,
} from '../utils/samples';

export interface SampleDeleteProgress {
  sampleName: string;
  current: number;
  total: number;
  failedError: string | null;
}

interface SamplesCardProps {
  samples: string[];
  selectedSampleIndex: number;
  deleteProgress: SampleDeleteProgress | null;
  onSelectSample: (index: number) => void;
  onAddSample: (name: string) => void;
  onRenameSample: (index: number, nextName: string) => void;
  onRequestRemoveLast: () => void;
  onApplyPreset: (names: string[]) => void;
  onRetryDeletePhoto: () => void;
  onSkipDeletePhoto: () => void;
}

export function SamplesCard({
  samples,
  selectedSampleIndex,
  deleteProgress,
  onSelectSample,
  onAddSample,
  onRenameSample,
  onRequestRemoveLast,
  onApplyPreset,
  onRetryDeletePhoto,
  onSkipDeletePhoto,
}: SamplesCardProps) {
  const [newName, setNewName] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

  const [renamingIndex, setRenamingIndex] = useState<number | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const isDeleting = deleteProgress !== null;
  const atLimit = samples.length >= MAX_SAMPLES;

  useEffect(() => {
    if (renamingIndex !== null) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renamingIndex]);

  // Cancel inline rename if samples list changes unexpectedly
  useEffect(() => {
    if (renamingIndex !== null && renamingIndex >= samples.length) {
      setRenamingIndex(null);
      setRenameError(null);
    }
  }, [samples.length, renamingIndex]);

  function handleAddClick() {
    if (isDeleting || atLimit) return;
    const trimmed = newName.trim().slice(0, MAX_SAMPLE_NAME_LENGTH);
    if (!trimmed) return;
    if (isDuplicateSampleName(samples, trimmed)) {
      setAddError('This name is already used');
      return;
    }
    setAddError(null);
    setNewName('');
    onAddSample(trimmed);
  }

  function handleAddKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddClick();
    }
  }

  function startRename(index: number) {
    if (isDeleting) return;
    setRenamingIndex(index);
    setRenameValue(samples[index] ?? '');
    setRenameError(null);
  }

  function commitRename() {
    if (renamingIndex === null) return;
    const trimmed = renameValue.trim().slice(0, MAX_SAMPLE_NAME_LENGTH);
    if (!trimmed) {
      setRenamingIndex(null);
      setRenameError(null);
      return;
    }
    if (isDuplicateSampleName(samples, trimmed, renamingIndex)) {
      setRenameError('This name is already used');
      return;
    }
    onRenameSample(renamingIndex, trimmed);
    setRenamingIndex(null);
    setRenameError(null);
  }

  function cancelRename() {
    setRenamingIndex(null);
    setRenameError(null);
  }

  function handleRenameKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitRename();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelRename();
    }
  }

  return (
    <div className="glass-panel p-5 sm:p-6 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-[#1d1d1f]">
          Samples
        </h3>
        {samples.length >= 2 && (
          <span className="text-[12px] font-medium text-[#248a3d]">
            {samples.length} samples active
          </span>
        )}
      </div>

      <p className="text-[13px] text-[#86868b]">
        Use this when one panel has several parts, for example Veneer and Solid.
        Leave it empty for a normal report.
      </p>

      {/* Chips row */}
      {samples.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {samples.map((name, idx) => {
              const isSelected = idx === selectedSampleIndex;
              const isLast = idx === samples.length - 1;
              const isEditingThis = renamingIndex === idx;

              if (isEditingThis) {
                return (
                  <div
                    key={`rename-${idx}`}
                    className="inline-flex items-center gap-1 rounded-full border border-[#00227A] bg-white px-2 py-1"
                  >
                    <input
                      {...getForgetfulInputAttrs(`sample_rename_${idx}`)}
                      ref={renameInputRef}
                      type="text"
                      maxLength={MAX_SAMPLE_NAME_LENGTH}
                      value={renameValue}
                      onChange={(e) => {
                        setRenameValue(e.target.value);
                        if (renameError) setRenameError(null);
                      }}
                      onKeyDown={handleRenameKeyDown}
                      aria-label="Rename sample"
                      className="w-36 sm:w-44 bg-transparent px-1.5 text-[16px] sm:text-[13px] font-medium text-[#1d1d1f] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={commitRename}
                      aria-label="Save sample name"
                      className="flex h-6 w-6 items-center justify-center rounded-full bg-[#00227A] text-white hover:bg-[#0a35a3]"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={cancelRename}
                      aria-label="Cancel rename"
                      className="flex h-6 w-6 items-center justify-center rounded-full text-[#86868b] hover:bg-black/[0.06] hover:text-[#1d1d1f]"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                );
              }

              return (
                <div
                  key={`${idx}-${name}`}
                  className={`inline-flex items-center gap-1 rounded-full pl-3.5 pr-1.5 py-1 text-[13px] font-medium transition-colors ${
                    isSelected
                      ? 'bg-[#00227A] text-white border border-[#00227A]'
                      : 'glass-pill text-[#1d1d1f]'
                  }`}
                >
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => onSelectSample(idx)}
                    className="py-0.5 text-left disabled:opacity-60"
                  >
                    {name}
                  </button>

                  {isSelected && (
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={() => startRename(idx)}
                      aria-label={`Rename ${name}`}
                      className="flex h-6 w-6 items-center justify-center rounded-full text-white/85 transition-colors hover:bg-white/15 hover:text-white disabled:opacity-50"
                    >
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                    </button>
                  )}

                  {isLast && (
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={onRequestRemoveLast}
                      aria-label={`Remove ${name}`}
                      className={`flex h-6 w-6 items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
                        isSelected
                          ? 'text-white/85 hover:bg-white/15 hover:text-white'
                          : 'text-[#86868b] hover:bg-black/[0.06] hover:text-[#1d1d1f]'
                      }`}
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {renameError && (
            <p className="text-[12px] font-medium text-[#ff3b30]">
              {renameError}
            </p>
          )}
        </div>
      )}

      {/* Single-sample hint */}
      {samples.length === 1 && !isDeleting && (
        <p className="text-[12px] text-[#86868b]">
          Add at least one more sample
        </p>
      )}

      {/* Photo deletion progress / Retry & Skip */}
      {deleteProgress && (
        <div className="glass-inset flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]">
          {deleteProgress.failedError ? (
            <>
              <span className="font-medium text-[#ff3b30]">
                {deleteProgress.failedError} (photo {deleteProgress.current} of{' '}
                {deleteProgress.total})
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onRetryDeletePhoto}
                  className="glass-btn-primary h-8 px-3 text-[12px] font-medium"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={onSkipDeletePhoto}
                  className="glass-btn-secondary h-8 px-3 text-[12px] font-medium"
                >
                  Skip
                </button>
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2 text-[#525257]">
              <Loader2
                className="h-3.5 w-3.5 animate-spin text-[#00227A]"
                aria-hidden="true"
              />
              <span>
                Deleting photo {deleteProgress.current} of{' '}
                {deleteProgress.total}...
              </span>
            </div>
          )}
        </div>
      )}

      {/* Add sample input + Add button */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <input
            {...getForgetfulInputAttrs('sample_add')}
            type="text"
            maxLength={MAX_SAMPLE_NAME_LENGTH}
            value={newName}
            disabled={isDeleting || atLimit}
            onChange={(e) => {
              setNewName(e.target.value);
              if (addError) setAddError(null);
            }}
            onKeyDown={handleAddKeyDown}
            placeholder="Sample name"
            aria-label="Sample name"
            className="glass-input h-10 min-w-0 flex-1 max-w-xs px-3.5 text-[16px] sm:text-[13px] placeholder:text-[#86868b] disabled:opacity-50"
          />
          <button
            type="button"
            disabled={isDeleting || atLimit || !newName.trim()}
            onClick={handleAddClick}
            className="glass-btn-secondary inline-flex h-10 items-center gap-1 px-4 text-[13px] font-medium whitespace-nowrap disabled:opacity-45"
          >
            <Plus className="h-3.5 w-3.5 text-[#525257]" aria-hidden="true" />
            <span>Add</span>
          </button>
        </div>

        {addError && (
          <p className="text-[12px] font-medium text-[#ff3b30]">{addError}</p>
        )}
      </div>

      {/* Preset buttons (shown ONLY when list is empty) */}
      {samples.length === 0 && (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {SAMPLE_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              disabled={isDeleting}
              onClick={() => onApplyPreset(preset.names)}
              className="glass-pill px-3.5 py-1.5 text-[12px] font-medium text-[#1d1d1f] whitespace-nowrap"
            >
              {preset.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface SamplesErrorBoundaryProps {
  onError?: () => void;
  children: ReactNode;
}

interface SamplesErrorBoundaryState {
  hasError: boolean;
}

export class SamplesErrorBoundary extends Component<
  SamplesErrorBoundaryProps,
  SamplesErrorBoundaryState
> {
  state: SamplesErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): SamplesErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch() {
    this.props.onError?.();
  }

  render() {
    if (this.state.hasError) {
      return (
        <p className="px-1 text-[12px] font-medium text-[#ff3b30]">
          Samples could not be loaded
        </p>
      );
    }
    return this.props.children;
  }
}
