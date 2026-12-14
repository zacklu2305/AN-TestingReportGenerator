import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Camera,
  Check,
  ChevronRight,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import {
  ENABLE_PER_TIME_ZERO,
  ENABLE_QUV_ABS_DELTA,
  apiDeletePhoto,
  apiSavePhoto,
  getForgetfulFieldId,
  getForgetfulInputAttrs,
} from '../api';
import type {
  BlockMeta,
  LabReading,
  LabRowReading,
  LabTableData,
  PhotoItem,
  PhotoParams,
} from '../types';
import {
  DEFAULT_PHOTO_PARAMS,
  PHOTO_RESIZE_ON_UPLOAD,
  buildEditedJpegBase64,
  buildOriginalJpegBase64,
  estimateBase64ByteSize,
  prepareNewPhotoFile,
} from '../utils/imageProcessing';
import type { PhotoThumbnailQueue } from '../utils/photoQueue';
import {
  SHARED_SEPARATE_MODE_V1,
  blockHasPerSampleContent,
  getSampleSlotName,
  isPerSampleField,
} from '../utils/samples';
import { ConfirmDialog } from './ConfirmDialog';
import {
  LabNumberInput,
  detectTouchDevice,
} from './LabNumberInput';
import { computeLabDeltas, formatLabSigned } from './LabTable';
import { isPerTimeZeroBlock } from './PerTimeZeroLabTable';

/** Single on/off switch for the Phone Quick Entry screen. */
export const QUICK_ENTRY_PHONE_ON = true;

const MAX_PHOTOS_PER_SLOT = 6;

export type SharedSeparateMode = 'shared' | 'separate';

/**
 * Returns true only on touch-based devices with viewport width <= 768 px.
 * Never throws; on any detection failure returns false so the full screen is shown.
 */
export function detectPhoneQuickEntry(): boolean {
  try {
    if (!QUICK_ENTRY_PHONE_ON) return false;
    if (typeof window === 'undefined') return false;
    const width = window.innerWidth;
    if (!Number.isFinite(width) || width <= 0 || width > 768) return false;
    return detectTouchDevice();
  } catch {
    return false;
  }
}

export interface QuickEntryTestEntry {
  blockKey: string;
  block: BlockMeta;
}

interface FailedQuickUpload {
  id: string;
  slot: string;
  localPreviewUrl: string;
  originalBase64: string;
  editedBase64: string;
  params: PhotoParams;
  errorMessage: string;
  retrying?: boolean;
}

interface QuickEntryPhoneViewProps {
  session: string;
  reportNo: string;
  general: Record<string, unknown>;
  loading: boolean;
  error: string | null;
  onError: (message: string | null) => void;
  activeTests: QuickEntryTestEntry[];
  samples: string[];
  samplesActive: boolean;
  samplesEnabled: boolean;
  activeSampleIndex: number;
  activeSampleName: string;
  onSelectSample: (index: number) => void;
  cycleMode: SharedSeparateMode;
  waterMode: SharedSeparateMode;
  onSharedSeparateModeChange: (
    modeKey: 'CYCLE_MODE' | 'WATER_MODE',
    nextMode: SharedSeparateMode
  ) => void;
  getFieldDisplayValue: (fieldKey: string) => string;
  onFieldChange: (fieldKey: string, val: string) => void;
  getTableDisplayData: (blockKey: string, block: BlockMeta) => LabTableData;
  onTableChange: (blockKey: string, next: LabTableData) => void;
  getSlotPhotos: (slot: string) => PhotoItem[];
  photoQueue: PhotoThumbnailQueue;
  onUpdateSlotPhotos: (
    slot: string,
    updater: (prev: PhotoItem[]) => PhotoItem[]
  ) => void;
  saving: boolean;
  isDirty: boolean;
  savedTime: string | null;
  onSave: () => Promise<boolean>;
  onBackClick: () => void;
  onSwitchToFullView: () => void;
}

function extractGeneralInfo(
  general: Record<string, unknown>,
  patterns: RegExp[]
): string {
  const entries = Object.entries(general);
  for (const pat of patterns) {
    for (const [k, v] of entries) {
      if (pat.test(k) && v != null && String(v).trim() !== '') {
        return String(v).trim();
      }
    }
  }
  return '';
}

function isWaterMainBlock(blockKey: string, block: BlockMeta): boolean {
  if (blockKey === 'WATER_ADH') return false;
  return (
    blockKey === 'WATER' ||
    blockKey === 'WATER_RES' ||
    blockKey === 'WATER_RESISTANCE' ||
    block.slot === 'WATER'
  );
}

function emptyReading(): LabReading {
  return { L: '', a: '', b: '' };
}

export function QuickEntryPhoneView({
  session,
  reportNo,
  general,
  loading,
  error,
  onError,
  activeTests,
  samples,
  samplesActive,
  samplesEnabled,
  activeSampleIndex,
  activeSampleName,
  onSelectSample,
  cycleMode,
  waterMode,
  onSharedSeparateModeChange,
  getFieldDisplayValue,
  onFieldChange,
  getTableDisplayData,
  onTableChange,
  getSlotPhotos,
  photoQueue,
  onUpdateSlotPhotos,
  saving,
  isDirty,
  savedTime,
  onSave,
  onBackClick,
  onSwitchToFullView,
}: QuickEntryPhoneViewProps) {
  const [selectedBlockKey, setSelectedBlockKey] = useState<string | null>(null);
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [failedUploads, setFailedUploads] = useState<FailedQuickUpload[]>([]);
  const [photoNote, setPhotoNote] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{
    photoId: string;
    slot: string;
  } | null>(null);
  const [deletingPhoto, setDeletingPhoto] = useState(false);

  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const libraryInputRef = useRef<HTMLInputElement | null>(null);

  const buyer = extractGeneralInfo(general, [/buyer/i, /customer/i]);
  const colorName = extractGeneralInfo(general, [
    /color\s*name/i,
    /colour\s*name/i,
    /color/i,
    /colour/i,
  ]);

  const selectedEntry = selectedBlockKey
    ? activeTests.find((t) => t.blockKey === selectedBlockKey) ?? null
    : null;

  // If the selected test disappears (e.g., report reloaded), return to list cleanly
  useEffect(() => {
    if (selectedBlockKey && !selectedEntry && !loading) {
      setSelectedBlockKey(null);
    }
  }, [selectedBlockKey, selectedEntry, loading]);

  // Clear transient photo note when switching test or sample
  useEffect(() => {
    setPhotoNote(null);
  }, [selectedBlockKey, activeSampleIndex]);

  // Determine effective slot for the currently open test card
  const selectedSlotInfo = (() => {
    if (!selectedEntry) {
      return {
        isCycleMain: false,
        isWaterMain: false,
        isWaterAdh: false,
        showModeSwitch: false,
        modeKey: 'CYCLE_MODE' as 'CYCLE_MODE' | 'WATER_MODE',
        blockMode: 'shared' as SharedSeparateMode,
        isSharedModeBlock: false,
        hideSharedOnSecondarySample: false,
        effectiveSlot: '',
      };
    }
    const { blockKey, block } = selectedEntry;
    const isCycleMain = blockKey === 'CYCLE';
    const isWaterMain = isWaterMainBlock(blockKey, block);
    const isWaterAdh = blockKey === 'WATER_ADH';
    const showModeSwitch =
      SHARED_SEPARATE_MODE_V1 && samplesActive && (isCycleMain || isWaterMain);
    const modeKey: 'CYCLE_MODE' | 'WATER_MODE' = isCycleMain
      ? 'CYCLE_MODE'
      : 'WATER_MODE';
    const blockMode: SharedSeparateMode = isCycleMain ? cycleMode : waterMode;
    const isSharedModeBlock =
      SHARED_SEPARATE_MODE_V1 &&
      samplesActive &&
      ((isCycleMain && cycleMode === 'shared') ||
        ((isWaterMain || isWaterAdh) && waterMode === 'shared'));
    const hideSharedOnSecondarySample =
      isSharedModeBlock && activeSampleIndex > 0;
    const effectiveSlot =
      hideSharedOnSecondarySample || !block.slot
        ? ''
        : samplesEnabled
          ? getSampleSlotName(block.slot, activeSampleIndex, samplesActive)
          : block.slot;
    return {
      isCycleMain,
      isWaterMain,
      isWaterAdh,
      showModeSwitch,
      modeKey,
      blockMode,
      isSharedModeBlock,
      hideSharedOnSecondarySample,
      effectiveSlot,
    };
  })();

  const activeSlotPhotos = selectedSlotInfo.effectiveSlot
    ? getSlotPhotos(selectedSlotInfo.effectiveSlot)
    : [];
  const activeSlotFailed = selectedSlotInfo.effectiveSlot
    ? failedUploads.filter((f) => f.slot === selectedSlotInfo.effectiveSlot)
    : [];

  // Sequentially load thumbnails for the currently visible slot via the shared photoQueue
  useEffect(() => {
    if (!selectedSlotInfo.effectiveSlot) return;
    let cancelled = false;

    for (const photo of activeSlotPhotos) {
      if (photo.uploading || photo.localPreviewUrl) continue;
      const cached = photoQueue.getCached(photo.id);
      if (cached) {
        setThumbUrls((prev) =>
          prev[photo.id] === cached ? prev : { ...prev, [photo.id]: cached }
        );
        continue;
      }
      photoQueue.enqueue(session, photo.id).then((dataUrl) => {
        if (cancelled || !dataUrl) return;
        setThumbUrls((prev) => ({ ...prev, [photo.id]: dataUrl }));
      });
    }

    return () => {
      cancelled = true;
    };
  }, [session, selectedSlotInfo.effectiveSlot, activeSlotPhotos, photoQueue]);

  async function uploadPreparedPhoto(
    slot: string,
    payload: {
      originalBase64: string;
      editedBase64: string;
      editedDataUrl: string;
      params: PhotoParams;
    },
    failedItemId?: string
  ) {
    const tempId =
      failedItemId ??
      `temp-quick-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (failedItemId) {
      setFailedUploads((prev) =>
        prev.map((item) =>
          item.id === failedItemId
            ? { ...item, retrying: true, errorMessage: '' }
            : item
        )
      );
    } else {
      onUpdateSlotPhotos(slot, (prev) => [
        ...prev,
        {
          id: tempId,
          slot,
          order: prev.length + 1,
          params: payload.params,
          uploading: true,
          localPreviewUrl: payload.editedDataUrl,
        },
      ]);
    }

    try {
      const res = await apiSavePhoto(session, {
        reportNo,
        slot,
        original: payload.originalBase64,
        edited: payload.editedBase64,
        params: payload.params,
      });
      const realId = res.photoId;
      if (!realId) {
        throw new Error('Server did not return a photoId.');
      }

      photoQueue.setCached(realId, payload.editedDataUrl);
      setThumbUrls((prev) => ({ ...prev, [realId]: payload.editedDataUrl }));

      if (failedItemId) {
        setFailedUploads((prev) => prev.filter((item) => item.id !== failedItemId));
        onUpdateSlotPhotos(slot, (prev) => [
          ...prev,
          {
            id: realId,
            slot,
            order: prev.length + 1,
            params: payload.params,
            uploading: false,
          },
        ]);
      } else {
        onUpdateSlotPhotos(slot, (prev) =>
          prev.map((p) =>
            p.id === tempId
              ? {
                  id: realId,
                  slot,
                  order: p.order,
                  params: payload.params,
                  uploading: false,
                }
              : p
          )
        );
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Upload failed. Tap Retry.';
      if (failedItemId) {
        setFailedUploads((prev) =>
          prev.map((item) =>
            item.id === failedItemId
              ? { ...item, retrying: false, errorMessage: msg }
              : item
          )
        );
      } else {
        onUpdateSlotPhotos(slot, (prev) => prev.filter((p) => p.id !== tempId));
        setFailedUploads((prev) => [
          ...prev,
          {
            id: tempId,
            slot,
            localPreviewUrl: payload.editedDataUrl,
            originalBase64: payload.originalBase64,
            editedBase64: payload.editedBase64,
            params: payload.params,
            errorMessage: msg,
          },
        ]);
      }
    }
  }

  async function handlePickedFiles(
    e: ChangeEvent<HTMLInputElement>,
    slot: string
  ) {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    const picked = Array.from(fileList);
    e.target.value = '';
    setPhotoNote(null);

    const existingCount =
      getSlotPhotos(slot).length +
      failedUploads.filter((f) => f.slot === slot).length;
    const remaining = Math.max(0, MAX_PHOTOS_PER_SLOT - existingCount);

    if (remaining <= 0) {
      setPhotoNote(`Maximum ${MAX_PHOTOS_PER_SLOT} photos allowed per test.`);
      return;
    }

    const allowed = picked.slice(0, remaining);
    if (picked.length > remaining) {
      setPhotoNote(
        `Only ${remaining} more photo${remaining === 1 ? '' : 's'} can be added (max ${MAX_PHOTOS_PER_SLOT}).`
      );
    }

    const editedMaxSide = PHOTO_RESIZE_ON_UPLOAD
      ? 1600
      : slot === 'SYSTEM'
        ? 2400
        : 1600;

    for (const file of allowed) {
      try {
        const img = await prepareNewPhotoFile(file);
        const untouchedParams: PhotoParams = {
          ...DEFAULT_PHOTO_PARAMS,
          crop: { ...DEFAULT_PHOTO_PARAMS.crop },
          annotations: [],
        };
        const originalBase64 = buildOriginalJpegBase64(img);
        const editedResult = buildEditedJpegBase64(
          img,
          untouchedParams,
          editedMaxSide
        );
        if (PHOTO_RESIZE_ON_UPLOAD) {
          const origBytes = estimateBase64ByteSize(originalBase64);
          if (
            origBytes <= 0 ||
            editedResult.width <= 0 ||
            editedResult.height <= 0 ||
            editedResult.byteSize <= 0
          ) {
            throw new Error('Could not prepare photo for upload.');
          }
        }
        await uploadPreparedPhoto(slot, {
          originalBase64,
          editedBase64: editedResult.base64,
          editedDataUrl: editedResult.dataUrl,
          params: untouchedParams,
        });
      } catch (err) {
        setPhotoNote(
          err instanceof Error
            ? err.message
            : 'Could not read one of the selected photos.'
        );
      }
    }
  }

  async function handleConfirmDeletePhoto() {
    if (!deleteTarget || deletingPhoto) return;
    const { photoId, slot } = deleteTarget;
    setDeletingPhoto(true);
    try {
      await apiDeletePhoto(session, photoId);
      photoQueue.removeCached(photoId);
      setThumbUrls((prev) => {
        if (!(photoId in prev)) return prev;
        const next = { ...prev };
        delete next[photoId];
        return next;
      });
      onUpdateSlotPhotos(slot, (prev) => prev.filter((p) => p.id !== photoId));
      setDeleteTarget(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to delete photo.');
      setDeleteTarget(null);
    } finally {
      setDeletingPhoto(false);
    }
  }

  function renderQuickTable(blockKey: string, block: BlockMeta) {
    if (!block.table) return null;
    const data = getTableDisplayData(blockKey, block);
    const usePerTimeZero = ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(blockKey);
    const useAbsDelta = ENABLE_QUV_ABS_DELTA && blockKey === 'QUV100';
    const formatDelta = useAbsDelta
      ? (val: number) => Math.abs(val).toFixed(2)
      : formatLabSigned;
    const tableKeyPrefix = `quick_tbl_${blockKey}`;

    const rows: LabRowReading[] = data.times.map((_, idx) => {
      const existing = data.rows[idx];
      return {
        L: existing?.L ?? '',
        a: existing?.a ?? '',
        b: existing?.b ?? '',
        ...(usePerTimeZero
          ? {
              base: existing?.base
                ? {
                    L: existing.base.L ?? '',
                    a: existing.base.a ?? '',
                    b: existing.base.b ?? '',
                  }
                : emptyReading(),
            }
          : {}),
      };
    });

    const syncFirstBase = (nextRows: LabRowReading[]): LabReading => {
      const first = nextRows[0]?.base;
      return first ? { L: first.L, a: first.a, b: first.b } : emptyReading();
    };

    const handleBaseChange = (channel: keyof LabReading, val: string) => {
      onTableChange(blockKey, {
        ...data,
        base: { ...data.base, [channel]: val },
        rows,
      });
    };

    const handleGroupBaseChange = (
      index: number,
      channel: keyof LabReading,
      val: string
    ) => {
      const nextRows = rows.map((row, i) =>
        i === index
          ? {
              ...row,
              base: { ...(row.base ?? emptyReading()), [channel]: val },
            }
          : row
      );
      onTableChange(blockKey, {
        ...data,
        base: syncFirstBase(nextRows),
        rows: nextRows,
      });
    };

    const handleRowChange = (
      index: number,
      channel: keyof LabReading,
      val: string
    ) => {
      const nextRows = rows.map((row, i) =>
        i === index ? { ...row, [channel]: val } : row
      );
      onTableChange(blockKey, {
        ...data,
        ...(usePerTimeZero ? { base: syncFirstBase(nextRows) } : {}),
        rows: nextRows,
      });
    };

    const inputClass =
      'glass-input h-12 w-full min-w-0 px-2.5 text-center text-[16px] font-mono-num placeholder:font-sans placeholder:text-[#86868b]';

    if (usePerTimeZero) {
      return (
        <div className="space-y-3">
          {data.times.length === 0 ? (
            <div className="glass-inset px-4 py-4 text-[13px] text-[#86868b]">
              No hours configured. Use Full view to add hours.
            </div>
          ) : (
            data.times.map((hr, idx) => {
              const row = rows[idx];
              const rowBase = row.base ?? emptyReading();
              const deltas = computeLabDeltas(rowBase, row);
              const hrKey = String(hr).replace('.', 'p');

              return (
                <div key={hr} className="glass-table-wrap p-3.5 space-y-3">
                  {/* 0 hr baseline for this time */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-[#1d1d1f] font-mono-num">
                        0 hr{' '}
                        <span className="font-sans text-[12px] font-normal text-[#86868b]">
                          (for {hr} hr)
                        </span>
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                          L*
                        </span>
                        <LabNumberInput
                          {...getForgetfulInputAttrs(
                            `${tableKeyPrefix}_hr_${hrKey}_base_l`
                          )}
                          value={rowBase.L}
                          onValueChange={(val) =>
                            handleGroupBaseChange(idx, 'L', val)
                          }
                          placeholder="L*"
                          aria-label={`0 hour for ${hr} hour L star`}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                          a*
                        </span>
                        <LabNumberInput
                          {...getForgetfulInputAttrs(
                            `${tableKeyPrefix}_hr_${hrKey}_base_a`
                          )}
                          value={rowBase.a}
                          onValueChange={(val) =>
                            handleGroupBaseChange(idx, 'a', val)
                          }
                          placeholder="a*"
                          aria-label={`0 hour for ${hr} hour a star`}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                          b*
                        </span>
                        <LabNumberInput
                          {...getForgetfulInputAttrs(
                            `${tableKeyPrefix}_hr_${hrKey}_base_b`
                          )}
                          value={rowBase.b}
                          onValueChange={(val) =>
                            handleGroupBaseChange(idx, 'b', val)
                          }
                          placeholder="b*"
                          aria-label={`0 hour for ${hr} hour b star`}
                          className={inputClass}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Reading row for this time */}
                  <div className="border-t border-black/[0.06] pt-3 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[14px] font-semibold text-[#1d1d1f] font-mono-num">
                        {hr} hr
                      </span>
                      <span className="rounded-full bg-[#00227A]/[0.08] px-2.5 py-0.5 text-[13px] font-semibold text-[#00227A] font-mono-num">
                        DE* {deltas ? deltas.de.toFixed(2) : '—'}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                          L*
                        </span>
                        <LabNumberInput
                          {...getForgetfulInputAttrs(
                            `${tableKeyPrefix}_hr_${hrKey}_l`
                          )}
                          value={row.L}
                          onValueChange={(val) =>
                            handleRowChange(idx, 'L', val)
                          }
                          placeholder="L*"
                          aria-label={`${hr} hour L star`}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                          a*
                        </span>
                        <LabNumberInput
                          {...getForgetfulInputAttrs(
                            `${tableKeyPrefix}_hr_${hrKey}_a`
                          )}
                          value={row.a}
                          onValueChange={(val) =>
                            handleRowChange(idx, 'a', val)
                          }
                          placeholder="a*"
                          aria-label={`${hr} hour a star`}
                          className={inputClass}
                        />
                      </div>
                      <div>
                        <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                          b*
                        </span>
                        <LabNumberInput
                          {...getForgetfulInputAttrs(
                            `${tableKeyPrefix}_hr_${hrKey}_b`
                          )}
                          value={row.b}
                          onValueChange={(val) =>
                            handleRowChange(idx, 'b', val)
                          }
                          placeholder="b*"
                          aria-label={`${hr} hour b star`}
                          className={inputClass}
                        />
                      </div>
                    </div>

                    {block.table?.quv === true && (
                      <div className="mt-2 grid grid-cols-3 gap-2 rounded-[10px] bg-[#00227A]/[0.06] px-2.5 py-1.5 text-center text-[12px] text-[#525257] font-mono-num">
                        <div>
                          <span className="text-[#86868b]">dL </span>
                          <span className="font-medium text-[#1d1d1f]">
                            {deltas ? formatDelta(deltas.dL) : '—'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[#86868b]">da </span>
                          <span className="font-medium text-[#1d1d1f]">
                            {deltas ? formatDelta(deltas.da) : '—'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[#86868b]">db </span>
                          <span className="font-medium text-[#1d1d1f]">
                            {deltas ? formatDelta(deltas.db) : '—'}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      );
    }

    // Standard LabTable (single 0 hr baseline + reading rows)
    return (
      <div className="space-y-3">
        {/* 0 hr baseline */}
        <div className="glass-table-wrap p-3.5 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[14px] font-semibold text-[#1d1d1f] font-mono-num">
              0 hr baseline
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                L*
              </span>
              <LabNumberInput
                {...getForgetfulInputAttrs(`${tableKeyPrefix}_base_l`)}
                value={data.base.L}
                onValueChange={(val) => handleBaseChange('L', val)}
                placeholder="L*"
                aria-label="0 hour L star"
                className={inputClass}
              />
            </div>
            <div>
              <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                a*
              </span>
              <LabNumberInput
                {...getForgetfulInputAttrs(`${tableKeyPrefix}_base_a`)}
                value={data.base.a}
                onValueChange={(val) => handleBaseChange('a', val)}
                placeholder="a*"
                aria-label="0 hour a star"
                className={inputClass}
              />
            </div>
            <div>
              <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                b*
              </span>
              <LabNumberInput
                {...getForgetfulInputAttrs(`${tableKeyPrefix}_base_b`)}
                value={data.base.b}
                onValueChange={(val) => handleBaseChange('b', val)}
                placeholder="b*"
                aria-label="0 hour b star"
                className={inputClass}
              />
            </div>
          </div>
        </div>

        {/* Time rows */}
        {data.times.length === 0 ? (
          <div className="glass-inset px-4 py-4 text-[13px] text-[#86868b]">
            No hours configured. Use Full view to add hours.
          </div>
        ) : (
          data.times.map((hr, idx) => {
            const row = rows[idx];
            const deltas = computeLabDeltas(data.base, row);
            const hrKey = String(hr).replace('.', 'p');

            return (
              <div key={hr} className="glass-table-wrap p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[14px] font-semibold text-[#1d1d1f] font-mono-num">
                    {hr} hr
                  </span>
                  <span className="rounded-full bg-[#00227A]/[0.08] px-2.5 py-0.5 text-[13px] font-semibold text-[#00227A] font-mono-num">
                    DE* {deltas ? deltas.de.toFixed(2) : '—'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                      L*
                    </span>
                    <LabNumberInput
                      {...getForgetfulInputAttrs(
                        `${tableKeyPrefix}_hr_${hrKey}_l`
                      )}
                      value={row.L}
                      onValueChange={(val) => handleRowChange(idx, 'L', val)}
                      placeholder="L*"
                      aria-label={`${hr} hour L star`}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                      a*
                    </span>
                    <LabNumberInput
                      {...getForgetfulInputAttrs(
                        `${tableKeyPrefix}_hr_${hrKey}_a`
                      )}
                      value={row.a}
                      onValueChange={(val) => handleRowChange(idx, 'a', val)}
                      placeholder="a*"
                      aria-label={`${hr} hour a star`}
                      className={inputClass}
                    />
                  </div>
                  <div>
                    <span className="mb-1 block text-center text-[11px] font-medium text-[#86868b]">
                      b*
                    </span>
                    <LabNumberInput
                      {...getForgetfulInputAttrs(
                        `${tableKeyPrefix}_hr_${hrKey}_b`
                      )}
                      value={row.b}
                      onValueChange={(val) => handleRowChange(idx, 'b', val)}
                      placeholder="b*"
                      aria-label={`${hr} hour b star`}
                      className={inputClass}
                    />
                  </div>
                </div>

                {block.table?.quv === true && (
                  <div className="grid grid-cols-3 gap-2 rounded-[10px] bg-[#00227A]/[0.06] px-2.5 py-1.5 text-center text-[12px] text-[#525257] font-mono-num">
                    <div>
                      <span className="text-[#86868b]">dL </span>
                      <span className="font-medium text-[#1d1d1f]">
                        {deltas ? formatDelta(deltas.dL) : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[#86868b]">da </span>
                      <span className="font-medium text-[#1d1d1f]">
                        {deltas ? formatDelta(deltas.da) : '—'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[#86868b]">db </span>
                      <span className="font-medium text-[#1d1d1f]">
                        {deltas ? formatDelta(deltas.db) : '—'}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    );
  }

  function renderQuickPhotos(slot: string, isSharedModeBlock: boolean) {
    const slotPhotos = activeSlotPhotos;
    const slotFailed = activeSlotFailed;
    const totalCount = slotPhotos.length + slotFailed.length;
    const atLimit = totalCount >= MAX_PHOTOS_PER_SLOT;

    return (
      <div className="space-y-3 border-t border-black/[0.06] pt-4">
        <div className="flex items-center justify-between">
          <span className="text-[14px] font-semibold text-[#1d1d1f]">
            Photos
          </span>
          <span className="text-[12px] font-medium text-[#86868b] font-mono-num">
            {totalCount} / {MAX_PHOTOS_PER_SLOT}
          </span>
        </div>

        {samplesActive && slot !== 'SYSTEM' && (
          <p className="text-[12px] text-[#86868b]">
            {isSharedModeBlock
              ? 'Shared photos for all samples.'
              : `Photos of ${activeSampleName}.`}
          </p>
        )}

        {/* Hidden camera and library inputs */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => void handlePickedFiles(e, slot)}
        />
        <input
          ref={libraryInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => void handlePickedFiles(e, slot)}
        />

        {/* Two big photo buttons */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <button
            type="button"
            disabled={atLimit}
            onClick={() => cameraInputRef.current?.click()}
            className="glass-btn-primary inline-flex min-h-[48px] w-full items-center justify-center gap-2 px-4 text-[15px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Camera className="h-5 w-5" aria-hidden="true" />
            <span>Take photo</span>
          </button>
          <button
            type="button"
            disabled={atLimit}
            onClick={() => libraryInputRef.current?.click()}
            className="glass-btn-secondary inline-flex min-h-[48px] w-full items-center justify-center gap-2 px-4 text-[15px] font-semibold disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ImageIcon className="h-5 w-5 text-[#525257]" aria-hidden="true" />
            <span>Choose from library</span>
          </button>
        </div>

        {atLimit && (
          <p className="text-[12px] text-[#86868b]">
            Maximum {MAX_PHOTOS_PER_SLOT} photos reached for this slot.
          </p>
        )}

        {photoNote && (
          <p className="text-[12px] font-medium text-[#ff3b30]">{photoNote}</p>
        )}

        {/* Thumbnails (saved + uploading + failed with Retry) */}
        {(slotPhotos.length > 0 || slotFailed.length > 0) && (
          <div className="grid grid-cols-3 gap-2.5 pt-1">
            {slotPhotos.map((photo) => {
              const src = photo.localPreviewUrl || thumbUrls[photo.id];
              return (
                <div
                  key={photo.id}
                  className="relative aspect-square overflow-hidden rounded-[14px] border border-black/[0.08] bg-white/70"
                >
                  {src ? (
                    <img
                      src={src}
                      alt="Test photo"
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[#86868b]">
                      <Loader2
                        className="h-5 w-5 animate-spin"
                        aria-hidden="true"
                      />
                    </div>
                  )}

                  {photo.uploading ? (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/35">
                      <Loader2
                        className="h-6 w-6 animate-spin text-white"
                        aria-hidden="true"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        setDeleteTarget({ photoId: photo.id, slot })
                      }
                      aria-label="Delete photo"
                      className="absolute right-1.5 top-1.5 flex h-8 w-8 items-center justify-center rounded-full bg-black/65 text-white shadow-sm active:scale-95"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}

            {slotFailed.map((failed) => (
              <div
                key={failed.id}
                className="relative flex flex-col overflow-hidden rounded-[14px] border border-[#ff3b30]/60 bg-white/85"
              >
                <div className="relative aspect-square w-full overflow-hidden">
                  <img
                    src={failed.localPreviewUrl}
                    alt="Failed upload"
                    className="h-full w-full object-cover opacity-70"
                  />
                  <button
                    type="button"
                    disabled={failed.retrying}
                    onClick={() =>
                      setFailedUploads((prev) =>
                        prev.filter((item) => item.id !== failed.id)
                      )
                    }
                    aria-label="Remove failed photo"
                    className="absolute right-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-black/65 text-white"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <div className="absolute inset-x-1 bottom-1">
                    <button
                      type="button"
                      disabled={failed.retrying}
                      onClick={() =>
                        void uploadPreparedPhoto(
                          failed.slot,
                          {
                            originalBase64: failed.originalBase64,
                            editedBase64: failed.editedBase64,
                            editedDataUrl: failed.localPreviewUrl,
                            params: failed.params,
                          },
                          failed.id
                        )
                      }
                      className="inline-flex h-8 w-full items-center justify-center gap-1 rounded-full bg-[#ff3b30] px-2 text-[12px] font-semibold text-white shadow-sm disabled:opacity-60"
                    >
                      {failed.retrying ? (
                        <Loader2
                          className="h-3.5 w-3.5 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <RotateCcw
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                      )}
                      <span>{failed.retrying ? 'Retrying...' : 'Retry'}</span>
                    </button>
                  </div>
                </div>
                {failed.errorMessage && (
                  <p className="truncate px-1.5 py-1 text-[10px] font-medium text-[#ff3b30]">
                    {failed.errorMessage}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  function renderSelectedTestDetail(entry: QuickEntryTestEntry) {
    const { blockKey, block } = entry;
    const fields = Array.isArray(block.fields) ? block.fields : [];
    const {
      isCycleMain,
      isWaterMain,
      isWaterAdh,
      showModeSwitch,
      modeKey,
      blockMode,
      isSharedModeBlock,
      hideSharedOnSecondarySample,
      effectiveSlot,
    } = selectedSlotInfo;

    const visibleFields = hideSharedOnSecondarySample
      ? fields.filter(([fieldKey]) => {
          if (isCycleMain && fieldKey === 'CYCLE_RESULT') return false;
          if (isWaterMain && fieldKey === 'WATER_RESULT') return false;
          if (isWaterAdh && fieldKey === 'WATER_ADH_RESULT') return false;
          return true;
        })
      : fields;

    const showSamplePill =
      samplesActive &&
      !isSharedModeBlock &&
      blockHasPerSampleContent(blockKey, block);
    const firstSampleName = samples[0] ?? 'sample 1';

    return (
      <div className="glass-panel p-4 space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[17px] font-semibold text-[#1d1d1f]">
            {block.label}
          </h2>
          {showSamplePill && (
            <span className="inline-flex items-center rounded-full bg-[#00227A] px-2.5 py-0.5 text-[11px] font-medium text-white whitespace-nowrap">
              {activeSampleName}
            </span>
          )}
        </div>

        {/* Shared | Separate switch on Hot & Cold and Water when 2+ samples */}
        {showModeSwitch && (
          <div
            role="radiogroup"
            aria-label={`${block.label} sample mode`}
            className="flex flex-wrap items-center gap-2"
          >
            {(
              [
                ['shared', 'Shared'],
                ['separate', 'Separate'],
              ] as const
            ).map(([opt, optLabel]) => {
              const selected = blockMode === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => onSharedSeparateModeChange(modeKey, opt)}
                  className={`${
                    selected ? 'glass-pill-active' : 'glass-pill'
                  } min-h-[38px] px-4 py-1.5 text-[13px] font-medium whitespace-nowrap`}
                >
                  {optLabel}
                </button>
              );
            })}
          </div>
        )}

        {hideSharedOnSecondarySample && (
          <p className="glass-inset px-3.5 py-3 text-[13px] text-[#6e6e73]">
            {isWaterAdh
              ? `Shared across samples — adhesion result and photos are under ${firstSampleName}.`
              : `Shared across samples — result and photos are under ${firstSampleName}.`}
          </p>
        )}

        {/* Single-value fields */}
        {visibleFields.length > 0 && (
          <div className="space-y-3">
            {visibleFields.map(([fieldKey, label]) => {
              const sampleSuffix =
                samplesActive && isPerSampleField(fieldKey)
                  ? `_s${activeSampleIndex + 1}`
                  : '';
              const rawKey = `quick_${blockKey}_${fieldKey}${sampleSuffix}`;
              const fallbackId = `quick-field-${blockKey}-${fieldKey}${sampleSuffix}`;
              return (
                <div key={fieldKey} className="flex flex-col gap-1.5">
                  <label
                    htmlFor={getForgetfulFieldId(rawKey, fallbackId)}
                    className="px-1 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#6e6e73]"
                  >
                    {label}
                  </label>
                  <input
                    {...getForgetfulInputAttrs(rawKey, fallbackId)}
                    type="text"
                    value={getFieldDisplayValue(fieldKey)}
                    onChange={(e) => onFieldChange(fieldKey, e.target.value)}
                    placeholder={`Enter ${label.toLowerCase()}`}
                    className="glass-input h-12 w-full px-3.5 text-[16px] placeholder:text-[#86868b]"
                  />
                </div>
              );
            })}
          </div>
        )}

        {/* Table readings (L*, a*, b* + live DE*) */}
        {block.table && renderQuickTable(blockKey, block)}

        {/* Photos */}
        {effectiveSlot && renderQuickPhotos(effectiveSlot, isSharedModeBlock)}
      </div>
    );
  }

  return (
    <div className="min-h-dvh flex flex-col pb-28">
      {/* Top sticky glass bar */}
      <header className="glass-nav mx-3 mt-3 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              if (selectedBlockKey) {
                setSelectedBlockKey(null);
              } else {
                onBackClick();
              }
            }}
            className="glass-pill inline-flex min-h-[40px] items-center gap-1.5 px-3.5 py-1.5 text-[14px] font-medium shrink-0"
          >
            <ArrowLeft className="h-4 w-4 text-[#525257]" aria-hidden="true" />
            <span>{selectedBlockKey ? 'Tests' : 'Back'}</span>
          </button>

          <button
            type="button"
            onClick={onSwitchToFullView}
            className="glass-pill inline-flex min-h-[40px] items-center px-3.5 py-1.5 text-[13px] font-semibold text-[#00227A] shrink-0"
          >
            Full view
          </button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-xl flex-1 px-3 pt-3 space-y-3">
        {/* Report header: VNCA No., Buyer, Color */}
        <section className="glass-panel p-4 space-y-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <h1 className="text-[18px] font-bold tracking-[-0.01em] text-[#1d1d1f] font-mono-num">
              {reportNo}
            </h1>
            <span className="text-[11px] font-semibold uppercase tracking-[0.05em] text-[#00227A]">
              Quick entry
            </span>
          </div>
          {(buyer || colorName) && (
            <div className="space-y-0.5 text-[13px] text-[#525257]">
              {buyer && (
                <div className="truncate">
                  <span className="text-[#86868b]">Buyer: </span>
                  <span className="font-medium text-[#1d1d1f]">{buyer}</span>
                </div>
              )}
              {colorName && (
                <div className="truncate">
                  <span className="text-[#86868b]">Color: </span>
                  <span className="font-medium text-[#1d1d1f]">
                    {colorName}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Sample chips (exact same samples as Full view, only when 2+ samples) */}
          {samplesActive && (
            <div className="border-t border-black/[0.06] pt-2.5">
              <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
                <span className="shrink-0 text-[12px] font-medium text-[#525257]">
                  Editing:
                </span>
                <div
                  role="tablist"
                  aria-label="Editing sample"
                  className="flex items-center gap-1.5"
                >
                  {samples.map((name, idx) => {
                    const active = activeSampleIndex === idx;
                    return (
                      <button
                        key={`${idx}-${name}`}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => onSelectSample(idx)}
                        className={`${
                          active ? 'glass-pill-active' : 'glass-pill'
                        } min-h-[36px] shrink-0 px-3.5 py-1 text-[13px] font-medium whitespace-nowrap`}
                      >
                        {name}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Loading state */}
        {loading ? (
          <div className="glass-panel flex items-center justify-center gap-2.5 p-8 text-[14px] text-[#525257]">
            <Loader2
              className="h-5 w-5 animate-spin text-[#00227A]"
              aria-hidden="true"
            />
            <span>Loading report...</span>
          </div>
        ) : selectedEntry ? (
          renderSelectedTestDetail(selectedEntry)
        ) : (
          /* Card list of ticked tests */
          <section className="space-y-2.5">
            {activeTests.length === 0 ? (
              <div className="glass-panel p-5 text-center text-[14px] text-[#6e6e73]">
                No tests are selected yet.
              </div>
            ) : (
              activeTests.map(({ blockKey, block }) => {
                const isCycleMain = blockKey === 'CYCLE';
                const isWaterMain = isWaterMainBlock(blockKey, block);
                const isWaterAdh = blockKey === 'WATER_ADH';
                const isShared =
                  SHARED_SEPARATE_MODE_V1 &&
                  samplesActive &&
                  ((isCycleMain && cycleMode === 'shared') ||
                    ((isWaterMain || isWaterAdh) && waterMode === 'shared'));
                const slotName =
                  block.slot && !(isShared && activeSampleIndex > 0)
                    ? samplesEnabled
                      ? getSampleSlotName(
                          block.slot,
                          activeSampleIndex,
                          samplesActive
                        )
                      : block.slot
                    : '';
                const photoCount = slotName
                  ? getSlotPhotos(slotName).length
                  : 0;

                return (
                  <button
                    key={blockKey}
                    type="button"
                    onClick={() => setSelectedBlockKey(blockKey)}
                    className="glass-panel flex min-h-[68px] w-full items-center justify-between gap-3 px-4 py-3.5 text-left active:scale-[0.99] transition-transform"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[16px] font-semibold text-[#1d1d1f]">
                        {block.label}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#6e6e73]">
                        {isShared && activeSampleIndex > 0 ? (
                          <span>Shared under {samples[0] ?? 'sample 1'}</span>
                        ) : (
                          <>
                            {block.table && <span>L*, a*, b* table</span>}
                            {block.slot && (
                              <span>
                                {photoCount}{' '}
                                {photoCount === 1 ? 'photo' : 'photos'}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                    <ChevronRight
                      className="h-5 w-5 shrink-0 text-[#86868b]"
                      aria-hidden="true"
                    />
                  </button>
                );
              })
            )}

            <p className="px-2 pt-1 text-center text-[12px] text-[#6e6e73]">
              To add or remove tests, use Full view
            </p>
          </section>
        )}
      </main>

      {/* Fixed bottom Save bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-black/[0.08] bg-white/85 px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-lg">
        <div className="mx-auto max-w-xl space-y-2">
          {error && (
            <div
              role="alert"
              className="flex items-start justify-between gap-2 rounded-[12px] border border-[#ff3b30]/25 bg-[#ff3b30]/[0.08] px-3 py-2 text-[12px] font-medium text-[#b91c1c]"
            >
              <div className="flex items-start gap-1.5">
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => onError(null)}
                aria-label="Dismiss error"
                className="shrink-0 text-[#b91c1c]"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {!error && savedTime && !isDirty && (
            <div
              role="status"
              className="flex items-center justify-center gap-1.5 text-[12px] font-medium text-[#248a3d]"
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Saved at {savedTime}</span>
            </div>
          )}

          <button
            type="button"
            onClick={() => void onSave()}
            disabled={loading || saving}
            className="glass-btn-primary inline-flex h-12 w-full items-center justify-center gap-2 text-[15px] font-semibold disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {saving
                ? 'Saving...'
                : isDirty
                  ? 'Save changes'
                  : 'Save'}
            </span>
          </button>
        </div>
      </div>

      {/* Confirm photo delete dialog */}
      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete photo"
        message="Remove this photo from the report?"
        confirmLabel={deletingPhoto ? 'Deleting...' : 'Delete'}
        confirmVariant="danger"
        onConfirm={() => void handleConfirmDeletePhoto()}
        onCancel={() => {
          if (!deletingPhoto) setDeleteTarget(null);
        }}
      />
    </div>
  );
}
