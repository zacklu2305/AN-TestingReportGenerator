import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowUpRight,
  Copy,
  Crop,
  MousePointer2,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  RotateCw,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react';
import {
  DISABLE_FIELD_MEMORY,
  ENABLE_ANNOTATIONS,
  ENABLE_BRIGHTNESS,
  ENABLE_FREE_CROP,
  getForgetfulInputAttrs,
} from '../api';
import type {
  ArrowAnnotation,
  CropRect,
  PhotoAnnotation,
  PhotoParams,
  TextAnnotation,
} from '../types';
import {
  ANNOTATION_COLORS,
  DEFAULT_CROP,
  MAX_ANNOTATIONS_PER_PHOTO,
  applyTemperatureAndSharpness,
  drawAnnotationsOnCanvas,
  measureTextAnnotationBox,
  normalizeCrop,
  normalizePhotoParams,
  normalizeRotation,
  renderRotatedCanvas,
  rotateCropRect,
} from '../utils/imageProcessing';
import { ConfirmDialog } from './ConfirmDialog';

export const PHOTO_EDITOR_V2 = true;
export const EDITOR_COPY_PASTE = true;
export const ARROW_DEFAULT_BOTH = true;

// Internal session clipboard shared across photos until the browser tab/page closes
let editorClipboard: {
  items: PhotoAnnotation[];
  pasteCount: number;
} | null = null;

interface PhotoEditorModalProps {
  open: boolean;
  sourceImage: HTMLImageElement | null;
  initialParams: PhotoParams;
  title?: string;
  onCancel: () => void;
  onSave: (params: PhotoParams) => void;
}

type CropDragMode =
  | { type: 'new'; startX: number; startY: number }
  | { type: 'move'; startX: number; startY: number; orig: CropRect }
  | {
      type: 'handle';
      corner: 'nw' | 'ne' | 'sw' | 'se';
      orig: CropRect;
    };

type FreeCropHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

type FreeCropDragMode =
  | {
      type: 'move';
      startX: number;
      startY: number;
      orig: CropRect;
    }
  | {
      type: 'handle';
      handle: FreeCropHandle;
      startX: number;
      startY: number;
      orig: CropRect;
    };

type AnnotateDragMode =
  | { type: 'draw-arrow'; startX: number; startY: number }
  | {
      type: 'move-arrow';
      index: number;
      startX: number;
      startY: number;
      orig: ArrowAnnotation;
      snapshotPushed: boolean;
    }
  | {
      type: 'arrow-handle';
      index: number;
      end: 'start' | 'end';
      snapshotPushed: boolean;
    }
  | {
      type: 'move-text';
      index: number;
      startX: number;
      startY: number;
      orig: TextAnnotation;
      snapshotPushed: boolean;
    };

type PendingClearAction =
  | { kind: 'rotate'; delta: -90 | 90 }
  | { kind: 'reset-crop' }
  | { kind: 'start-crop' };

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function pointToSegmentDistPx(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = clamp01(((px - x1) * dx + (py - y1) * dy) / lenSq);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

interface NormBounds {
  left: number;
  centerX: number;
  right: number;
  top: number;
  centerY: number;
  bottom: number;
}

interface SnapGuidesState {
  x: number[];
  y: number[];
}

const EMPTY_SNAP_GUIDES: SnapGuidesState = { x: [], y: [] };

function snapArrowEndpoint45(
  startX: number,
  startY: number,
  curX: number,
  curY: number,
  boxW: number,
  boxH: number
): { x: number; y: number } {
  const dxPx = (curX - startX) * boxW;
  const dyPx = (curY - startY) * boxH;
  const distPx = Math.hypot(dxPx, dyPx);
  if (distPx < 1) return { x: curX, y: curY };

  const angle = Math.atan2(dyPx, dxPx);
  const step = Math.PI / 4;
  const snappedAngle = Math.round(angle / step) * step;

  const rawDxNorm = (distPx * Math.cos(snappedAngle)) / Math.max(1, boxW);
  const rawDyNorm = (distPx * Math.sin(snappedAngle)) / Math.max(1, boxH);

  let scale = 1;
  if (rawDxNorm > 1e-6) scale = Math.min(scale, (1 - startX) / rawDxNorm);
  if (rawDxNorm < -1e-6) scale = Math.min(scale, -startX / rawDxNorm);
  if (rawDyNorm > 1e-6) scale = Math.min(scale, (1 - startY) / rawDyNorm);
  if (rawDyNorm < -1e-6) scale = Math.min(scale, -startY / rawDyNorm);
  scale = Math.max(0, scale);

  return {
    x: clamp01(startX + rawDxNorm * scale),
    y: clamp01(startY + rawDyNorm * scale),
  };
}

function getAnnotationBounds(
  ann: PhotoAnnotation,
  ctx: CanvasRenderingContext2D | null,
  previewW: number,
  previewH: number
): NormBounds {
  if (ann.type === 'arrow') {
    const left = Math.min(ann.x1, ann.x2);
    const right = Math.max(ann.x1, ann.x2);
    const top = Math.min(ann.y1, ann.y2);
    const bottom = Math.max(ann.y1, ann.y2);
    return {
      left,
      centerX: (left + right) / 2,
      right,
      top,
      centerY: (top + bottom) / 2,
      bottom,
    };
  }

  let normW = Math.max(0.04, ann.text.length * ann.size * 0.55);
  let normH = Math.max(0.03, ann.size * 1.2);
  if (ctx) {
    const measured = measureTextAnnotationBox(ctx, ann, previewW, previewH);
    const isRotated90 = ann.rotate === 90 || ann.rotate === -90;
    const visW = isRotated90 ? measured.textHeight : measured.textWidth;
    const visH = isRotated90 ? measured.textWidth : measured.textHeight;
    normW = visW / Math.max(1, previewW);
    normH = visH / Math.max(1, previewH);
  }
  return {
    left: ann.x - normW / 2,
    centerX: ann.x,
    right: ann.x + normW / 2,
    top: ann.y - normH / 2,
    centerY: ann.y,
    bottom: ann.y + normH / 2,
  };
}

function dedupeGuides(vals: number[]): number[] {
  const out: number[] = [];
  for (const v of vals) {
    if (!out.some((existing) => Math.abs(existing - v) < 0.0008)) {
      out.push(v);
    }
  }
  return out;
}

function computeSmartSnap(
  rawBounds: NormBounds,
  otherBoundsList: NormBounds[],
  boxW: number,
  boxH: number
): { snapDx: number; snapDy: number; guides: SnapGuidesState } {
  const threshX = 6 / Math.max(1, boxW);
  const threshY = 6 / Math.max(1, boxH);

  let bestDiffX = threshX + 1e-9;
  let snapDx = 0;

  const checkX = (dragAnchor: number, target: number) => {
    const diff = Math.abs(target - dragAnchor);
    if (diff <= threshX && diff < bestDiffX) {
      bestDiffX = diff;
      snapDx = target - dragAnchor;
    }
  };

  // Photo horizontal center aligns with dragged object's horizontal center
  checkX(rawBounds.centerX, 0.5);
  for (const other of otherBoundsList) {
    const tXs = [other.left, other.centerX, other.right];
    const dXs = [rawBounds.left, rawBounds.centerX, rawBounds.right];
    for (const d of dXs) {
      for (const t of tXs) {
        checkX(d, t);
      }
    }
  }

  let bestDiffY = threshY + 1e-9;
  let snapDy = 0;

  const checkY = (dragAnchor: number, target: number) => {
    const diff = Math.abs(target - dragAnchor);
    if (diff <= threshY && diff < bestDiffY) {
      bestDiffY = diff;
      snapDy = target - dragAnchor;
    }
  };

  // Photo vertical center aligns with dragged object's vertical center
  checkY(rawBounds.centerY, 0.5);
  for (const other of otherBoundsList) {
    const tYs = [other.top, other.centerY, other.bottom];
    const dYs = [rawBounds.top, rawBounds.centerY, rawBounds.bottom];
    for (const d of dYs) {
      for (const t of tYs) {
        checkY(d, t);
      }
    }
  }

  const snapped: NormBounds = {
    left: rawBounds.left + snapDx,
    centerX: rawBounds.centerX + snapDx,
    right: rawBounds.right + snapDx,
    top: rawBounds.top + snapDy,
    centerY: rawBounds.centerY + snapDy,
    bottom: rawBounds.bottom + snapDy,
  };

  const vGuides: number[] = [];
  const hGuides: number[] = [];
  const eps = 0.0008;

  if (Math.abs(snapped.centerX - 0.5) <= eps) vGuides.push(0.5);
  if (Math.abs(snapped.centerY - 0.5) <= eps) hGuides.push(0.5);

  for (const other of otherBoundsList) {
    const tXs = [other.left, other.centerX, other.right];
    const dXs = [snapped.left, snapped.centerX, snapped.right];
    for (const d of dXs) {
      for (const t of tXs) {
        if (Math.abs(d - t) <= eps) vGuides.push(t);
      }
    }
    const tYs = [other.top, other.centerY, other.bottom];
    const dYs = [snapped.top, snapped.centerY, snapped.bottom];
    for (const d of dYs) {
      for (const t of tYs) {
        if (Math.abs(d - t) <= eps) hGuides.push(t);
      }
    }
  }

  return {
    snapDx,
    snapDy,
    guides: {
      x: dedupeGuides(vGuides),
      y: dedupeGuides(hGuides),
    },
  };
}

function cloneAnnotation(ann: PhotoAnnotation): PhotoAnnotation {
  return { ...ann };
}

function offsetAndClampAnnotation(
  ann: PhotoAnnotation,
  step: number,
  boxW: number,
  boxH: number,
  ctx: CanvasRenderingContext2D | null,
  previewW: number,
  previewH: number
): PhotoAnnotation {
  const dx = (20 * step) / Math.max(1, boxW);
  const dy = (20 * step) / Math.max(1, boxH);

  if (ann.type === 'arrow') {
    const nx1 = ann.x1 + dx;
    const ny1 = ann.y1 + dy;
    const nx2 = ann.x2 + dx;
    const ny2 = ann.y2 + dy;

    const minX = Math.min(nx1, nx2);
    const maxX = Math.max(nx1, nx2);
    const minY = Math.min(ny1, ny2);
    const maxY = Math.max(ny1, ny2);

    let shiftX = 0;
    if (maxX > 1) shiftX = 1 - maxX;
    if (minX + shiftX < 0) shiftX += -(minX + shiftX);

    let shiftY = 0;
    if (maxY > 1) shiftY = 1 - maxY;
    if (minY + shiftY < 0) shiftY += -(minY + shiftY);

    return {
      ...ann,
      x1: clamp01(nx1 + shiftX),
      y1: clamp01(ny1 + shiftY),
      x2: clamp01(nx2 + shiftX),
      y2: clamp01(ny2 + shiftY),
    };
  }

  const bounds = getAnnotationBounds(ann, ctx, previewW, previewH);
  const halfW = Math.min(0.49, (bounds.right - bounds.left) / 2);
  const halfH = Math.min(0.49, (bounds.bottom - bounds.top) / 2);

  let cx = ann.x + dx;
  let cy = ann.y + dy;
  if (cx + halfW > 1) cx = 1 - halfW;
  if (cx - halfW < 0) cx = halfW;
  if (cy + halfH > 1) cy = 1 - halfH;
  if (cy - halfH < 0) cy = halfH;

  return {
    ...ann,
    x: clamp01(cx),
    y: clamp01(cy),
  };
}

export function PhotoEditorModal({
  open,
  sourceImage,
  initialParams,
  title = 'Edit photo',
  onCancel,
  onSave,
}: PhotoEditorModalProps) {
  const [params, setParams] = useState<PhotoParams>(() =>
    normalizePhotoParams(initialParams)
  );
  const [saving, setSaving] = useState(false);

  // Two-mode switch (only shown when ENABLE_ANNOTATIONS is true)
  const [editorMode, setEditorMode] = useState<'adjust' | 'annotate'>('adjust');

  // Annotate tool state
  const [tool, setTool] = useState<'select' | 'arrow' | 'text'>('select');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [undoStack, setUndoStack] = useState<PhotoAnnotation[][]>([]);

  // Shared & tool-specific annotation defaults
  const [annColor, setAnnColor] = useState<string>(ANNOTATION_COLORS[0].hex);
  const [arrowThickness, setArrowThickness] = useState<number>(5); // 2..12, default 5
  const [doubleArrow, setDoubleArrow] = useState<boolean>(ARROW_DEFAULT_BOTH);
  const [textSizePct, setTextSizePct] = useState<number>(4.5); // 2..12 (% of height)
  const [textRotate, setTextRotate] = useState<0 | 90 | -90>(0);
  const [textOutline, setTextOutline] = useState<boolean>(true);

  // Live draft arrow while dragging
  const [draftArrow, setDraftArrow] = useState<ArrowAnnotation | null>(null);

  // V2 state: straight arrow toggle, panel collapse, smart guides
  const [straightArrow, setStraightArrow] = useState<boolean>(false);
  const [panelCollapsed, setPanelCollapsed] = useState<boolean>(false);
  const [snapGuides, setSnapGuides] = useState<SnapGuidesState>(EMPTY_SNAP_GUIDES);

  // Pending text placement box after tapping in Text tool (or editing existing text in V2)
  const [pendingText, setPendingText] = useState<{
    x: number;
    y: number;
    text: string;
    editIndex?: number;
  } | null>(null);

  // Confirmation dialog when changing rotation/crop after placing annotations
  const [pendingClearAction, setPendingClearAction] =
    useState<PendingClearAction | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const textBoxRef = useRef<HTMLDivElement | null>(null);
  const lastTextTapRef = useRef<{
    index: number;
    time: number;
    x: number;
    y: number;
  } | null>(null);
  const lastPointerRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);

  const basePreviewRef = useRef<ImageData | null>(null);
  const previewDimsRef = useRef<{ width: number; height: number }>({
    width: 1,
    height: 1,
  });
  const [previewDims, setPreviewDims] = useState<{ width: number; height: number }>({
    width: 1,
    height: 1,
  });
  const [fittedBox, setFittedBox] = useState<{ w: number; h: number } | null>(null);
  const cropDragRef = useRef<CropDragMode | null>(null);
  const freeCropDragRef = useRef<FreeCropDragMode | null>(null);
  const annDragRef = useRef<AnnotateDragMode | null>(null);
  const rafRef = useRef<number | null>(null);

  const annotations: PhotoAnnotation[] = params.annotations ?? [];
  const hasAnnotations = ENABLE_ANNOTATIONS && annotations.length > 0;
  const activeMode = ENABLE_ANNOTATIONS ? editorMode : 'adjust';

  const annotationsRef = useRef<PhotoAnnotation[]>(annotations);
  annotationsRef.current = annotations;
  const selectedIndexRef = useRef<number | null>(selectedIndex);
  selectedIndexRef.current = selectedIndex;

  // Sync params whenever a new image or initialParams opens
  useEffect(() => {
    if (open) {
      setParams(normalizePhotoParams(initialParams));
      setSaving(false);
      setEditorMode('adjust');
      setTool('select');
      setSelectedIndex(null);
      setUndoStack([]);
      setDraftArrow(null);
      setDoubleArrow(ARROW_DEFAULT_BOTH);
      setStraightArrow(false);
      setPanelCollapsed(false);
      setSnapGuides(EMPTY_SNAP_GUIDES);
      setPendingText(null);
      setPendingClearAction(null);
      lastTextTapRef.current = null;
      lastPointerRef.current = null;
      if (editorClipboard) {
        editorClipboard.pasteCount = 0;
      }
    }
  }, [open, sourceImage, initialParams]);

  // Focus text input/textarea when user taps canvas in Text tool or edits existing text
  useEffect(() => {
    if (!pendingText) return;
    requestAnimationFrame(() => {
      if (PHOTO_EDITOR_V2) {
        const ta = textAreaRef.current;
        if (ta) {
          ta.focus();
          const len = ta.value.length;
          ta.setSelectionRange(len, len);
          ta.style.height = 'auto';
          ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 42), 200)}px`;
        }
      } else {
        textInputRef.current?.focus();
      }
    });
  }, [pendingText !== null]);

  // Auto-grow textarea height as lines are added in V2
  useEffect(() => {
    if (!PHOTO_EDITOR_V2 || !pendingText) return;
    const ta = textAreaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 42), 200)}px`;
  }, [pendingText?.text]);

  const annotateCropX = activeMode === 'annotate' ? params.crop.x : 0;
  const annotateCropY = activeMode === 'annotate' ? params.crop.y : 0;
  const annotateCropW = activeMode === 'annotate' ? params.crop.w : 1;
  const annotateCropH = activeMode === 'annotate' ? params.crop.h : 1;

  // Rebuild base preview ImageData whenever sourceImage, rotation, mode, or crop (in annotate mode) changes
  useEffect(() => {
    if (!open || !sourceImage) return;

    const rotated = renderRotatedCanvas(sourceImage, params.rotate, 900);

    if (activeMode === 'annotate') {
      const rotW = rotated.width;
      const rotH = rotated.height;
      const cx = Math.round(annotateCropX * rotW);
      const cy = Math.round(annotateCropY * rotH);
      const cw = Math.max(1, Math.round(annotateCropW * rotW));
      const ch = Math.max(1, Math.round(annotateCropH * rotH));

      const croppedCanvas = document.createElement('canvas');
      croppedCanvas.width = cw;
      croppedCanvas.height = ch;
      const cctx = croppedCanvas.getContext('2d');
      if (!cctx) return;
      cctx.drawImage(rotated, cx, cy, cw, ch, 0, 0, cw, ch);

      basePreviewRef.current = cctx.getImageData(0, 0, cw, ch);
      previewDimsRef.current = { width: cw, height: ch };
      setPreviewDims((prev) =>
        prev.width === cw && prev.height === ch ? prev : { width: cw, height: ch }
      );

      const displayCanvas = canvasRef.current;
      if (displayCanvas && (displayCanvas.width !== cw || displayCanvas.height !== ch)) {
        displayCanvas.width = cw;
        displayCanvas.height = ch;
      }
    } else {
      const ctx = rotated.getContext('2d');
      if (!ctx) return;
      const rw = rotated.width;
      const rh = rotated.height;
      basePreviewRef.current = ctx.getImageData(0, 0, rw, rh);
      previewDimsRef.current = { width: rw, height: rh };
      setPreviewDims((prev) =>
        prev.width === rw && prev.height === rh ? prev : { width: rw, height: rh }
      );

      const displayCanvas = canvasRef.current;
      if (displayCanvas && (displayCanvas.width !== rw || displayCanvas.height !== rh)) {
        displayCanvas.width = rw;
        displayCanvas.height = rh;
      }
    }
  }, [
    open,
    sourceImage,
    params.rotate,
    activeMode,
    annotateCropX,
    annotateCropY,
    annotateCropW,
    annotateCropH,
  ]);

  // Fit preview canvas pixel-for-pixel inside stage while leaving room for 44x44px crop handles
  useEffect(() => {
    if (!open || !sourceImage || !ENABLE_FREE_CROP) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const recompute = () => {
      const rect = stageEl.getBoundingClientRect();
      const pad = activeMode === 'adjust' ? 48 : 24;
      const availW = Math.max(80, rect.width - pad);
      const availH = Math.max(80, rect.height - pad);
      const imgAspect = previewDims.width / Math.max(1, previewDims.height);
      const boxAspect = availW / availH;

      let fitW: number;
      let fitH: number;
      if (imgAspect > boxAspect) {
        fitW = availW;
        fitH = availW / imgAspect;
      } else {
        fitH = availH;
        fitW = availH * imgAspect;
      }
      setFittedBox({
        w: Math.max(60, Math.floor(fitW)),
        h: Math.max(60, Math.floor(fitH)),
      });
    };

    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(stageEl);
    window.addEventListener('resize', recompute);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', recompute);
    };
  }, [open, sourceImage, activeMode, previewDims.width, previewDims.height]);

  const cropKeyForPreview =
    hasAnnotations || activeMode === 'annotate'
      ? `${params.crop.x},${params.crop.y},${params.crop.w},${params.crop.h}`
      : '';

  // Live preview of brightness, temperature, sharpness, and annotations (drawn LAST)
  useEffect(() => {
    if (!open || !sourceImage) return;

    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
    }

    rafRef.current = requestAnimationFrame(() => {
      const displayCanvas = canvasRef.current;
      const baseData = basePreviewRef.current;
      if (!displayCanvas || !baseData) return;

      const { width, height } = previewDimsRef.current;
      if (displayCanvas.width !== width || displayCanvas.height !== height) {
        displayCanvas.width = width;
        displayCanvas.height = height;
      }

      const ctx = displayCanvas.getContext('2d');
      if (!ctx) return;

      const copy = new ImageData(
        new Uint8ClampedArray(baseData.data),
        baseData.width,
        baseData.height
      );
      const brightnessVal = ENABLE_BRIGHTNESS ? (params.brightness ?? 0) : 0;
      if (brightnessVal !== 0 || params.temperature !== 0 || params.sharpness > 0) {
        applyTemperatureAndSharpness(
          copy,
          params.temperature,
          params.sharpness,
          brightnessVal
        );
      }
      ctx.putImageData(copy, 0, 0);

      // Draw annotations LAST so they remain sharp and unfiltered in live preview
      if (ENABLE_ANNOTATIONS) {
        let listToDraw: PhotoAnnotation[] = [...annotations];
        const editingExistingIndex =
          PHOTO_EDITOR_V2 &&
          activeMode === 'annotate' &&
          pendingText &&
          pendingText.editIndex !== undefined
            ? pendingText.editIndex
            : undefined;

        if (editingExistingIndex !== undefined && pendingText) {
          listToDraw = listToDraw.map((item, idx) =>
            idx === editingExistingIndex && item.type === 'text'
              ? {
                  ...item,
                  text: pendingText.text,
                  color: annColor,
                  size: textSizePct / 100,
                  rotate: textRotate,
                  outline: textOutline,
                }
              : item
          );
        }

        if (activeMode === 'annotate' && draftArrow) {
          listToDraw.push(draftArrow);
        }
        if (
          activeMode === 'annotate' &&
          pendingText &&
          editingExistingIndex === undefined &&
          pendingText.text.trim()
        ) {
          listToDraw.push({
            type: 'text',
            x: pendingText.x,
            y: pendingText.y,
            text: pendingText.text,
            color: annColor,
            size: textSizePct / 100,
            rotate: textRotate,
            outline: textOutline,
          });
        }

        if (listToDraw.length > 0) {
          if (activeMode === 'annotate') {
            drawAnnotationsOnCanvas(ctx, width, height, listToDraw, {
              selectedIndex: selectedIndex,
              showHandles: true,
            });
          } else {
            // In Adjust mode, draw existing annotations inside the crop rect so they stay visible live
            drawAnnotationsOnCanvas(
              ctx,
              params.crop.w * width,
              params.crop.h * height,
              listToDraw,
              {
                offsetX: params.crop.x * width,
                offsetY: params.crop.y * height,
                selectedIndex: null,
                showHandles: false,
              }
            );
          }
        }
      }
    });

    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, [
    open,
    sourceImage,
    activeMode,
    params.rotate,
    params.brightness,
    params.temperature,
    params.sharpness,
    cropKeyForPreview,
    annotations,
    selectedIndex,
    draftArrow,
    pendingText,
    annColor,
    textSizePct,
    textRotate,
    textOutline,
  ]);

  function getOverlayBoxSize() {
    const rect = overlayRef.current?.getBoundingClientRect();
    return {
      width: Math.max(1, rect?.width || fittedBox?.w || previewDimsRef.current.width || 600),
      height: Math.max(1, rect?.height || fittedBox?.h || previewDimsRef.current.height || 600),
    };
  }

  function applyCopiedAnnotation(sourceAnn: PhotoAnnotation, step: number) {
    const currentList = annotationsRef.current;
    if (currentList.length >= MAX_ANNOTATIONS_PER_PHOTO) return;
    const { width: boxW, height: boxH } = getOverlayBoxSize();
    const ctx = canvasRef.current?.getContext('2d') ?? null;
    const { width: pw, height: ph } = previewDimsRef.current;
    const pasted = offsetAndClampAnnotation(
      sourceAnn,
      step,
      boxW,
      boxH,
      ctx,
      pw,
      ph
    );
    const nextList = [...currentList, pasted];
    annotationsRef.current = nextList;
    const newIdx = nextList.length - 1;
    selectedIndexRef.current = newIdx;
    setUndoStack((stack) => [...stack.slice(-29), currentList]);
    setParams((prev) => ({
      ...prev,
      annotations: [...(prev.annotations ?? []), pasted],
    }));
    setTool('select');
    setSelectedIndex(newIdx);
    setAnnColor(pasted.color);
    if (pasted.type === 'arrow') {
      setArrowThickness(
        Math.max(2, Math.min(12, Math.round(pasted.width * 1000)))
      );
      setDoubleArrow(pasted.double);
    } else if (pasted.type === 'text') {
      setTextSizePct(
        Math.max(2, Math.min(12, Math.round(pasted.size * 200) / 2))
      );
      setTextRotate(pasted.rotate);
      setTextOutline(pasted.outline);
    }
  }

  function handleDuplicateSelected() {
    if (!EDITOR_COPY_PASTE) return;
    const idx = selectedIndexRef.current;
    const currentList = annotationsRef.current;
    if (idx === null || idx < 0 || idx >= currentList.length) return;
    applyCopiedAnnotation(currentList[idx], 1);
  }

  // V2 & Copy/Paste keyboard handlers
  useEffect(() => {
    if (!open || (!PHOTO_EDITOR_V2 && !EDITOR_COPY_PASTE)) {
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (PHOTO_EDITOR_V2 && activeMode === 'annotate' && e.key === 'Shift') {
        const drag = annDragRef.current;
        const pt = lastPointerRef.current;
        if (drag && pt) {
          if (drag.type === 'draw-arrow') {
            const snapped = snapArrowEndpoint45(
              drag.startX,
              drag.startY,
              pt.x,
              pt.y,
              pt.width,
              pt.height
            );
            setDraftArrow({
              type: 'arrow',
              x1: drag.startX,
              y1: drag.startY,
              x2: snapped.x,
              y2: snapped.y,
              color: annColor,
              width: arrowThickness / 1000,
              double: doubleArrow,
            });
          } else if (drag.type === 'arrow-handle') {
            setParams((prev) => {
              const list = prev.annotations ?? [];
              const target = list[drag.index];
              if (!target || target.type !== 'arrow') return prev;
              const fx = drag.end === 'start' ? target.x2 : target.x1;
              const fy = drag.end === 'start' ? target.y2 : target.y1;
              const snapped = snapArrowEndpoint45(
                fx,
                fy,
                pt.x,
                pt.y,
                pt.width,
                pt.height
              );
              const updated: ArrowAnnotation =
                drag.end === 'start'
                  ? { ...target, x1: snapped.x, y1: snapped.y }
                  : { ...target, x2: snapped.x, y2: snapped.y };
              return {
                ...prev,
                annotations: list.map((item, idx) =>
                  idx === drag.index ? updated : item
                ),
              };
            });
          }
        }
        return;
      }

      if (PHOTO_EDITOR_V2 && activeMode === 'annotate' && e.key === 'Alt') {
        if (annDragRef.current) {
          setSnapGuides(EMPTY_SNAP_GUIDES);
        }
        return;
      }

      const activeTag = (document.activeElement?.tagName ?? '').toLowerCase();
      const isTyping =
        Boolean(pendingText) ||
        activeTag === 'input' ||
        activeTag === 'textarea' ||
        activeTag === 'select';

      if (
        EDITOR_COPY_PASTE &&
        ENABLE_ANNOTATIONS &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !isTyping &&
        !pendingClearAction
      ) {
        const key = e.key.toLowerCase();
        if (key === 'c' && activeMode === 'annotate') {
          const idx = selectedIndexRef.current;
          const currentList = annotationsRef.current;
          if (idx !== null && idx >= 0 && idx < currentList.length) {
            e.preventDefault();
            editorClipboard = {
              items: [cloneAnnotation(currentList[idx])],
              pasteCount: 0,
            };
          }
          return;
        }
        if (key === 'v') {
          if (editorClipboard && editorClipboard.items.length > 0) {
            e.preventDefault();
            if (activeMode !== 'annotate') {
              setEditorMode('annotate');
            }
            editorClipboard.pasteCount += 1;
            const step = editorClipboard.pasteCount;
            applyCopiedAnnotation(editorClipboard.items[0], step);
          }
          return;
        }
        if (key === 'd' && activeMode === 'annotate') {
          const idx = selectedIndexRef.current;
          const currentList = annotationsRef.current;
          if (idx !== null && idx >= 0 && idx < currentList.length) {
            e.preventDefault();
            applyCopiedAnnotation(currentList[idx], 1);
          }
          return;
        }
      }

      if (
        PHOTO_EDITOR_V2 &&
        activeMode === 'annotate' &&
        (e.key === 'Delete' || e.key === 'Backspace') &&
        !isTyping &&
        !pendingClearAction &&
        selectedIndex !== null
      ) {
        e.preventDefault();
        const idxToRemove = selectedIndex;
        setParams((prev) => {
          const current = prev.annotations ?? [];
          setUndoStack((stack) => [...stack.slice(-29), current]);
          return {
            ...prev,
            annotations: current.filter((_, idx) => idx !== idxToRemove),
          };
        });
        setSelectedIndex(null);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (PHOTO_EDITOR_V2 && e.key === 'Shift') {
        const drag = annDragRef.current;
        const pt = lastPointerRef.current;
        if (drag && pt && !straightArrow) {
          if (drag.type === 'draw-arrow') {
            setDraftArrow({
              type: 'arrow',
              x1: drag.startX,
              y1: drag.startY,
              x2: pt.x,
              y2: pt.y,
              color: annColor,
              width: arrowThickness / 1000,
              double: doubleArrow,
            });
          } else if (drag.type === 'arrow-handle') {
            setParams((prev) => {
              const list = prev.annotations ?? [];
              const target = list[drag.index];
              if (!target || target.type !== 'arrow') return prev;
              const updated: ArrowAnnotation =
                drag.end === 'start'
                  ? { ...target, x1: pt.x, y1: pt.y }
                  : { ...target, x2: pt.x, y2: pt.y };
              return {
                ...prev,
                annotations: list.map((item, idx) =>
                  idx === drag.index ? updated : item
                ),
              };
            });
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    open,
    activeMode,
    pendingText,
    pendingClearAction,
    selectedIndex,
    straightArrow,
    annColor,
    arrowThickness,
    doubleArrow,
    fittedBox,
  ]);

  if (!open || !sourceImage) return null;

  const isCropped =
    params.crop.x > 0.002 ||
    params.crop.y > 0.002 ||
    params.crop.w < 0.998 ||
    params.crop.h < 0.998;
  const currentBrightness = params.brightness ?? 0;
  const canReset =
    isCropped || (ENABLE_BRIGHTNESS && currentBrightness !== 0);

  const selectedAnn =
    selectedIndex !== null && selectedIndex >= 0 && selectedIndex < annotations.length
      ? annotations[selectedIndex]
      : null;

  function setAnnotationsWithUndo(
    updater: (prev: PhotoAnnotation[]) => PhotoAnnotation[],
    pushSnapshot = true
  ) {
    setParams((prev) => {
      const current = prev.annotations ?? [];
      if (pushSnapshot) {
        setUndoStack((stack) => [...stack.slice(-29), current]);
      }
      return {
        ...prev,
        annotations: updater(current),
      };
    });
  }

  function pushUndoSnapshot(snapshot: PhotoAnnotation[]) {
    setUndoStack((stack) => [...stack.slice(-29), snapshot]);
  }

  function handleUndo() {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1];
      setParams((prev) => ({
        ...prev,
        annotations: previous,
      }));
      setSelectedIndex(null);
      return stack.slice(0, -1);
    });
  }

  function handleDeleteSelected() {
    if (selectedIndex === null) return;
    const idxToRemove = selectedIndex;
    setAnnotationsWithUndo((prev) => prev.filter((_, idx) => idx !== idxToRemove));
    setSelectedIndex(null);
  }

  function getRelativePoint(e: ReactPointerEvent<HTMLDivElement>) {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0, width: 1, height: 1 };
    const rect = el.getBoundingClientRect();
    return {
      x: clamp01((e.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((e.clientY - rect.top) / Math.max(1, rect.height)),
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
    };
  }

  // --- ADJUST MODE POINTER HANDLERS ---
  function handleAdjustPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (hasAnnotations) {
      setPendingClearAction({ kind: 'start-crop' });
      return;
    }

    const pt = getRelativePoint(e);
    const c = params.crop;
    const hitRadius = 0.075;

    const corners: { key: 'nw' | 'ne' | 'sw' | 'se'; x: number; y: number }[] = [
      { key: 'nw', x: c.x, y: c.y },
      { key: 'ne', x: c.x + c.w, y: c.y },
      { key: 'sw', x: c.x, y: c.y + c.h },
      { key: 'se', x: c.x + c.w, y: c.y + c.h },
    ];

    e.currentTarget.setPointerCapture(e.pointerId);

    if (isCropped) {
      for (const corner of corners) {
        if (
          Math.abs(pt.x - corner.x) <= hitRadius &&
          Math.abs(pt.y - corner.y) <= hitRadius
        ) {
          cropDragRef.current = { type: 'handle', corner: corner.key, orig: { ...c } };
          return;
        }
      }

      if (pt.x >= c.x && pt.x <= c.x + c.w && pt.y >= c.y && pt.y <= c.y + c.h) {
        cropDragRef.current = {
          type: 'move',
          startX: pt.x,
          startY: pt.y,
          orig: { ...c },
        };
        return;
      }
    }

    cropDragRef.current = { type: 'new', startX: pt.x, startY: pt.y };
  }

  function handleAdjustPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = cropDragRef.current;
    if (!drag) return;
    const pt = getRelativePoint(e);
    const minSize = 0.06;

    if (drag.type === 'new') {
      const x1 = Math.min(drag.startX, pt.x);
      const y1 = Math.min(drag.startY, pt.y);
      const x2 = Math.max(drag.startX, pt.x);
      const y2 = Math.max(drag.startY, pt.y);
      if (x2 - x1 >= 0.02 || y2 - y1 >= 0.02) {
        setParams((prev) => ({
          ...prev,
          crop: normalizeCrop({
            x: x1,
            y: y1,
            w: Math.max(minSize, x2 - x1),
            h: Math.max(minSize, y2 - y1),
          }),
        }));
      }
      return;
    }

    if (drag.type === 'move') {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      const nextX = Math.max(0, Math.min(1 - drag.orig.w, drag.orig.x + dx));
      const nextY = Math.max(0, Math.min(1 - drag.orig.h, drag.orig.y + dy));
      setParams((prev) => ({
        ...prev,
        crop: { ...drag.orig, x: nextX, y: nextY },
      }));
      return;
    }

    if (drag.type === 'handle') {
      const { orig, corner } = drag;
      let left = orig.x;
      let top = orig.y;
      let right = orig.x + orig.w;
      let bottom = orig.y + orig.h;

      if (corner === 'nw' || corner === 'sw') {
        left = Math.min(pt.x, right - minSize);
      }
      if (corner === 'ne' || corner === 'se') {
        right = Math.max(pt.x, left + minSize);
      }
      if (corner === 'nw' || corner === 'ne') {
        top = Math.min(pt.y, bottom - minSize);
      }
      if (corner === 'sw' || corner === 'se') {
        bottom = Math.max(pt.y, top + minSize);
      }

      left = clamp01(left);
      top = clamp01(top);
      right = clamp01(right);
      bottom = clamp01(bottom);

      setParams((prev) => ({
        ...prev,
        crop: normalizeCrop({
          x: left,
          y: top,
          w: Math.max(minSize, right - left),
          h: Math.max(minSize, bottom - top),
        }),
      }));
    }
  }

  function handleAdjustPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (cropDragRef.current) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      cropDragRef.current = null;
    }
  }

  // --- FREE CROP (8 HANDLES, POINTER CAPTURE, MIN 60PX) ---
  function getUnclampedRelativePoint(e: ReactPointerEvent<HTMLElement>) {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0, width: 1, height: 1 };
    const rect = el.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    return {
      x: (e.clientX - rect.left) / width,
      y: (e.clientY - rect.top) / height,
      width,
      height,
    };
  }

  function handleFreeCropHandleDown(
    handle: FreeCropHandle,
    e: ReactPointerEvent<HTMLDivElement>
  ) {
    e.stopPropagation();
    e.preventDefault();
    if (hasAnnotations) {
      setPendingClearAction({ kind: 'start-crop' });
      return;
    }
    const pt = getUnclampedRelativePoint(e);
    try {
      overlayRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    freeCropDragRef.current = {
      type: 'handle',
      handle,
      startX: pt.x,
      startY: pt.y,
      orig: { ...params.crop },
    };
  }

  function handleFreeCropBoxDown(e: ReactPointerEvent<HTMLDivElement>) {
    e.stopPropagation();
    e.preventDefault();
    if (hasAnnotations) {
      setPendingClearAction({ kind: 'start-crop' });
      return;
    }
    const pt = getUnclampedRelativePoint(e);
    try {
      overlayRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    freeCropDragRef.current = {
      type: 'move',
      startX: pt.x,
      startY: pt.y,
      orig: { ...params.crop },
    };
  }

  function handleFreeCropPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = freeCropDragRef.current;
    if (!drag) return;
    e.preventDefault();
    const pt = getUnclampedRelativePoint(e);
    const dx = pt.x - drag.startX;
    const dy = pt.y - drag.startY;

    if (drag.type === 'move') {
      const nextX = Math.max(0, Math.min(1 - drag.orig.w, drag.orig.x + dx));
      const nextY = Math.max(0, Math.min(1 - drag.orig.h, drag.orig.y + dy));
      setParams((prev) => ({
        ...prev,
        crop: { ...drag.orig, x: nextX, y: nextY },
      }));
      return;
    }

    const minFracW = Math.max(0.05, Math.min(1, 60 / Math.max(60, pt.width)));
    const minFracH = Math.max(0.05, Math.min(1, 60 / Math.max(60, pt.height)));
    const { orig, handle } = drag;
    let left = orig.x;
    let top = orig.y;
    let right = orig.x + orig.w;
    let bottom = orig.y + orig.h;

    if (handle === 'nw' || handle === 'w' || handle === 'sw') {
      left = Math.max(0, Math.min(right - minFracW, orig.x + dx));
    }
    if (handle === 'ne' || handle === 'e' || handle === 'se') {
      right = Math.min(1, Math.max(left + minFracW, orig.x + orig.w + dx));
    }
    if (handle === 'nw' || handle === 'n' || handle === 'ne') {
      top = Math.max(0, Math.min(bottom - minFracH, orig.y + dy));
    }
    if (handle === 'sw' || handle === 's' || handle === 'se') {
      bottom = Math.min(1, Math.max(top + minFracH, orig.y + orig.h + dy));
    }

    setParams((prev) => ({
      ...prev,
      crop: {
        x: left,
        y: top,
        w: Math.max(minFracW, right - left),
        h: Math.max(minFracH, bottom - top),
      },
    }));
  }

  function handleFreeCropPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (!freeCropDragRef.current) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    freeCropDragRef.current = null;
  }

  // --- ANNOTATE MODE HIT TESTING & POINTER HANDLERS ---
  function hitTestAnnotations(
    px: number,
    py: number,
    boxW: number,
    boxH: number
  ): { index: number; handle?: 'start' | 'end' } | null {
    const clickX = px * boxW;
    const clickY = py * boxH;
    const handleHitPx = 22;

    // 1. Check handles of currently selected arrow first
    if (
      selectedIndex !== null &&
      annotations[selectedIndex] &&
      annotations[selectedIndex].type === 'arrow'
    ) {
      const a = annotations[selectedIndex] as ArrowAnnotation;
      if (Math.hypot(clickX - a.x1 * boxW, clickY - a.y1 * boxH) <= handleHitPx) {
        return { index: selectedIndex, handle: 'start' };
      }
      if (Math.hypot(clickX - a.x2 * boxW, clickY - a.y2 * boxH) <= handleHitPx) {
        return { index: selectedIndex, handle: 'end' };
      }
    }

    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d') ?? null;

    // 2. Check top-most annotation downwards
    for (let i = annotations.length - 1; i >= 0; i--) {
      const ann = annotations[i];
      if (ann.type === 'arrow') {
        const dist = pointToSegmentDistPx(
          clickX,
          clickY,
          ann.x1 * boxW,
          ann.y1 * boxH,
          ann.x2 * boxW,
          ann.y2 * boxH
        );
        const hitThreshold = Math.max(16, ann.width * boxW + 10);
        if (dist <= hitThreshold) {
          return { index: i };
        }
      } else if (ann.type === 'text') {
        const cx = ann.x * boxW;
        const cy = ann.y * boxH;
        const dx = clickX - cx;
        const dy = clickY - cy;
        const rad = (-ann.rotate * Math.PI) / 180;
        const localX = dx * Math.cos(rad) - dy * Math.sin(rad);
        const localY = dx * Math.sin(rad) + dy * Math.cos(rad);

        let halfW = Math.max(24, ann.text.length * ann.size * boxH * 0.32);
        let halfH = Math.max(18, ann.size * boxH * 0.7);
        if (ctx) {
          const measured = measureTextAnnotationBox(ctx, ann, boxW, boxH);
          halfW = measured.textWidth / 2 + 12;
          halfH = measured.textHeight / 2 + 10;
        }

        if (Math.abs(localX) <= halfW && Math.abs(localY) <= halfH) {
          return { index: i };
        }
      }
    }

    return null;
  }

  function syncToolbarFromAnnotation(ann: PhotoAnnotation) {
    setAnnColor(ann.color);
    if (ann.type === 'arrow') {
      setArrowThickness(
        Math.max(2, Math.min(12, Math.round(ann.width * 1000)))
      );
      setDoubleArrow(ann.double);
    } else if (ann.type === 'text') {
      setTextSizePct(
        Math.max(2, Math.min(12, Math.round(ann.size * 200) / 2))
      );
      setTextRotate(ann.rotate);
      setTextOutline(ann.outline);
    }
  }

  function handleAnnotatePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    const pt = getRelativePoint(e);

    if (PHOTO_EDITOR_V2 && pendingText) {
      e.stopPropagation();
      handleCommitPendingText();
      return;
    }

    if (tool === 'text') {
      if (annotations.length >= MAX_ANNOTATIONS_PER_PHOTO) return;
      setSelectedIndex(null);
      setPendingText({ x: pt.x, y: pt.y, text: '' });
      return;
    }

    if (tool === 'arrow') {
      if (annotations.length >= MAX_ANNOTATIONS_PER_PHOTO) return;
      setSelectedIndex(null);
      setPendingText(null);
      lastPointerRef.current = pt;
      e.currentTarget.setPointerCapture(e.pointerId);
      annDragRef.current = {
        type: 'draw-arrow',
        startX: pt.x,
        startY: pt.y,
      };
      setDraftArrow({
        type: 'arrow',
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
        color: annColor,
        width: arrowThickness / 1000,
        double: doubleArrow,
      });
      return;
    }

    // Select tool
    setPendingText(null);
    const hit = hitTestAnnotations(pt.x, pt.y, pt.width, pt.height);
    if (!hit) {
      lastTextTapRef.current = null;
      setSelectedIndex(null);
      return;
    }

    setSelectedIndex(hit.index);
    const target = annotations[hit.index];
    syncToolbarFromAnnotation(target);

    if (PHOTO_EDITOR_V2 && target.type === 'text') {
      const now = Date.now();
      const lastTap = lastTextTapRef.current;
      if (
        lastTap &&
        lastTap.index === hit.index &&
        now - lastTap.time <= 400 &&
        Math.hypot(
          (pt.x - lastTap.x) * pt.width,
          (pt.y - lastTap.y) * pt.height
        ) <= 24
      ) {
        lastTextTapRef.current = null;
        annDragRef.current = null;
        setPendingText({
          x: target.x,
          y: target.y,
          text: target.text,
          editIndex: hit.index,
        });
        return;
      }
      lastTextTapRef.current = {
        index: hit.index,
        time: now,
        x: pt.x,
        y: pt.y,
      };
    } else {
      lastTextTapRef.current = null;
    }

    lastPointerRef.current = pt;
    e.currentTarget.setPointerCapture(e.pointerId);

    if (target.type === 'arrow') {
      if (hit.handle) {
        annDragRef.current = {
          type: 'arrow-handle',
          index: hit.index,
          end: hit.handle,
          snapshotPushed: false,
        };
      } else {
        annDragRef.current = {
          type: 'move-arrow',
          index: hit.index,
          startX: pt.x,
          startY: pt.y,
          orig: { ...target },
          snapshotPushed: false,
        };
      }
    } else if (target.type === 'text') {
      annDragRef.current = {
        type: 'move-text',
        index: hit.index,
        startX: pt.x,
        startY: pt.y,
        orig: { ...target },
        snapshotPushed: false,
      };
    }
  }

  function handleAnnotatePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = annDragRef.current;
    if (!drag) return;
    const pt = getRelativePoint(e);
    lastPointerRef.current = pt;

    if (drag.type === 'draw-arrow') {
      const useStraight = PHOTO_EDITOR_V2 && (straightArrow || e.shiftKey);
      const endPt = useStraight
        ? snapArrowEndpoint45(
            drag.startX,
            drag.startY,
            pt.x,
            pt.y,
            pt.width,
            pt.height
          )
        : { x: pt.x, y: pt.y };
      setDraftArrow({
        type: 'arrow',
        x1: drag.startX,
        y1: drag.startY,
        x2: endPt.x,
        y2: endPt.y,
        color: annColor,
        width: arrowThickness / 1000,
        double: doubleArrow,
      });
      return;
    }

    if (drag.type === 'arrow-handle') {
      if (!drag.snapshotPushed) {
        pushUndoSnapshot(annotations);
        drag.snapshotPushed = true;
      }
      const useStraight = PHOTO_EDITOR_V2 && (straightArrow || e.shiftKey);
      setParams((prev) => {
        const list = prev.annotations ?? [];
        const target = list[drag.index];
        if (!target || target.type !== 'arrow') return prev;
        const fixedX = drag.end === 'start' ? target.x2 : target.x1;
        const fixedY = drag.end === 'start' ? target.y2 : target.y1;
        const nextPt = useStraight
          ? snapArrowEndpoint45(fixedX, fixedY, pt.x, pt.y, pt.width, pt.height)
          : { x: pt.x, y: pt.y };
        const updated: ArrowAnnotation =
          drag.end === 'start'
            ? { ...target, x1: nextPt.x, y1: nextPt.y }
            : { ...target, x2: nextPt.x, y2: nextPt.y };
        return {
          ...prev,
          annotations: list.map((item, idx) =>
            idx === drag.index ? updated : item
          ),
        };
      });
      return;
    }

    if (drag.type === 'move-arrow') {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      if (Math.hypot(dx, dy) < 0.002 && !drag.snapshotPushed) return;
      if (!drag.snapshotPushed) {
        pushUndoSnapshot(annotations);
        drag.snapshotPushed = true;
      }
      const minX = Math.min(drag.orig.x1, drag.orig.x2);
      const maxX = Math.max(drag.orig.x1, drag.orig.x2);
      const minY = Math.min(drag.orig.y1, drag.orig.y2);
      const maxY = Math.max(drag.orig.y1, drag.orig.y2);

      let snapDx = 0;
      let snapDy = 0;
      if (PHOTO_EDITOR_V2 && !e.altKey) {
        const ctx = canvasRef.current?.getContext('2d') ?? null;
        const { width: pw, height: ph } = previewDimsRef.current;
        const rawMoved: ArrowAnnotation = {
          ...drag.orig,
          x1: drag.orig.x1 + dx,
          y1: drag.orig.y1 + dy,
          x2: drag.orig.x2 + dx,
          y2: drag.orig.y2 + dy,
        };
        const rawBounds = getAnnotationBounds(rawMoved, ctx, pw, ph);
        const otherBounds = annotations
          .filter((_, idx) => idx !== drag.index)
          .map((ann) => getAnnotationBounds(ann, ctx, pw, ph));
        const res = computeSmartSnap(rawBounds, otherBounds, pt.width, pt.height);
        snapDx = res.snapDx;
        snapDy = res.snapDy;
        setSnapGuides(res.guides);
      } else if (PHOTO_EDITOR_V2) {
        setSnapGuides(EMPTY_SNAP_GUIDES);
      }

      const clampedDx = Math.max(-minX, Math.min(1 - maxX, dx + snapDx));
      const clampedDy = Math.max(-minY, Math.min(1 - maxY, dy + snapDy));

      setParams((prev) => {
        const list = prev.annotations ?? [];
        const target = list[drag.index];
        if (!target || target.type !== 'arrow') return prev;
        return {
          ...prev,
          annotations: list.map((item, idx) =>
            idx === drag.index
              ? {
                  ...target,
                  x1: drag.orig.x1 + clampedDx,
                  y1: drag.orig.y1 + clampedDy,
                  x2: drag.orig.x2 + clampedDx,
                  y2: drag.orig.y2 + clampedDy,
                }
              : item
          ),
        };
      });
      return;
    }

    if (drag.type === 'move-text') {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      if (Math.hypot(dx, dy) < 0.002 && !drag.snapshotPushed) return;
      if (!drag.snapshotPushed) {
        pushUndoSnapshot(annotations);
        drag.snapshotPushed = true;
      }

      let snapDx = 0;
      let snapDy = 0;
      if (PHOTO_EDITOR_V2 && !e.altKey) {
        const ctx = canvasRef.current?.getContext('2d') ?? null;
        const { width: pw, height: ph } = previewDimsRef.current;
        const rawMoved: TextAnnotation = {
          ...drag.orig,
          x: drag.orig.x + dx,
          y: drag.orig.y + dy,
        };
        const rawBounds = getAnnotationBounds(rawMoved, ctx, pw, ph);
        const otherBounds = annotations
          .filter((_, idx) => idx !== drag.index)
          .map((ann) => getAnnotationBounds(ann, ctx, pw, ph));
        const res = computeSmartSnap(rawBounds, otherBounds, pt.width, pt.height);
        snapDx = res.snapDx;
        snapDy = res.snapDy;
        setSnapGuides(res.guides);
      } else if (PHOTO_EDITOR_V2) {
        setSnapGuides(EMPTY_SNAP_GUIDES);
      }

      const nextX = clamp01(drag.orig.x + dx + snapDx);
      const nextY = clamp01(drag.orig.y + dy + snapDy);

      setParams((prev) => {
        const list = prev.annotations ?? [];
        const target = list[drag.index];
        if (!target || target.type !== 'text') return prev;
        return {
          ...prev,
          annotations: list.map((item, idx) =>
            idx === drag.index ? { ...target, x: nextX, y: nextY } : item
          ),
        };
      });
    }
  }

  function handleAnnotatePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = annDragRef.current;
    if (!drag) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    annDragRef.current = null;
    lastPointerRef.current = null;
    if (PHOTO_EDITOR_V2) {
      setSnapGuides(EMPTY_SNAP_GUIDES);
    }

    if (drag.type === 'draw-arrow' && draftArrow) {
      const dist = Math.hypot(
        draftArrow.x2 - draftArrow.x1,
        draftArrow.y2 - draftArrow.y1
      );
      if (dist >= 0.015 && annotations.length < MAX_ANNOTATIONS_PER_PHOTO) {
        const committed = { ...draftArrow };
        const newIdx = annotations.length;
        setAnnotationsWithUndo((prev) => [...prev, committed]);
        setSelectedIndex(newIdx);
      }
      setDraftArrow(null);
    }
  }

  function handleCommitPendingText() {
    if (!pendingText) return;
    const trimmed = pendingText.text.trim();
    if (PHOTO_EDITOR_V2 && pendingText.editIndex !== undefined) {
      const editIdx = pendingText.editIndex;
      if (!trimmed) {
        setPendingText(null);
        return;
      }
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === editIdx && item.type === 'text'
            ? {
                ...item,
                text: trimmed,
                color: annColor,
                size: textSizePct / 100,
                rotate: textRotate,
                outline: textOutline,
              }
            : item
        )
      );
      setSelectedIndex(editIdx);
      setPendingText(null);
      return;
    }

    if (!trimmed) {
      setPendingText(null);
      return;
    }
    if (annotations.length >= MAX_ANNOTATIONS_PER_PHOTO) {
      setPendingText(null);
      return;
    }
    const newAnn: TextAnnotation = {
      type: 'text',
      x: pendingText.x,
      y: pendingText.y,
      text: trimmed,
      color: annColor,
      size: textSizePct / 100,
      rotate: textRotate,
      outline: textOutline,
    };
    const newIdx = annotations.length;
    setAnnotationsWithUndo((prev) => [...prev, newAnn]);
    setSelectedIndex(newIdx);
    setPendingText(null);
  }

  // Update selected annotation properties live when user adjusts controls in Select mode
  function handleColorSelect(hex: string) {
    setAnnColor(hex);
    if (tool === 'select' && selectedIndex !== null && selectedAnn) {
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) => (i === idx ? { ...item, color: hex } : item))
      );
    }
  }

  function handleArrowThicknessChange(val: number) {
    setArrowThickness(val);
    if (
      tool === 'select' &&
      selectedIndex !== null &&
      selectedAnn?.type === 'arrow'
    ) {
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === idx && item.type === 'arrow'
            ? { ...item, width: val / 1000 }
            : item
        )
      );
    }
  }

  function handleDoubleArrowToggle() {
    const next = !doubleArrow;
    setDoubleArrow(next);
    if (
      tool === 'select' &&
      selectedIndex !== null &&
      selectedAnn?.type === 'arrow'
    ) {
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === idx && item.type === 'arrow' ? { ...item, double: next } : item
        )
      );
    }
  }

  function handleArrowDoubleSet(next: boolean) {
    setDoubleArrow(next);
    if (
      tool === 'select' &&
      selectedIndex !== null &&
      selectedAnn?.type === 'arrow'
    ) {
      if (selectedAnn.double === next) return;
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === idx && item.type === 'arrow' ? { ...item, double: next } : item
        )
      );
    }
  }

  function handleTextSizeChange(val: number) {
    setTextSizePct(val);
    if (
      tool === 'select' &&
      selectedIndex !== null &&
      selectedAnn?.type === 'text'
    ) {
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === idx && item.type === 'text'
            ? { ...item, size: val / 100 }
            : item
        )
      );
    }
  }

  function handleTextRotateSelect(rot: 0 | 90 | -90) {
    setTextRotate(rot);
    if (
      tool === 'select' &&
      selectedIndex !== null &&
      selectedAnn?.type === 'text'
    ) {
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === idx && item.type === 'text' ? { ...item, rotate: rot } : item
        )
      );
    }
  }

  function handleTextOutlineToggle() {
    const next = !textOutline;
    setTextOutline(next);
    if (
      tool === 'select' &&
      selectedIndex !== null &&
      selectedAnn?.type === 'text'
    ) {
      const idx = selectedIndex;
      setAnnotationsWithUndo((prev) =>
        prev.map((item, i) =>
          i === idx && item.type === 'text' ? { ...item, outline: next } : item
        )
      );
    }
  }

  // --- ROTATE / CROP WITH ANNOTATION CLEAR CONFIRMATION ---
  function applyRotateNow(delta: -90 | 90, clearAnns: boolean) {
    setParams((prev) => ({
      ...prev,
      rotate: normalizeRotation(prev.rotate + delta),
      crop: rotateCropRect(prev.crop, delta === 90 ? 'cw' : 'ccw'),
      ...(clearAnns ? { annotations: [] } : {}),
    }));
    if (clearAnns) {
      setSelectedIndex(null);
      setUndoStack([]);
    }
  }

  function applyResetCropNow(clearAnns: boolean) {
    setParams((prev) => ({
      ...prev,
      crop: { ...DEFAULT_CROP },
      ...(ENABLE_BRIGHTNESS ? { brightness: 0 } : {}),
      ...(clearAnns ? { annotations: [] } : {}),
    }));
    if (clearAnns) {
      setSelectedIndex(null);
      setUndoStack([]);
    }
  }

  function handleRotate(delta: -90 | 90) {
    if (hasAnnotations) {
      setPendingClearAction({ kind: 'rotate', delta });
      return;
    }
    applyRotateNow(delta, false);
  }

  function handleResetCrop() {
    if (hasAnnotations && isCropped) {
      setPendingClearAction({ kind: 'reset-crop' });
      return;
    }
    applyResetCropNow(false);
  }

  function handleConfirmClearAnnotations() {
    const act = pendingClearAction;
    setPendingClearAction(null);
    if (!act) return;

    if (act.kind === 'rotate') {
      applyRotateNow(act.delta, true);
    } else if (act.kind === 'reset-crop') {
      applyResetCropNow(true);
    } else if (act.kind === 'start-crop') {
      setParams((prev) => ({ ...prev, annotations: [] }));
      setSelectedIndex(null);
      setUndoStack([]);
    }
  }

  function handleSaveClick() {
    if (saving) return;
    let paramsToSave = params;
    if (PHOTO_EDITOR_V2 && pendingText) {
      const trimmed = pendingText.text.trim();
      if (trimmed) {
        const current = params.annotations ?? [];
        if (pendingText.editIndex !== undefined) {
          const editIdx = pendingText.editIndex;
          paramsToSave = {
            ...params,
            annotations: current.map((item, i) =>
              i === editIdx && item.type === 'text'
                ? {
                    ...item,
                    text: trimmed,
                    color: annColor,
                    size: textSizePct / 100,
                    rotate: textRotate,
                    outline: textOutline,
                  }
                : item
            ),
          };
        } else if (current.length < MAX_ANNOTATIONS_PER_PHOTO) {
          paramsToSave = {
            ...params,
            annotations: [
              ...current,
              {
                type: 'text',
                x: pendingText.x,
                y: pendingText.y,
                text: trimmed,
                color: annColor,
                size: textSizePct / 100,
                rotate: textRotate,
                outline: textOutline,
              },
            ],
          };
        }
      }
      setPendingText(null);
    }
    setSaving(true);
    requestAnimationFrame(() => {
      onSave(normalizePhotoParams(paramsToSave));
    });
  }

  const showArrowControls =
    tool === 'arrow' ||
    (tool === 'select' && selectedAnn?.type === 'arrow');
  const showTextControls =
    tool === 'text' || (tool === 'select' && selectedAnn?.type === 'text');
  const showColorControls =
    tool === 'arrow' ||
    tool === 'text' ||
    (tool === 'select' && selectedAnn !== null);
  const atAnnotationLimit = annotations.length >= MAX_ANNOTATIONS_PER_PHOTO;

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-gray-950 text-white"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      {/* Top header */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-gray-800 bg-[#00227A] px-3 sm:px-4">
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="min-h-[40px] rounded-lg px-3 py-1.5 text-sm font-medium text-white/90 hover:bg-white/10 disabled:opacity-50 whitespace-nowrap"
        >
          Cancel
        </button>

        {ENABLE_ANNOTATIONS ? (
          <div
            role="tablist"
            aria-label="Photo editor mode"
            className="inline-grid grid-cols-2 rounded-lg bg-white/15 p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'adjust'}
              onClick={() => {
                if (PHOTO_EDITOR_V2 && pendingText) {
                  handleCommitPendingText();
                } else {
                  setPendingText(null);
                }
                setEditorMode('adjust');
                setDraftArrow(null);
                if (PHOTO_EDITOR_V2) setSnapGuides(EMPTY_SNAP_GUIDES);
              }}
              className={`min-h-[34px] rounded-md px-3 py-1 text-sm font-semibold transition-colors whitespace-nowrap ${
                activeMode === 'adjust'
                  ? 'bg-white text-[#00227A] shadow-xs'
                  : 'text-white/85 hover:text-white'
              }`}
            >
              Adjust
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'annotate'}
              onClick={() => {
                setEditorMode('annotate');
                setSelectedIndex(null);
              }}
              className={`min-h-[34px] rounded-md px-3 py-1 text-sm font-semibold transition-colors whitespace-nowrap ${
                activeMode === 'annotate'
                  ? 'bg-white text-[#00227A] shadow-xs'
                  : 'text-white/85 hover:text-white'
              }`}
            >
              Annotate
            </button>
          </div>
        ) : (
          <h2 className="truncate text-base font-semibold text-white">{title}</h2>
        )}

        <button
          type="button"
          onClick={handleSaveClick}
          disabled={saving}
          className="min-h-[40px] rounded-lg bg-white px-4 py-1.5 text-sm font-semibold text-[#00227A] hover:bg-gray-100 disabled:opacity-60 whitespace-nowrap"
        >
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>

      {/* Main editor workspace (V2: fixed left panel on >=700px / reserved bottom panel on <700px) */}
      <div
        className={
          PHOTO_EDITOR_V2
            ? 'flex min-h-0 flex-1 flex-col min-[700px]:flex-row'
            : 'contents'
        }
      >
      {/* Canvas preview area */}
      <div
        ref={stageRef}
        onPointerDown={(e) => {
          if (PHOTO_EDITOR_V2 && activeMode === 'annotate' && pendingText) {
            if (textBoxRef.current && !textBoxRef.current.contains(e.target as Node)) {
              handleCommitPendingText();
            }
          }
        }}
        className={`relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden bg-gray-950 ${
          PHOTO_EDITOR_V2
            ? 'order-1 min-[700px]:order-2'
            : ENABLE_BRIGHTNESS
              ? 'min-h-[40dvh]'
              : ''
        } ${ENABLE_FREE_CROP ? 'p-4 sm:p-6' : 'p-3 sm:p-5'}`}
      >
        <div
          className="relative inline-flex max-h-full max-w-full items-center justify-center select-none"
          style={
            ENABLE_FREE_CROP && fittedBox
              ? { width: `${fittedBox.w}px`, height: `${fittedBox.h}px` }
              : undefined
          }
        >
          <canvas
            ref={canvasRef}
            className={
              ENABLE_FREE_CROP
                ? 'block h-full w-full rounded'
                : 'block max-h-[48dvh] max-w-full rounded object-contain sm:max-h-[56dvh]'
            }
          />

          {/* Interactive overlay aligned strictly to canvas bounds */}
          {activeMode === 'adjust' ? (
            ENABLE_FREE_CROP ? (
              <div
                ref={overlayRef}
                onPointerMove={handleFreeCropPointerMove}
                onPointerUp={handleFreeCropPointerUp}
                onPointerCancel={handleFreeCropPointerUp}
                className="absolute inset-0 touch-none select-none"
              >
                {/* Outside crop frame dimmed with 55% black */}
                {isCropped && (
                  <>
                    <div
                      className="pointer-events-none absolute left-0 right-0 top-0 bg-black/55"
                      style={{ height: `${params.crop.y * 100}%` }}
                    />
                    <div
                      className="pointer-events-none absolute left-0 right-0 bottom-0 bg-black/55"
                      style={{
                        height: `${Math.max(0, (1 - params.crop.y - params.crop.h) * 100)}%`,
                      }}
                    />
                    <div
                      className="pointer-events-none absolute left-0 bg-black/55"
                      style={{
                        top: `${params.crop.y * 100}%`,
                        height: `${params.crop.h * 100}%`,
                        width: `${params.crop.x * 100}%`,
                      }}
                    />
                    <div
                      className="pointer-events-none absolute right-0 bg-black/55"
                      style={{
                        top: `${params.crop.y * 100}%`,
                        height: `${params.crop.h * 100}%`,
                        width: `${Math.max(0, (1 - params.crop.x - params.crop.w) * 100)}%`,
                      }}
                    />
                  </>
                )}

                {/* Draggable crop frame */}
                <div
                  onPointerDown={handleFreeCropBoxDown}
                  className={`absolute border-2 cursor-move touch-none ${
                    isCropped ? 'border-white' : 'border-white/75 border-dashed'
                  }`}
                  style={{
                    left: `${params.crop.x * 100}%`,
                    top: `${params.crop.y * 100}%`,
                    width: `${params.crop.w * 100}%`,
                    height: `${params.crop.h * 100}%`,
                  }}
                >
                  {isCropped && (
                    <>
                      <div className="pointer-events-none absolute left-1/3 top-0 bottom-0 w-px bg-white/35" />
                      <div className="pointer-events-none absolute left-2/3 top-0 bottom-0 w-px bg-white/35" />
                      <div className="pointer-events-none absolute top-1/3 left-0 right-0 h-px bg-white/35" />
                      <div className="pointer-events-none absolute top-2/3 left-0 right-0 h-px bg-white/35" />
                    </>
                  )}

                  {/* 4 Corner Handles (44x44px invisible touch areas, navy #1F3A8A squares with white border) */}
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('nw', e)}
                    aria-label="Resize top-left corner"
                    className="absolute left-0 top-0 z-10 flex h-[44px] w-[44px] -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('ne', e)}
                    aria-label="Resize top-right corner"
                    className="absolute right-0 top-0 z-10 flex h-[44px] w-[44px] translate-x-1/2 -translate-y-1/2 cursor-nesw-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('sw', e)}
                    aria-label="Resize bottom-left corner"
                    className="absolute left-0 bottom-0 z-10 flex h-[44px] w-[44px] -translate-x-1/2 translate-y-1/2 cursor-nesw-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('se', e)}
                    aria-label="Resize bottom-right corner"
                    className="absolute right-0 bottom-0 z-10 flex h-[44px] w-[44px] translate-x-1/2 translate-y-1/2 cursor-nwse-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>

                  {/* 4 Edge Middle Handles (44x44px invisible touch areas, navy #1F3A8A squares with white border) */}
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('n', e)}
                    aria-label="Resize top edge"
                    className="absolute left-1/2 top-0 z-10 flex h-[44px] w-[44px] -translate-x-1/2 -translate-y-1/2 cursor-ns-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('s', e)}
                    aria-label="Resize bottom edge"
                    className="absolute left-1/2 bottom-0 z-10 flex h-[44px] w-[44px] -translate-x-1/2 translate-y-1/2 cursor-ns-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('w', e)}
                    aria-label="Resize left edge"
                    className="absolute left-0 top-1/2 z-10 flex h-[44px] w-[44px] -translate-x-1/2 -translate-y-1/2 cursor-ew-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                  <div
                    onPointerDown={(e) => handleFreeCropHandleDown('e', e)}
                    aria-label="Resize right edge"
                    className="absolute right-0 top-1/2 z-10 flex h-[44px] w-[44px] translate-x-1/2 -translate-y-1/2 cursor-ew-resize items-center justify-center touch-none"
                  >
                    <span className="pointer-events-none h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#1F3A8A] shadow-sm" />
                  </div>
                </div>
              </div>
            ) : (
              <div
                ref={overlayRef}
                onPointerDown={handleAdjustPointerDown}
                onPointerMove={handleAdjustPointerMove}
                onPointerUp={handleAdjustPointerUp}
                onPointerCancel={handleAdjustPointerUp}
                className="absolute inset-0 cursor-crosshair touch-none"
              >
                {isCropped && (
                  <>
                    <div
                      className="pointer-events-none absolute left-0 right-0 top-0 bg-black/55"
                      style={{ height: `${params.crop.y * 100}%` }}
                    />
                    <div
                      className="pointer-events-none absolute left-0 right-0 bottom-0 bg-black/55"
                      style={{
                        height: `${Math.max(0, (1 - params.crop.y - params.crop.h) * 100)}%`,
                      }}
                    />
                    <div
                      className="pointer-events-none absolute left-0 bg-black/55"
                      style={{
                        top: `${params.crop.y * 100}%`,
                        height: `${params.crop.h * 100}%`,
                        width: `${params.crop.x * 100}%`,
                      }}
                    />
                    <div
                      className="pointer-events-none absolute right-0 bg-black/55"
                      style={{
                        top: `${params.crop.y * 100}%`,
                        height: `${params.crop.h * 100}%`,
                        width: `${Math.max(0, (1 - params.crop.x - params.crop.w) * 100)}%`,
                      }}
                    />
                  </>
                )}

                <div
                  className={`pointer-events-none absolute border-2 ${
                    isCropped ? 'border-white' : 'border-white/50 border-dashed'
                  }`}
                  style={{
                    left: `${params.crop.x * 100}%`,
                    top: `${params.crop.y * 100}%`,
                    width: `${params.crop.w * 100}%`,
                    height: `${params.crop.h * 100}%`,
                  }}
                >
                  {isCropped && (
                    <>
                      <div className="absolute left-1/3 top-0 bottom-0 w-px bg-white/35" />
                      <div className="absolute left-2/3 top-0 bottom-0 w-px bg-white/35" />
                      <div className="absolute top-1/3 left-0 right-0 h-px bg-white/35" />
                      <div className="absolute top-2/3 left-0 right-0 h-px bg-white/35" />
                    </>
                  )}

                  <span className="absolute -left-1.5 -top-1.5 h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#00227A]" />
                  <span className="absolute -right-1.5 -top-1.5 h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#00227A]" />
                  <span className="absolute -left-1.5 -bottom-1.5 h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#00227A]" />
                  <span className="absolute -right-1.5 -bottom-1.5 h-3.5 w-3.5 rounded-xs border-2 border-white bg-[#00227A]" />
                </div>
              </div>
            )
          ) : (
            <div
              ref={overlayRef}
              onPointerDown={handleAnnotatePointerDown}
              onPointerMove={handleAnnotatePointerMove}
              onPointerUp={handleAnnotatePointerUp}
              onPointerCancel={handleAnnotatePointerUp}
              className={`absolute inset-0 touch-none ${
                tool === 'arrow'
                  ? 'cursor-crosshair'
                  : tool === 'text'
                    ? 'cursor-text'
                    : 'cursor-pointer'
              }`}
            />
          )}

          {/* V2 Smart Alignment Guide Lines (editor overlay only, never rendered to canvas/saved JPEG) */}
          {PHOTO_EDITOR_V2 && activeMode === 'annotate' && (
            <>
              {snapGuides.x.map((gx, i) => (
                <div
                  key={`vg-${i}`}
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-[#FF2EC4] shadow-[0_0_2px_rgba(0,0,0,0.65)]"
                  style={{ left: `${gx * 100}%` }}
                />
              ))}
              {snapGuides.y.map((gy, i) => (
                <div
                  key={`hg-${i}`}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-0 right-0 z-10 h-px bg-[#FF2EC4] shadow-[0_0_2px_rgba(0,0,0,0.65)]"
                  style={{ top: `${gy * 100}%` }}
                />
              ))}
            </>
          )}
        </div>

        {/* Inline text entry box when user taps canvas in Text tool (or edits text in V2) */}
        {activeMode === 'annotate' && pendingText && (
          <div
            ref={textBoxRef}
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute bottom-3 left-3 right-3 z-20 mx-auto max-w-md rounded-xl border border-gray-700 bg-gray-900/95 p-2.5 shadow-xl backdrop-blur-sm"
          >
            {PHOTO_EDITOR_V2 ? (
              <div className="space-y-1.5">
                <div className="flex items-end gap-2">
                  <textarea
                    {...(DISABLE_FIELD_MEMORY ? getForgetfulInputAttrs('ann_txt') : {})}
                    ref={textAreaRef}
                    rows={1}
                    value={pendingText.text}
                    onChange={(e) =>
                      setPendingText((prev) =>
                        prev ? { ...prev, text: e.target.value } : null
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setPendingText(null);
                      }
                    }}
                    placeholder="Type label text..."
                    className="min-w-0 flex-1 min-h-[42px] max-h-[200px] resize-none overflow-y-auto rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-base leading-snug text-white placeholder:text-gray-400 focus:border-blue-400 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setPendingText(null)}
                    className="min-h-[42px] shrink-0 rounded-lg bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-300 hover:bg-gray-700"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleCommitPendingText}
                    disabled={!pendingText.text.trim()}
                    className="min-h-[42px] shrink-0 rounded-lg bg-[#1F3A8A] px-3.5 py-1.5 text-sm font-semibold text-white hover:bg-[#1a3175] disabled:opacity-50"
                  >
                    Done
                  </button>
                </div>
                <p className="text-[11px] text-gray-400">
                  Enter for new line · Esc to cancel
                </p>
              </div>
            ) : DISABLE_FIELD_MEMORY ? (
              <div className="flex items-center gap-2">
                <input
                  {...getForgetfulInputAttrs('ann_txt')}
                  ref={textInputRef}
                  type="text"
                  value={pendingText.text}
                  onChange={(e) =>
                    setPendingText((prev) =>
                      prev ? { ...prev, text: e.target.value } : null
                    )
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleCommitPendingText();
                    }
                  }}
                  placeholder="Type label text..."
                  className="min-w-0 flex-1 min-h-[42px] rounded-lg border border-gray-600 bg-gray-800 px-3 py-1.5 text-base text-white placeholder:text-gray-400 focus:border-blue-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setPendingText(null)}
                  className="min-h-[42px] rounded-lg bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-300 hover:bg-gray-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCommitPendingText}
                  disabled={!pendingText.text.trim()}
                  className="min-h-[42px] rounded-lg bg-[#00227A] px-3.5 py-1.5 text-sm font-semibold text-white hover:bg-[#0a35a3] disabled:opacity-50"
                >
                  Add
                </button>
              </div>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleCommitPendingText();
                }}
                className="flex items-center gap-2"
              >
                <input
                  ref={textInputRef}
                  type="text"
                  value={pendingText.text}
                  onChange={(e) =>
                    setPendingText((prev) =>
                      prev ? { ...prev, text: e.target.value } : null
                    )
                  }
                  placeholder="Type label text..."
                  className="min-w-0 flex-1 min-h-[42px] rounded-lg border border-gray-600 bg-gray-800 px-3 py-1.5 text-base text-white placeholder:text-gray-400 focus:border-blue-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setPendingText(null)}
                  className="min-h-[42px] rounded-lg bg-gray-800 px-3 py-1.5 text-sm font-medium text-gray-300 hover:bg-gray-700"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!pendingText.text.trim()}
                  className="min-h-[42px] rounded-lg bg-[#00227A] px-3.5 py-1.5 text-sm font-semibold text-white hover:bg-[#0a35a3] disabled:opacity-50"
                >
                  Add
                </button>
              </form>
            )}
          </div>
        )}
      </div>

      {/* Controls Drawer (V2: fixed 280px left panel on >=700px, reserved-height bottom panel on <700px) */}
      <aside
        ref={panelRef}
        className={
          PHOTO_EDITOR_V2
            ? `order-2 min-[700px]:order-1 shrink-0 flex flex-col overflow-hidden h-[min(228px,36dvh)] min-[700px]:h-full min-[700px]:w-[280px] ${
                panelCollapsed
                  ? 'bg-gray-950'
                  : 'border-t border-gray-800 min-[700px]:border-t-0 min-[700px]:border-r bg-gray-900/95 backdrop-blur-md'
              }`
            : `shrink-0 border-t border-gray-800 bg-gray-900 px-4 py-3.5 ${
                ENABLE_BRIGHTNESS
                  ? 'max-h-[calc(60dvh-3.5rem)] overflow-y-auto overscroll-contain'
                  : ''
              }`
        }
      >
        {PHOTO_EDITOR_V2 && (
          <div
            className={`flex h-10 shrink-0 items-center justify-between px-3.5 ${
              panelCollapsed ? '' : 'border-b border-gray-800/80'
            }`}
          >
            <span className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">
              {panelCollapsed
                ? ''
                : activeMode === 'adjust'
                  ? 'Adjust tools'
                  : 'Annotate tools'}
            </span>
            <button
              type="button"
              onClick={() => setPanelCollapsed((prev) => !prev)}
              aria-expanded={!panelCollapsed}
              className="inline-flex items-center gap-1.5 rounded-full border border-gray-700 bg-gray-800/90 px-2.5 py-1 text-xs font-medium text-gray-200 hover:bg-gray-700"
            >
              {panelCollapsed ? (
                <>
                  <PanelLeftOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Show tools</span>
                </>
              ) : (
                <>
                  <PanelLeftClose className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Hide</span>
                </>
              )}
            </button>
          </div>
        )}

        {(!PHOTO_EDITOR_V2 || !panelCollapsed) && (
          <div
            className={
              PHOTO_EDITOR_V2
                ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3.5'
                : ''
            }
          >
        {activeMode === 'adjust' ? (
          <div className={PHOTO_EDITOR_V2 ? 'space-y-4' : 'mx-auto max-w-xl space-y-4'}>
            {/* Rotate & Crop Reset buttons */}
            <div
              className={
                PHOTO_EDITOR_V2
                  ? 'space-y-2'
                  : 'flex flex-wrap items-center justify-between gap-2'
              }
            >
              <div
                className={
                  PHOTO_EDITOR_V2
                    ? 'grid grid-cols-2 gap-2'
                    : 'flex items-center gap-2'
                }
              >
                <button
                  type="button"
                  onClick={() => handleRotate(-90)}
                  className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg bg-gray-800 py-2 font-medium text-white hover:bg-gray-700 active:bg-gray-600 ${
                    PHOTO_EDITOR_V2 ? 'px-2 text-xs' : 'px-3 text-sm'
                  }`}
                >
                  <RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Rotate left</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleRotate(90)}
                  className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg bg-gray-800 py-2 font-medium text-white hover:bg-gray-700 active:bg-gray-600 ${
                    PHOTO_EDITOR_V2 ? 'px-2 text-xs' : 'px-3 text-sm'
                  }`}
                >
                  <RotateCw className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Rotate right</span>
                </button>
              </div>

              <div className="flex items-center justify-between gap-2">
                <span
                  className={`items-center gap-1 text-xs text-gray-400 ${
                    PHOTO_EDITOR_V2 ? 'inline-flex' : 'hidden sm:inline-flex'
                  }`}
                >
                  <Crop className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {ENABLE_FREE_CROP
                    ? 'Drag corners to crop'
                    : 'Drag image to crop'}
                </span>
                <button
                  type="button"
                  onClick={handleResetCrop}
                  disabled={!canReset}
                  className="flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-2 text-xs sm:text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-40"
                >
                  <Undo2 className="h-4 w-4" aria-hidden="true" />
                  <span>Reset</span>
                </button>
              </div>
            </div>

            {/* Brightness slider -100 to +100 */}
            {ENABLE_BRIGHTNESS && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-sm">
                  <label htmlFor="editor-brightness" className="font-medium text-gray-200">
                    Brightness
                  </label>
                  <span className="font-medium text-gray-300 tabular-nums">
                    {currentBrightness}
                  </span>
                </div>
                <input
                  id="editor-brightness"
                  type="range"
                  min={-100}
                  max={100}
                  step={1}
                  value={currentBrightness}
                  onChange={(e) =>
                    setParams((prev) => ({
                      ...prev,
                      brightness: Number(e.target.value),
                    }))
                  }
                  className="h-2 w-full cursor-pointer accent-blue-400"
                />
              </div>
            )}

            {/* Sharpness slider 0 to 100 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-sm">
                <label htmlFor="editor-sharpness" className="font-medium text-gray-200">
                  Sharpness
                </label>
                <span className="font-medium text-gray-300 tabular-nums">
                  {params.sharpness}
                </span>
              </div>
              <input
                id="editor-sharpness"
                type="range"
                min={0}
                max={100}
                step={1}
                value={params.sharpness}
                onChange={(e) =>
                  setParams((prev) => ({
                    ...prev,
                    sharpness: Number(e.target.value),
                  }))
                }
                className="h-2 w-full cursor-pointer accent-blue-400"
              />
            </div>

            {/* Temperature slider -100 to +100 */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-sm">
                <label htmlFor="editor-temperature" className="font-medium text-gray-200">
                  Temperature
                </label>
                <span className="font-medium text-gray-300 tabular-nums">
                  {params.temperature > 0
                    ? `+${params.temperature} (Warm)`
                    : params.temperature < 0
                      ? `${params.temperature} (Cool)`
                      : '0'}
                </span>
              </div>
              <input
                id="editor-temperature"
                type="range"
                min={-100}
                max={100}
                step={1}
                value={params.temperature}
                onChange={(e) =>
                  setParams((prev) => ({
                    ...prev,
                    temperature: Number(e.target.value),
                  }))
                }
                className="h-2 w-full cursor-pointer accent-amber-400"
              />
              <p className="pt-1 text-xs text-gray-400">
                {ENABLE_ANNOTATIONS
                  ? 'Edited copy only. The original is kept. Arrows and text are added to the edited copy only.'
                  : 'Edited copy only. The original is kept.'}
              </p>
            </div>
          </div>
        ) : (
          <div className={PHOTO_EDITOR_V2 ? 'space-y-3' : 'mx-auto max-w-xl space-y-3'}>
            {/* Tool selector row + Undo / Delete */}
            <div
              className={
                PHOTO_EDITOR_V2
                  ? 'space-y-2'
                  : 'flex flex-wrap items-center justify-between gap-2'
              }
            >
              <div
                className={
                  PHOTO_EDITOR_V2
                    ? 'grid grid-cols-3 gap-1.5'
                    : 'flex items-center gap-1.5'
                }
              >
                <button
                  type="button"
                  onClick={() => {
                    if (PHOTO_EDITOR_V2 && pendingText) {
                      handleCommitPendingText();
                    } else {
                      setPendingText(null);
                    }
                    setTool('select');
                  }}
                  className={`flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors whitespace-nowrap ${
                    tool === 'select'
                      ? PHOTO_EDITOR_V2
                        ? 'bg-[#1F3A8A] text-white'
                        : 'bg-[#00227A] text-white'
                      : 'bg-gray-800 text-gray-200 hover:bg-gray-700'
                  }`}
                >
                  <MousePointer2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Select</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (PHOTO_EDITOR_V2 && pendingText) {
                      handleCommitPendingText();
                    } else {
                      setPendingText(null);
                    }
                    setTool('arrow');
                  }}
                  disabled={atAnnotationLimit}
                  className={`flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors disabled:opacity-45 whitespace-nowrap ${
                    tool === 'arrow'
                      ? PHOTO_EDITOR_V2
                        ? 'bg-[#1F3A8A] text-white'
                        : 'bg-[#00227A] text-white'
                      : 'bg-gray-800 text-gray-200 hover:bg-gray-700'
                  }`}
                >
                  <ArrowUpRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Arrow</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTool('text');
                    setSelectedIndex(null);
                  }}
                  disabled={atAnnotationLimit}
                  className={`flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors disabled:opacity-45 whitespace-nowrap ${
                    tool === 'text'
                      ? PHOTO_EDITOR_V2
                        ? 'bg-[#1F3A8A] text-white'
                        : 'bg-[#00227A] text-white'
                      : 'bg-gray-800 text-gray-200 hover:bg-gray-700'
                  }`}
                >
                  <Type className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Text</span>
                </button>
              </div>

              {/* V2 Straight 45° lock toggle near the Arrow tool (for touch screens / no keyboard) */}
              {PHOTO_EDITOR_V2 && showArrowControls && (
                <button
                  type="button"
                  aria-pressed={straightArrow}
                  onClick={() => setStraightArrow((prev) => !prev)}
                  className={`flex w-full min-h-[36px] items-center justify-between rounded-lg border px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                    straightArrow
                      ? 'border-blue-400 bg-[#1F3A8A] text-white'
                      : 'border-gray-700 bg-gray-800 text-gray-200 hover:bg-gray-700'
                  }`}
                >
                  <span>Straight (45° / Shift)</span>
                  <span className="text-[11px] font-semibold">
                    {straightArrow ? 'ON' : 'OFF'}
                  </span>
                </button>
              )}

              <div
                className={
                  PHOTO_EDITOR_V2
                    ? 'flex flex-wrap items-center gap-1.5'
                    : 'flex items-center gap-1.5'
                }
              >
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={undoStack.length === 0}
                  className={`flex min-h-[40px] items-center justify-center gap-1 rounded-lg bg-gray-800 py-1.5 font-medium text-white hover:bg-gray-700 disabled:opacity-40 whitespace-nowrap ${
                    PHOTO_EDITOR_V2 ? 'flex-1 px-2.5 text-xs' : 'px-3 text-sm'
                  }`}
                >
                  <Undo2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Undo</span>
                </button>
                {EDITOR_COPY_PASTE && (
                  <button
                    type="button"
                    onClick={handleDuplicateSelected}
                    disabled={selectedIndex === null || atAnnotationLimit}
                    className={`flex min-h-[40px] items-center justify-center gap-1 rounded-lg bg-gray-800 py-1.5 font-medium text-white hover:bg-gray-700 disabled:opacity-40 whitespace-nowrap ${
                      PHOTO_EDITOR_V2 ? 'flex-1 px-2.5 text-xs' : 'px-3 text-sm'
                    }`}
                  >
                    <Copy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Duplicate</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleDeleteSelected}
                  disabled={selectedIndex === null}
                  className={`flex min-h-[40px] items-center justify-center gap-1 rounded-full bg-[#ff3b30] py-1.5 font-medium text-white hover:bg-[#e0352b] disabled:opacity-40 whitespace-nowrap ${
                    PHOTO_EDITOR_V2
                      ? 'flex-1 px-2.5 text-xs'
                      : 'px-3.5 text-[13px]'
                  }`}
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Delete</span>
                </button>
              </div>
            </div>

            {/* Helper hint + counter */}
            <div className="flex items-center justify-between text-xs text-gray-400">
              <span>
                {atAnnotationLimit
                  ? `Maximum ${MAX_ANNOTATIONS_PER_PHOTO} annotations reached.`
                  : tool === 'select'
                    ? selectedAnn
                      ? selectedAnn.type === 'arrow'
                        ? 'Drag arrow to move or drag round end handles.'
                        : PHOTO_EDITOR_V2
                          ? 'Drag to move, double-tap to edit text.'
                          : 'Drag label to move or adjust below.'
                      : 'Tap an annotation to select and move it.'
                    : tool === 'arrow'
                      ? PHOTO_EDITOR_V2
                        ? 'Drag from start to end. Hold Shift for 45°.'
                        : 'Drag on the photo from start to end.'
                      : 'Tap on the photo to place text.'}
              </span>
              <span className="tabular-nums shrink-0 ml-2">
                {annotations.length}/{MAX_ANNOTATIONS_PER_PHOTO}
              </span>
            </div>

            {/* Color chips row */}
            {showColorControls && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-gray-300">Color</span>
                  <div className="flex items-center gap-2">
                    {ANNOTATION_COLORS.map((c) => {
                      const active = annColor.toLowerCase() === c.hex.toLowerCase();
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => handleColorSelect(c.hex)}
                          aria-label={c.label}
                          title={c.label}
                          className={`h-8 w-8 rounded-full border-2 transition-transform ${
                            active
                              ? 'scale-110 border-blue-400 ring-2 ring-blue-400/50'
                              : 'border-gray-500 hover:scale-105'
                          }`}
                          style={{ backgroundColor: c.hex }}
                        />
                      );
                    })}
                  </div>
                </div>

                {/* Arrow: Both ends / One end choice (or legacy Double arrow toggle when ARROW_DEFAULT_BOTH is false) */}
                {showArrowControls &&
                  (ARROW_DEFAULT_BOTH ? (
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-xs font-medium text-gray-300 shrink-0">
                        Heads
                      </span>
                      <div
                        role="group"
                        aria-label="Arrowhead ends"
                        className="inline-grid grid-cols-2 rounded-lg border border-gray-700 bg-gray-800 p-0.5"
                      >
                        <button
                          type="button"
                          aria-pressed={doubleArrow}
                          onClick={() => handleArrowDoubleSet(true)}
                          className={`min-h-[32px] rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                            doubleArrow
                              ? 'bg-[#1F3A8A] text-white'
                              : 'text-gray-300 hover:text-white'
                          }`}
                        >
                          Both ends
                        </button>
                        <button
                          type="button"
                          aria-pressed={!doubleArrow}
                          onClick={() => handleArrowDoubleSet(false)}
                          className={`min-h-[32px] rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                            !doubleArrow
                              ? 'bg-[#1F3A8A] text-white'
                              : 'text-gray-300 hover:text-white'
                          }`}
                        >
                          One end
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="switch"
                      aria-checked={doubleArrow}
                      onClick={handleDoubleArrowToggle}
                      className={`flex min-h-[36px] items-center gap-2 rounded-lg border px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                        doubleArrow
                          ? 'border-blue-400 bg-[#00227A] text-white'
                          : 'border-gray-700 bg-gray-800 text-gray-200 hover:bg-gray-700'
                      }`}
                    >
                      <span>Double arrow</span>
                      <span className="text-[11px] font-semibold">
                        {doubleArrow ? 'ON' : 'OFF'}
                      </span>
                    </button>
                  ))}

                {/* Text: Outline toggle */}
                {showTextControls && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={textOutline}
                    onClick={handleTextOutlineToggle}
                    className={`flex min-h-[36px] items-center gap-2 rounded-lg border px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                      textOutline
                        ? 'border-blue-400 bg-[#00227A] text-white'
                        : 'border-gray-700 bg-gray-800 text-gray-200 hover:bg-gray-700'
                    }`}
                  >
                    <span>Outline</span>
                    <span className="text-[11px] font-semibold">
                      {textOutline ? 'ON' : 'OFF'}
                    </span>
                  </button>
                )}
              </div>
            )}

            {/* Arrow thickness slider (2 to 12, default 5) */}
            {showArrowControls && (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="ann-thickness" className="font-medium text-gray-300">
                    Thickness
                  </label>
                  <span className="font-medium text-gray-300 tabular-nums">
                    {arrowThickness}
                  </span>
                </div>
                <input
                  id="ann-thickness"
                  type="range"
                  min={2}
                  max={12}
                  step={1}
                  value={arrowThickness}
                  onChange={(e) =>
                    handleArrowThicknessChange(Number(e.target.value))
                  }
                  className="h-2 w-full cursor-pointer accent-blue-400"
                />
              </div>
            )}

            {/* Text size slider + rotation buttons (0, 90, -90) */}
            {showTextControls && (
              <div
                className={
                  PHOTO_EDITOR_V2
                    ? 'grid grid-cols-1 gap-3'
                    : 'grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto] sm:items-center'
                }
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <label htmlFor="ann-text-size" className="font-medium text-gray-300">
                      Text size
                    </label>
                    <span className="font-medium text-gray-300 tabular-nums">
                      {textSizePct.toFixed(1)}%
                    </span>
                  </div>
                  <input
                    id="ann-text-size"
                    type="range"
                    min={2}
                    max={12}
                    step={0.5}
                    value={textSizePct}
                    onChange={(e) => handleTextSizeChange(Number(e.target.value))}
                    className="h-2 w-full cursor-pointer accent-blue-400"
                  />
                </div>

                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-xs font-medium text-gray-300 mr-1">
                    Rotate
                  </span>
                  <div className="flex items-center gap-1.5">
                    {([0, 90, -90] as const).map((deg) => (
                      <button
                        key={deg}
                        type="button"
                        onClick={() => handleTextRotateSelect(deg)}
                        className={`min-h-[36px] min-w-[44px] rounded-lg px-2.5 py-1 text-xs font-semibold tabular-nums transition-colors ${
                          textRotate === deg
                            ? PHOTO_EDITOR_V2
                              ? 'bg-[#1F3A8A] text-white'
                              : 'bg-[#00227A] text-white'
                            : 'bg-gray-800 text-gray-200 hover:bg-gray-700'
                        }`}
                      >
                        {deg}°
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
          </div>
        )}
      </aside>
      </div>

      {/* Confirmation dialog before rotating/cropping clears annotations */}
      <ConfirmDialog
        open={pendingClearAction !== null}
        title="Remove annotations?"
        message="Annotations will be removed. Continue?"
        confirmLabel="Yes"
        confirmVariant="danger"
        onConfirm={handleConfirmClearAnnotations}
        onCancel={() => setPendingClearAction(null)}
      />
    </div>
  );
}
