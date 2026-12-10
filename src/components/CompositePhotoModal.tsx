import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ImagePlus,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  COMPOSITE_CIRCLE_DEFAULT_PCT,
  COMPOSITE_CIRCLE_MAX_PCT,
  COMPOSITE_CIRCLE_MIN_PCT,
  COMPOSITE_COLORS,
  downsizePhotoToMax1600,
  exportCompositeCanvasToJpeg,
  isImageFile,
  renderCompositeCanvas,
  revokeCompositePhoto,
  type CompositeCircle,
  type CompositeSourcePhoto,
  type ZoomShape,
} from '../utils/compositePhoto';
import { loadImageFromDataUrl } from '../utils/imageProcessing';

export const COMPOSITE_PHOTO_V1 = true;
export const ZOOM_SHAPE: ZoomShape = 'rounded';

const SLOT_LABELS = [
  'Before',
  'After',
  'Zoom 1',
  'Zoom 2',
  'Zoom 3',
] as const;

interface CompositePhotoModalProps {
  open: boolean;
  remainingSlots: number;
  onCancel: () => void;
  onInsert: (compositeImage: HTMLImageElement) => Promise<void>;
}

interface DragState {
  type: 'move' | 'resize';
  circleNum: 1 | 2 | 3;
  pointerId: number;
  startX: number;
  startY: number;
  origCx: number;
  origCy: number;
  origDiameterPct: number;
}

interface StageLineCoords {
  num: 1 | 2 | 3;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function getBadgeTextColor(hex: string): string {
  const found = COMPOSITE_COLORS.find(
    (c) => c.hex.toLowerCase() === hex.toLowerCase()
  );
  return found ? found.badgeText : '#FFFFFF';
}

function formatStepMessage(step: string, err: unknown): string {
  const reason =
    err instanceof Error && err.message
      ? err.message
      : typeof err === 'string' && err
        ? err
        : 'Unknown error';
  return `${step}: ${reason}`;
}

export function CompositePhotoModal({
  open,
  remainingSlots,
  onCancel,
  onInsert,
}: CompositePhotoModalProps) {
  // 5 photo slots in exact order: [Before, After, Zoom 1, Zoom 2, Zoom 3]
  const [photos, setPhotos] = useState<(CompositeSourcePhoto | null)[]>([
    null,
    null,
    null,
    null,
    null,
  ]);
  const [beforeCaption, setBeforeCaption] = useState('Before test');
  const [afterCaption, setAfterCaption] = useState('After test');
  const [colorHex, setColorHex] = useState<string>(COMPOSITE_COLORS[0].hex);
  const [circles, setCircles] = useState<CompositeCircle[]>([]);
  const [selectedCircleNum, setSelectedCircleNum] = useState<1 | 2 | 3 | null>(
    null
  );

  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [inserting, setInserting] = useState(false);

  const multiInputRef = useRef<HTMLInputElement | null>(null);
  const singleInputRef = useRef<HTMLInputElement | null>(null);
  const singleTargetIndexRef = useRef<number>(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const afterBoxRef = useRef<HTMLDivElement | null>(null);
  const bubbleRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const dragRef = useRef<DragState | null>(null);
  const suppressNextAfterClickRef = useRef(false);
  const mountedRef = useRef(true);
  const photosRef = useRef<(CompositeSourcePhoto | null)[]>(photos);
  photosRef.current = photos;

  const [stageLines, setStageLines] = useState<StageLineCoords[]>([]);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({
    w: 0,
    h: 0,
  });

  // Free all object URLs and canvas memory on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const p of photosRef.current) {
        revokeCompositePhoto(p);
      }
      if (previewCanvasRef.current) {
        previewCanvasRef.current.width = 0;
        previewCanvasRef.current.height = 0;
      }
    };
  }, []);

  // Lock background scroll & handle Escape while modal is open
  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !inserting) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, inserting, onCancel]);

  const beforePhoto = photos[0];
  const afterPhoto = photos[1];
  const zoomPhotos = useMemo<
    [
      CompositeSourcePhoto | null,
      CompositeSourcePhoto | null,
      CompositeSourcePhoto | null,
    ]
  >(() => [photos[2], photos[3], photos[4]], [photos]);

  // Circles ordered top-to-bottom by their vertical position on the After photo
  const orderedCircles = useMemo(() => {
    return [...circles].sort((a, b) => {
      if (a.cy !== b.cy) return a.cy - b.cy;
      return a.num - b.num;
    });
  }, [circles]);

  // Zoom photos that do not yet have a matching circle on the After photo
  const uncircledZoomNums = useMemo(() => {
    const circleSet = new Set(circles.map((c) => c.num));
    const missing: (1 | 2 | 3)[] = [];
    for (const num of [1, 2, 3] as const) {
      if (zoomPhotos[num - 1] && !circleSet.has(num)) {
        missing.push(num);
      }
    }
    return missing;
  }, [circles, zoomPhotos]);

  const hasEmptyBubbles = useMemo(() => {
    return circles.some((c) => !zoomPhotos[c.num - 1]);
  }, [circles, zoomPhotos]);

  // Recompute live SVG connecting lines between After-photo circles and right-side bubbles
  const recomputeStageLines = useCallback(() => {
    const stageEl = stageRef.current;
    const afterEl = afterBoxRef.current;
    if (!stageEl || !afterEl || !afterPhoto) {
      setStageLines([]);
      return;
    }

    const stageRect = stageEl.getBoundingClientRect();
    const afterRect = afterEl.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0 || afterRect.width <= 0) {
      setStageLines([]);
      return;
    }

    setStageSize({ w: stageRect.width, h: stageRect.height });

    const lines: StageLineCoords[] = [];
    for (const circle of orderedCircles) {
      const bubbleEl = bubbleRefs.current[circle.num];
      if (!bubbleEl) continue;
      const bubbleRect = bubbleEl.getBoundingClientRect();
      if (bubbleRect.width <= 0 || bubbleRect.height <= 0) continue;

      const cx = afterRect.left - stageRect.left + circle.cx * afterRect.width;
      const cy = afterRect.top - stageRect.top + circle.cy * afterRect.height;
      const r = (circle.diameterPct * afterRect.width) / 2;

      const targetX = bubbleRect.left - stageRect.left;
      const targetY = bubbleRect.top - stageRect.top + bubbleRect.height / 2;

      const dx = targetX - cx;
      const dy = targetY - cy;
      const dist = Math.hypot(dx, dy);

      if (dist > r + 1) {
        lines.push({
          num: circle.num,
          x1: cx + (dx / dist) * r,
          y1: cy + (dy / dist) * r,
          x2: targetX,
          y2: targetY,
        });
      }
    }
    setStageLines(lines);
  }, [afterPhoto, orderedCircles]);

  useEffect(() => {
    const rafId = window.requestAnimationFrame(recomputeStageLines);
    const stageEl = stageRef.current;
    let observer: ResizeObserver | null = null;
    if (stageEl && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        recomputeStageLines();
      });
      observer.observe(stageEl);
    }
    window.addEventListener('resize', recomputeStageLines);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', recomputeStageLines);
    };
  }, [recomputeStageLines, photos, orderedCircles]);

  // Render exact live preview canvas whenever inputs change
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas) return;
    if (!beforePhoto || !afterPhoto) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    try {
      renderCompositeCanvas(canvas, {
        beforePhoto,
        afterPhoto,
        zoomPhotos,
        beforeCaption,
        afterCaption,
        circles,
        colorHex,
        zoomShape: ZOOM_SHAPE,
      });
    } catch {
      // Preview failure will also be handled cleanly if Insert is clicked
    }
  }, [
    beforePhoto,
    afterPhoto,
    zoomPhotos,
    beforeCaption,
    afterCaption,
    circles,
    colorHex,
  ]);

  function reportStepError(step: string, err: unknown) {
    const msg = formatStepMessage(step, err);
    console.log(`[CompositePhoto] ${msg}`);
    setErrorMsg(msg);
  }

  async function handleMultiFileChange(e: ChangeEvent<HTMLInputElement>) {
    let picked: File[];
    try {
      const fileList = e.target.files;
      picked = fileList ? Array.from(fileList) : [];
      e.target.value = '';
    } catch (err) {
      reportStepError('Step 1 picking files', err);
      return;
    }
    if (picked.length === 0) return;

    const validImages = picked.filter(isImageFile);
    const ignoredCount = picked.length - validImages.length;

    const messages: string[] = [];
    if (ignoredCount > 0) {
      messages.push('Photo files only');
    }
    let filesToUse = validImages;
    if (validImages.length > 5) {
      filesToUse = validImages.slice(0, 5);
      messages.push('Only the first 5 photos were used (maximum 5).');
    }

    setErrorMsg(null);
    setNotice(messages.length > 0 ? messages.join(' · ') : null);

    if (filesToUse.length === 0) {
      reportStepError('Step 1 picking files', 'Photo files only.');
      return;
    }

    setLoadingFiles(true);
    try {
      const processed: CompositeSourcePhoto[] = [];
      const failedNames: string[] = [];
      let lastStep2Err: unknown = null;

      for (const file of filesToUse) {
        try {
          const resized = await downsizePhotoToMax1600(file);
          if (!mountedRef.current) {
            revokeCompositePhoto(resized);
            return;
          }
          processed.push(resized);
          console.log(
            `[CompositePhoto] Step 2 reading photo: loaded "${file.name}" (${resized.width}x${resized.height})`
          );
        } catch (err) {
          lastStep2Err = err;
          failedNames.push(file.name || 'photo');
          console.log(
            `[CompositePhoto] ${formatStepMessage(
              'Step 2 reading photo',
              `Skipped "${file.name || 'photo'}": ${
                err instanceof Error ? err.message : 'failed to decode'
              }`
            )}`
          );
        }
      }

      if (failedNames.length > 0) {
        if (processed.length === 0) {
          reportStepError(
            'Step 2 reading photo',
            lastStep2Err instanceof Error
              ? lastStep2Err.message
              : `Could not read ${failedNames.join(', ')}`
          );
        } else {
          reportStepError(
            'Step 2 reading photo',
            `Skipped unreadable file${failedNames.length > 1 ? 's' : ''}: ${failedNames.join(', ')}`
          );
        }
      }

      if (processed.length > 0) {
        setPhotos((prev) => {
          const next = [...prev];
          // Fill empty boxes in order if enough empty slots exist; otherwise fill from box 0..4
          const emptyIndices: number[] = [];
          for (let i = 0; i < 5; i++) {
            if (!next[i]) emptyIndices.push(i);
          }
          const targetIndices =
            emptyIndices.length >= processed.length
              ? emptyIndices.slice(0, processed.length)
              : processed.map((_, i) => i);

          targetIndices.forEach((slotIdx, i) => {
            revokeCompositePhoto(next[slotIdx]);
            next[slotIdx] = processed[i];
          });
          return next;
        });
      }
    } finally {
      if (mountedRef.current) {
        setLoadingFiles(false);
      }
    }
  }

  function openSinglePickerForBox(boxIndex: number) {
    if (loadingFiles || inserting) return;
    singleTargetIndexRef.current = boxIndex;
    const input = singleInputRef.current;
    if (!input) {
      reportStepError('Step 1 picking files', 'File picker is not ready.');
      return;
    }
    try {
      input.value = '';
      input.click();
    } catch (err) {
      reportStepError('Step 1 picking files', err);
    }
  }

  async function handleSingleFileChange(e: ChangeEvent<HTMLInputElement>) {
    let file: File | null = null;
    try {
      const fileList = e.target.files;
      file = fileList && fileList.length > 0 ? fileList[0] : null;
      e.target.value = '';
    } catch (err) {
      reportStepError('Step 1 picking files', err);
      return;
    }
    if (!file) return;

    if (!isImageFile(file)) {
      setNotice('Photo files only');
      reportStepError('Step 1 picking files', `"${file.name}" is not a photo file.`);
      return;
    }

    const targetIndex = singleTargetIndexRef.current;
    setErrorMsg(null);
    setNotice(null);
    setLoadingFiles(true);
    try {
      const resized = await downsizePhotoToMax1600(file);
      if (!mountedRef.current) {
        revokeCompositePhoto(resized);
        return;
      }
      console.log(
        `[CompositePhoto] Step 2 reading photo: loaded "${file.name}" (${resized.width}x${resized.height})`
      );
      setPhotos((prev) => {
        const next = [...prev];
        revokeCompositePhoto(next[targetIndex]);
        next[targetIndex] = resized;
        return next;
      });
    } catch (err) {
      reportStepError('Step 2 reading photo', err);
    } finally {
      if (mountedRef.current) {
        setLoadingFiles(false);
      }
    }
  }

  function handleRemoveBox(boxIndex: number) {
    if (loadingFiles || inserting) return;
    setPhotos((prev) => {
      const next = [...prev];
      revokeCompositePhoto(next[boxIndex]);
      next[boxIndex] = null;
      return next;
    });
  }

  function handleSwapBoxes(indexA: number, indexB: number) {
    if (loadingFiles || inserting) return;
    if (indexA < 0 || indexB < 0 || indexA >= 5 || indexB >= 5) return;
    setPhotos((prev) => {
      const next = [...prev];
      const temp = next[indexA];
      next[indexA] = next[indexB];
      next[indexB] = temp;
      return next;
    });
  }

  function handleAfterPhotoClick(e: React.MouseEvent<HTMLDivElement>) {
    if (suppressNextAfterClickRef.current) {
      suppressNextAfterClickRef.current = false;
      return;
    }
    if (!afterPhoto || inserting) return;
    const el = afterBoxRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const cx = clamp((e.clientX - rect.left) / rect.width, 0.04, 0.96);
    const cy = clamp((e.clientY - rect.top) / rect.height, 0.04, 0.96);

    const usedNums = new Set(circles.map((c) => c.num));
    // Prefer pairing with an already-uploaded zoom photo that has no circle yet, then lowest unused 1..3
    let nextNum: 1 | 2 | 3 | null = null;
    for (const candidate of [1, 2, 3] as const) {
      if (!usedNums.has(candidate) && zoomPhotos[candidate - 1]) {
        nextNum = candidate;
        break;
      }
    }
    if (nextNum === null) {
      for (const candidate of [1, 2, 3] as const) {
        if (!usedNums.has(candidate)) {
          nextNum = candidate;
          break;
        }
      }
    }

    if (nextNum === null) {
      setSelectedCircleNum(null);
      return;
    }

    const newCircle: CompositeCircle = {
      num: nextNum,
      cx,
      cy,
      diameterPct: COMPOSITE_CIRCLE_DEFAULT_PCT,
    };
    setCircles((prev) => [...prev, newCircle]);
    setSelectedCircleNum(nextNum);
    setErrorMsg(null);
  }

  function handleDeleteCircle(num: 1 | 2 | 3) {
    setCircles((prev) => prev.filter((c) => c.num !== num));
    setSelectedCircleNum((prev) => (prev === num ? null : prev));
  }

  function handleCirclePointerDown(
    e: ReactPointerEvent<HTMLDivElement>,
    circle: CompositeCircle,
    type: 'move' | 'resize'
  ) {
    e.stopPropagation();
    e.preventDefault();
    if (inserting) return;

    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // ignore pointer capture failures on older browsers
    }

    setSelectedCircleNum(circle.num);
    suppressNextAfterClickRef.current = true;

    dragRef.current = {
      type,
      circleNum: circle.num,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origCx: circle.cx,
      origCy: circle.cy,
      origDiameterPct: circle.diameterPct,
    };
  }

  function handleCirclePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const el = afterBoxRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    e.stopPropagation();
    e.preventDefault();

    if (drag.type === 'move') {
      const dxPct = (e.clientX - drag.startX) / rect.width;
      const dyPct = (e.clientY - drag.startY) / rect.height;
      const nextCx = clamp(drag.origCx + dxPct, 0.03, 0.97);
      const nextCy = clamp(drag.origCy + dyPct, 0.03, 0.97);

      setCircles((prev) =>
        prev.map((c) =>
          c.num === drag.circleNum ? { ...c, cx: nextCx, cy: nextCy } : c
        )
      );
    } else {
      const centerX = rect.left + drag.origCx * rect.width;
      const centerY = rect.top + drag.origCy * rect.height;
      const distPx = Math.hypot(e.clientX - centerX, e.clientY - centerY);
      const nextDiameterPct = clamp(
        (distPx * 2) / rect.width,
        COMPOSITE_CIRCLE_MIN_PCT,
        COMPOSITE_CIRCLE_MAX_PCT
      );

      setCircles((prev) =>
        prev.map((c) =>
          c.num === drag.circleNum ? { ...c, diameterPct: nextDiameterPct } : c
        )
      );
    }
  }

  function handleCirclePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragRef.current = null;
    window.setTimeout(() => {
      suppressNextAfterClickRef.current = false;
    }, 40);
  }

  async function handleInsertClick() {
    if (!beforePhoto || !afterPhoto || remainingSlots <= 0 || inserting) return;
    setErrorMsg(null);

    const exportCanvas = document.createElement('canvas');
    let compositeImage: HTMLImageElement;

    try {
      // Step 3: Draw composite onto 1800 px canvas
      try {
        renderCompositeCanvas(exportCanvas, {
          beforePhoto,
          afterPhoto,
          zoomPhotos,
          beforeCaption,
          afterCaption,
          circles,
          colorHex,
          zoomShape: ZOOM_SHAPE,
        });
        console.log(
          `[CompositePhoto] Step 3 drawing: ${exportCanvas.width}x${exportCanvas.height}`
        );
      } catch (err) {
        reportStepError('Step 3 drawing', err);
        return;
      }

      // Step 4: Export JPEG (0.9 stepping down to 0.8 under 2 MB) and load image
      try {
        const exported = exportCompositeCanvasToJpeg(exportCanvas);
        compositeImage = await loadImageFromDataUrl(exported.dataUrl);
        console.log(
          `[CompositePhoto] Step 4 exporting: ${exported.width}x${exported.height}, ${Math.round(exported.byteSize / 1024)}KB (q=${exported.quality})`
        );
      } catch (err) {
        reportStepError('Step 4 exporting', err);
        return;
      }
    } finally {
      exportCanvas.width = 0;
      exportCanvas.height = 0;
    }

    // Step 5: Save through the exact normal slot upload function
    setInserting(true);
    try {
      await onInsert(compositeImage);
      console.log('[CompositePhoto] Step 5 saving to report: saved');
      if (mountedRef.current) {
        onCancel();
      }
    } catch (err) {
      if (mountedRef.current) {
        reportStepError('Step 5 saving to report', err);
      }
    } finally {
      if (mountedRef.current) {
        setInserting(false);
      }
    }
  }

  if (!open) return null;

  const canInsert =
    Boolean(beforePhoto && afterPhoto) &&
    remainingSlots > 0 &&
    !loadingFiles &&
    !inserting;

  const badgeTextColor = getBadgeTextColor(colorHex);

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-[#eef2fb] text-[#1d1d1f]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="composite-photo-modal-title"
    >
      {/* Ambient Liquid Glass background blobs */}
      <div className="liquid-bg-canvas" aria-hidden="true">
        <div className="liquid-blob-navy" />
        <div className="liquid-blob-cobalt" />
        <div className="liquid-blob-sky" />
      </div>

      {/* Hidden file inputs */}
      <input
        ref={multiInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={handleMultiFileChange}
        className="hidden"
      />
      <input
        ref={singleInputRef}
        type="file"
        accept="image/*"
        onChange={handleSingleFileChange}
        className="hidden"
      />

      {/* Sticky Top Action Bar */}
      <header className="relative z-20 shrink-0 px-3 pt-3 sm:px-6">
        <div className="glass-panel mx-auto flex max-w-[1360px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <h2
              id="composite-photo-modal-title"
              className="text-[16px] sm:text-[18px] font-semibold tracking-[-0.01em] text-[#1F3A8A]"
            >
              Before / After + Zoom
            </h2>
            <p className="text-[12px] text-[#525257]">
              Combine Before, After, and up to 3 zoom callouts into one report photo.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onCancel}
              disabled={inserting}
              className="glass-btn-secondary inline-flex h-10 items-center justify-center px-4 text-[13px] font-medium disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleInsertClick}
              disabled={!canInsert}
              className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full bg-[#1F3A8A] px-5 text-[13px] font-semibold text-white shadow-[0_4px_14px_rgba(31,58,138,0.28)] transition-all hover:bg-[#172c6b] disabled:cursor-not-allowed disabled:opacity-45"
            >
              {inserting && (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              <span>{inserting ? 'Inserting...' : 'Insert into report'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Scrollable Workspace */}
      <div className="relative z-10 min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6">
        <div className="mx-auto max-w-[1360px] space-y-4 pb-8">
          {/* Validation / Status Banners */}
          {remainingSlots <= 0 && (
            <div
              role="status"
              className="rounded-[16px] border border-[#ff9500]/35 bg-[#ff9500]/10 px-4 py-2.5 text-[13px] font-medium text-[#1d1d1f]"
            >
              This photo slot already has 6 photos. Delete a photo before inserting a new one.
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-[16px] border border-[#1F3A8A]/25 bg-white/80 px-4 py-2.5 text-[13px] font-medium text-[#1F3A8A]"
            >
              <span>{notice}</span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                aria-label="Dismiss notice"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-black/5"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-[16px] border border-[#D92D20]/30 bg-[#D92D20]/10 px-4 py-2.5 text-[13px] font-medium text-[#991b1b]"
            >
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                aria-label="Dismiss error"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-black/5"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Section 1: 5 Photo Boxes + Captions + Colors */}
          <section className="glass-panel p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-[14px] font-semibold text-[#1d1d1f]">
                  1. Photos (up to 5)
                </h3>
                <p className="text-[12px] text-[#525257]">
                  Before and After are required. Zoom 1–3 are optional. Use arrows to swap neighbours.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  const input = multiInputRef.current;
                  if (!input) {
                    reportStepError('Step 1 picking files', 'File picker is not ready.');
                    return;
                  }
                  try {
                    input.value = '';
                    input.click();
                  } catch (err) {
                    reportStepError('Step 1 picking files', err);
                  }
                }}
                disabled={loadingFiles || inserting}
                className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#1F3A8A] px-4 text-[12px] font-medium text-white shadow-[0_3px_10px_rgba(31,58,138,0.24)] transition-colors hover:bg-[#172c6b] disabled:opacity-50 whitespace-nowrap"
              >
                {loadingFiles ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {loadingFiles ? 'Loading photos...' : 'Select up to 5 photos'}
                </span>
              </button>
            </div>

            {/* 5 boxes grid */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              {SLOT_LABELS.map((label, idx) => {
                const item = photos[idx];
                const isRequired = idx === 0 || idx === 1;
                const zoomNum = idx >= 2 ? ((idx - 1) as 1 | 2 | 3) : null;
                const needsCircleHint =
                  zoomNum !== null &&
                  Boolean(item) &&
                  !circles.some((c) => c.num === zoomNum);

                return (
                  <div
                    key={label}
                    className="glass-inset flex flex-col justify-between p-2.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[12px] font-semibold text-[#1d1d1f] truncate">
                        {label}
                        {isRequired && (
                          <span className="ml-0.5 text-[#D92D20]">*</span>
                        )}
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleSwapBoxes(idx, idx - 1)}
                          disabled={idx === 0 || loadingFiles || inserting}
                          aria-label={`Swap ${label} left`}
                          title="Swap left"
                          className="flex h-6 w-6 items-center justify-center rounded-full text-[#525257] hover:bg-black/[0.06] disabled:opacity-30"
                        >
                          <ArrowLeft className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSwapBoxes(idx, idx + 1)}
                          disabled={idx === 4 || loadingFiles || inserting}
                          aria-label={`Swap ${label} right`}
                          title="Swap right"
                          className="flex h-6 w-6 items-center justify-center rounded-full text-[#525257] hover:bg-black/[0.06] disabled:opacity-30"
                        >
                          <ArrowRight className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {item ? (
                      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-[10px] border border-black/[0.08] bg-white">
                        <img
                          src={item.objectUrl}
                          alt={label}
                          className="h-full w-full object-contain bg-white"
                        />
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => openSinglePickerForBox(idx)}
                        disabled={loadingFiles || inserting}
                        className="flex aspect-[4/3] w-full flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-[#1F3A8A]/35 bg-white/60 text-[#1F3A8A] transition-colors hover:bg-white/90 disabled:opacity-50"
                      >
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span className="text-[11px] font-medium">Add photo</span>
                      </button>
                    )}

                    {needsCircleHint && (
                      <p className="text-[11px] leading-snug font-medium text-[#1F3A8A]">
                        Tap the After photo to mark spot {zoomNum}
                      </p>
                    )}

                    <div className="flex items-center justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={() => openSinglePickerForBox(idx)}
                        disabled={loadingFiles || inserting}
                        className="flex-1 inline-flex h-7 items-center justify-center gap-1 rounded-full border border-black/[0.09] bg-white/75 px-2 text-[11px] font-medium text-[#1d1d1f] hover:bg-white disabled:opacity-45"
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                        <span>{item ? 'Replace' : 'Choose'}</span>
                      </button>
                      {item && (
                        <button
                          type="button"
                          onClick={() => handleRemoveBox(idx)}
                          disabled={loadingFiles || inserting}
                          aria-label={`Remove ${label} photo`}
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[#D92D20]/25 bg-white/75 text-[#D92D20] hover:bg-[#D92D20]/10 disabled:opacity-45"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Captions & Color Swatches */}
            <div className="grid grid-cols-1 gap-3 pt-1 md:grid-cols-3">
              <label className="space-y-1">
                <span className="block text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b]">
                  Before caption
                </span>
                <input
                  type="text"
                  value={beforeCaption}
                  onChange={(e) => setBeforeCaption(e.target.value)}
                  placeholder="Before test"
                  autoComplete="off"
                  className="glass-input h-9 w-full px-3 text-[13px]"
                />
              </label>

              <label className="space-y-1">
                <span className="block text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b]">
                  After caption
                </span>
                <input
                  type="text"
                  value={afterCaption}
                  onChange={(e) => setAfterCaption(e.target.value)}
                  placeholder="After test"
                  autoComplete="off"
                  className="glass-input h-9 w-full px-3 text-[13px]"
                />
              </label>

              <div className="space-y-1">
                <span className="block text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b]">
                  Callout color
                </span>
                <div className="flex h-9 items-center gap-2">
                  {COMPOSITE_COLORS.map((swatch) => {
                    const active =
                      colorHex.toLowerCase() === swatch.hex.toLowerCase();
                    return (
                      <button
                        key={swatch.id}
                        type="button"
                        onClick={() => setColorHex(swatch.hex)}
                        aria-pressed={active}
                        className={`inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-all ${
                          active
                            ? 'border-[#1F3A8A] bg-white shadow-xs text-[#1d1d1f] ring-2 ring-[#1F3A8A]/20'
                            : 'border-black/10 bg-white/55 text-[#525257] hover:bg-white/85'
                        }`}
                      >
                        <span
                          className="h-4 w-4 rounded-full border border-black/15 shrink-0"
                          style={{ backgroundColor: swatch.hex }}
                          aria-hidden="true"
                        />
                        <span>{swatch.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>

          {/* Section 2: Interactive Marking on Large After Photo + Right-Side Bubbles */}
          <section className="glass-panel p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[14px] font-semibold text-[#1d1d1f]">
                  2. Mark zoom spots on After photo
                </h3>
                <p className="text-[12px] text-[#525257]">
                  Tap the After photo to place numbered circles (1–3). Drag a circle to move, drag the corner dot to resize, or tap × to remove.
                </p>
              </div>
              {circles.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setCircles([]);
                    setSelectedCircleNum(null);
                  }}
                  className="glass-btn-secondary h-8 px-3 text-[12px] font-medium"
                >
                  Clear circles
                </button>
              )}
            </div>

            {uncircledZoomNums.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {uncircledZoomNums.map((num) => (
                  <span
                    key={num}
                    className="inline-flex items-center rounded-full border border-[#1F3A8A]/25 bg-[#1F3A8A]/[0.08] px-3 py-1 text-[12px] font-medium text-[#1F3A8A]"
                  >
                    Tap the After photo to mark spot {num}
                  </span>
                ))}
              </div>
            )}

            {!afterPhoto ? (
              <div className="glass-inset flex min-h-[200px] flex-col items-center justify-center gap-2 p-6 text-center">
                <p className="text-[14px] font-medium text-[#525257]">
                  Add the After photo above to place numbered zoom circles.
                </p>
                <button
                  type="button"
                  onClick={() => openSinglePickerForBox(1)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[#1F3A8A]/45 bg-white/80 px-4 text-[12px] font-medium text-[#1F3A8A] hover:bg-white"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Add After photo</span>
                </button>
              </div>
            ) : (
              <div
                ref={stageRef}
                className="relative grid grid-cols-1 gap-5 rounded-[18px] border border-black/[0.08] bg-white p-3 sm:p-4 md:grid-cols-[minmax(0,1fr)_240px] lg:grid-cols-[minmax(0,1fr)_280px] items-center"
              >
                {/* Live SVG straight lines from circles to bubbles (desktop/tablet side-by-side) */}
                {stageLines.length > 0 && stageSize.w > 0 && stageSize.h > 0 && (
                  <svg
                    className="pointer-events-none absolute inset-0 z-10 hidden md:block"
                    width={stageSize.w}
                    height={stageSize.h}
                    viewBox={`0 0 ${stageSize.w} ${stageSize.h}`}
                    aria-hidden="true"
                  >
                    {stageLines.map((line) => (
                      <line
                        key={line.num}
                        x1={line.x1}
                        y1={line.y1}
                        x2={line.x2}
                        y2={line.y2}
                        stroke={colorHex}
                        strokeWidth={3}
                        strokeLinecap="round"
                      />
                    ))}
                  </svg>
                )}

                {/* Large Interactive After Photo */}
                <div className="flex items-center justify-center">
                  <div
                    ref={afterBoxRef}
                    onClick={handleAfterPhotoClick}
                    className="relative w-full max-w-[780px] cursor-crosshair select-none touch-none overflow-hidden rounded-[12px] border border-black/10 bg-white"
                    style={{
                      aspectRatio: `${afterPhoto.width} / ${afterPhoto.height}`,
                    }}
                  >
                    <img
                      src={afterPhoto.objectUrl}
                      alt="After photo marking canvas"
                      draggable={false}
                      className="pointer-events-none block h-full w-full object-contain"
                    />

                    {/* Interactive Circles */}
                    {circles.map((circle) => {
                      const isSelected = selectedCircleNum === circle.num;
                      const widthPct = circle.diameterPct * 100;
                      const leftPct = circle.cx * 100;
                      const topPct = circle.cy * 100;

                      return (
                        <div
                          key={circle.num}
                          onPointerDown={(e) =>
                            handleCirclePointerDown(e, circle, 'move')
                          }
                          onPointerMove={handleCirclePointerMove}
                          onPointerUp={handleCirclePointerUp}
                          onPointerCancel={handleCirclePointerUp}
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            left: `${leftPct}%`,
                            top: `${topPct}%`,
                            width: `${widthPct}%`,
                            aspectRatio: '1 / 1',
                            transform: 'translate(-50%, -50%)',
                            borderColor: colorHex,
                            borderWidth: '4px',
                            borderStyle: 'solid',
                          }}
                          className={`absolute z-20 rounded-full cursor-grab active:cursor-grabbing touch-none ${
                            isSelected ? 'ring-2 ring-[#1F3A8A]/40' : ''
                          }`}
                        >
                          {/* Number badge (top-left) */}
                          <span
                            style={{
                              backgroundColor: colorHex,
                              color: badgeTextColor,
                            }}
                            className="pointer-events-none absolute -left-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full border-2 border-white text-[12px] font-bold shadow-sm"
                          >
                            {circle.num}
                          </span>

                          {/* Small delete button (top-right) */}
                          <button
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteCircle(circle.num);
                            }}
                            aria-label={`Remove circle ${circle.num}`}
                            className="absolute -right-2.5 -top-2.5 z-30 flex h-6 w-6 items-center justify-center rounded-full border border-white bg-[#1d1d1f] text-white shadow-sm hover:bg-[#D92D20]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>

                          {/* Resize handle (bottom-right) */}
                          <div
                            role="slider"
                            aria-label={`Resize circle ${circle.num}`}
                            aria-valuemin={6}
                            aria-valuemax={40}
                            aria-valuenow={Math.round(circle.diameterPct * 100)}
                            onPointerDown={(e) =>
                              handleCirclePointerDown(e, circle, 'resize')
                            }
                            onPointerMove={handleCirclePointerMove}
                            onPointerUp={handleCirclePointerUp}
                            onPointerCancel={handleCirclePointerUp}
                            onClick={(e) => e.stopPropagation()}
                            className="absolute -bottom-3 -right-3 z-30 flex h-8 w-8 cursor-nwse-resize items-center justify-center touch-none"
                          >
                            <span
                              style={{ borderColor: colorHex }}
                              className="h-4 w-4 rounded-full border-2 bg-white shadow-md"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Right-side Bubbles Column (ordered top-to-bottom by circle vertical position) */}
                <div className="relative z-20 flex flex-col gap-3">
                  {orderedCircles.length === 0 ? (
                    <div className="flex min-h-[150px] flex-col items-center justify-center rounded-[16px] border border-dashed border-black/15 bg-[#eef2fb]/45 p-4 text-center">
                      <p className="text-[12px] font-medium text-[#525257]">
                        Tap anywhere on the After photo to place circle 1.
                      </p>
                      <p className="mt-1 text-[11px] text-[#86868b]">
                        Each circle creates a paired zoom bubble here.
                      </p>
                    </div>
                  ) : (
                    orderedCircles.map((circle) => {
                      const zPhoto = zoomPhotos[circle.num - 1];
                      const boxIndex = circle.num + 1;
                      const isCircleShape = ZOOM_SHAPE === 'circle';

                      return (
                        <div
                          key={circle.num}
                          ref={(el) => {
                            bubbleRefs.current[circle.num] = el;
                          }}
                          style={{
                            borderColor: colorHex,
                            borderWidth: '3px',
                            borderStyle: zPhoto ? 'solid' : 'dashed',
                          }}
                          className={`relative w-full overflow-hidden bg-white shadow-xs ${
                            isCircleShape
                              ? 'mx-auto max-w-[200px] aspect-square rounded-full'
                              : 'aspect-[4/3] rounded-[16px]'
                          }`}
                        >
                          {/* Corner number badge */}
                          <span
                            style={{
                              backgroundColor: colorHex,
                              color: badgeTextColor,
                            }}
                            className={`pointer-events-none absolute z-20 flex h-7 w-7 items-center justify-center rounded-full border-2 border-white text-[12px] font-bold shadow-sm ${
                              isCircleShape ? 'left-4 top-4' : 'left-2 top-2'
                            }`}
                          >
                            {circle.num}
                          </span>

                          {zPhoto ? (
                            <>
                              <img
                                src={zPhoto.objectUrl}
                                alt={`Zoom ${circle.num}`}
                                className="h-full w-full object-cover"
                              />
                              <div className="absolute bottom-2 right-2 z-20 flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => openSinglePickerForBox(boxIndex)}
                                  className="rounded-full bg-black/65 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-black/80"
                                >
                                  Replace
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleRemoveBox(boxIndex)}
                                  aria-label={`Remove Zoom ${circle.num}`}
                                  className="flex h-6 w-6 items-center justify-center rounded-full bg-black/65 text-white hover:bg-[#D92D20]"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => openSinglePickerForBox(boxIndex)}
                              className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-[#eef2fb]/40 p-4 text-center text-[#1F3A8A] transition-colors hover:bg-[#eef2fb]/80"
                            >
                              <Plus className="h-5 w-5" aria-hidden="true" />
                              <span className="text-[13px] font-semibold">
                                + Add zoom photo
                              </span>
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </section>

          {/* Section 3: Exact Live Final Preview (1:1 identical to final 1800 px JPEG) */}
          <section className="glass-panel p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-[14px] font-semibold text-[#1d1d1f]">
                  3. Live preview (exact final image)
                </h3>
                <p className="text-[12px] text-[#525257]">
                  {hasEmptyBubbles
                    ? 'Empty bubbles without a zoom photo are not drawn in the final image.'
                    : 'This preview matches the final 1800 px JPEG that will be inserted into the report.'}
                </p>
              </div>
            </div>

            {beforePhoto && afterPhoto ? (
              <div className="overflow-hidden rounded-[14px] border border-black/10 bg-white p-2 shadow-xs">
                <canvas
                  ref={previewCanvasRef}
                  className="block h-auto w-full rounded-[8px]"
                  aria-label="Live preview of final composite photo"
                />
              </div>
            ) : (
              <div className="glass-inset flex min-h-[140px] items-center justify-center p-6 text-center text-[13px] text-[#86868b]">
                Add both Before and After photos to see the live final preview.
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
