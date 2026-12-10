import {
  estimateBase64ByteSize,
  loadImageFromDataUrl,
  loadImageFromFile,
} from './imageProcessing';

export type ZoomShape = 'rounded' | 'circle';

export interface CompositeColorOption {
  id: 'red' | 'yellow' | 'black';
  label: string;
  hex: string;
  badgeText: string;
}

export const COMPOSITE_COLORS: CompositeColorOption[] = [
  { id: 'red', label: 'Red', hex: '#D92D20', badgeText: '#FFFFFF' },
  { id: 'yellow', label: 'Yellow', hex: '#FFC107', badgeText: '#111827' },
  { id: 'black', label: 'Black', hex: '#000000', badgeText: '#FFFFFF' },
];

export const COMPOSITE_SOURCE_MAX_SIDE = 1600;
export const COMPOSITE_CANVAS_WIDTH = 1800;
export const COMPOSITE_MARGIN = 20;
export const COMPOSITE_GAP = 20;
export const COMPOSITE_BUBBLE_RADIUS = 16;
export const COMPOSITE_CIRCLE_MIN_PCT = 0.06;
export const COMPOSITE_CIRCLE_MAX_PCT = 0.4;
export const COMPOSITE_CIRCLE_DEFAULT_PCT = 0.16;
export const COMPOSITE_MAX_BYTES = 2 * 1024 * 1024;

export interface CompositeSourcePhoto {
  id: string;
  image: HTMLImageElement;
  objectUrl: string;
  width: number;
  height: number;
  fileName: string;
}

export interface CompositeCircle {
  /** Paired zoom slot number: 1, 2, or 3 */
  num: 1 | 2 | 3;
  /** Center X as fraction [0..1] of the After photo width */
  cx: number;
  /** Center Y as fraction [0..1] of the After photo height */
  cy: number;
  /** Circle diameter as fraction [0.06..0.40] of the After photo width */
  diameterPct: number;
}

export interface LayoutRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ActiveBubbleLayout {
  circle: CompositeCircle;
  zoomPhoto: CompositeSourcePhoto;
  bubbleRect: LayoutRect;
}

export interface CompositeLayout {
  canvasW: number;
  canvasH: number;
  beforeRect: LayoutRect;
  afterRect: LayoutRect;
  activeBubbles: ActiveBubbleLayout[];
}

export interface CompositeRenderInput {
  beforePhoto: CompositeSourcePhoto;
  afterPhoto: CompositeSourcePhoto;
  zoomPhotos: [
    CompositeSourcePhoto | null,
    CompositeSourcePhoto | null,
    CompositeSourcePhoto | null,
  ];
  beforeCaption: string;
  afterCaption: string;
  circles: CompositeCircle[];
  colorHex: string;
  zoomShape: ZoomShape;
}

const NON_IMAGE_EXT_RE =
  /\.(pdf|txt|csv|docx?|xlsx?|pptx?|zip|rar|7z|json|xml|html?|mp4|mov|avi|mp3|wav)$/i;

export function isImageFile(file: File): boolean {
  const mime = (file.type || '').trim().toLowerCase();
  if (mime) {
    if (mime.startsWith('image/')) return true;
    if (mime === 'application/octet-stream') {
      return !NON_IMAGE_EXT_RE.test(file.name || '');
    }
    return false;
  }
  // Empty file.type: allow unless clearly a non-image extension so we try decoding anyway
  if (file.name && NON_IMAGE_EXT_RE.test(file.name)) {
    return false;
  }
  return true;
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

export function revokeCompositePhoto(photo: CompositeSourcePhoto | null | undefined): void {
  if (!photo) return;
  if (photo.objectUrl && photo.objectUrl.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(photo.objectUrl);
    } catch {
      // ignore revoke errors
    }
  }
}

function canvasToJpegBlob(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) {
          resolve(blob);
        } else {
          reject(new Error('Failed to encode resized image.'));
        }
      },
      'image/jpeg',
      quality
    );
  });
}

async function loadPlainImageFallback(file: File): Promise<CompositeSourcePhoto> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageFromDataUrl(objectUrl);
    const finalW = img.naturalWidth || img.width;
    const finalH = img.naturalHeight || img.height;
    if (finalW <= 0 || finalH <= 0) {
      throw new Error(`Invalid image dimensions for "${file.name || 'photo'}".`);
    }
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      image: img,
      objectUrl,
      width: finalW,
      height: finalH,
      fileName: file.name || 'photo.jpg',
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

/**
 * Loads a user-selected File, respects EXIF orientation, and downsizes to
 * max 1600 px on its longest side (never upscaling) before use in the modal.
 * If the EXIF or downsizing step fails, falls back to loading the file as a
 * normal image without EXIF correction instead of failing.
 */
export async function downsizePhotoToMax1600(
  file: File
): Promise<CompositeSourcePhoto> {
  let bitmap: ImageBitmap | null = null;
  let decodedImg: HTMLImageElement | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    let drawable: CanvasImageSource;
    let srcW = 0;
    let srcH = 0;

    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file, {
          imageOrientation: 'from-image',
        });
        drawable = bitmap;
        srcW = bitmap.width;
        srcH = bitmap.height;
      } catch {
        bitmap = null;
      }
    }

    if (!bitmap) {
      decodedImg = await loadImageFromFile(file);
      drawable = decodedImg;
      srcW = decodedImg.naturalWidth || decodedImg.width;
      srcH = decodedImg.naturalHeight || decodedImg.height;
    }

    if (srcW <= 0 || srcH <= 0) {
      throw new Error('Invalid image dimensions.');
    }

    const longest = Math.max(srcW, srcH);
    const scale =
      longest > COMPOSITE_SOURCE_MAX_SIDE
        ? COMPOSITE_SOURCE_MAX_SIDE / longest
        : 1;
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));

    canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas context unavailable.');
    }

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(drawable!, 0, 0, outW, outH);

    const blob = await canvasToJpegBlob(canvas, 0.92);
    const objectUrl = URL.createObjectURL(blob);
    try {
      const finalImg = await loadImageFromDataUrl(objectUrl);
      const finalW = finalImg.naturalWidth || finalImg.width || outW;
      const finalH = finalImg.naturalHeight || finalImg.height || outH;
      if (finalW <= 0 || finalH <= 0) {
        throw new Error('Decoded image has invalid size.');
      }
      return {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        image: finalImg,
        objectUrl,
        width: finalW,
        height: finalH,
        fileName: file.name || 'photo.jpg',
      };
    } catch (err) {
      URL.revokeObjectURL(objectUrl);
      throw err;
    }
  } catch (downsizeErr) {
    console.log(
      `[CompositePhoto] Downsize/EXIF fallback for "${file.name || 'photo'}": ${
        downsizeErr instanceof Error ? downsizeErr.message : 'error'
      }`
    );
    try {
      return await loadPlainImageFallback(file);
    } catch {
      throw new Error(
        `Could not read "${file.name || 'photo'}". Unsupported or corrupted image.`
      );
    }
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/**
 * Computes the exact geometry for the 1800 px wide final composite image.
 * - Left: Before and After side by side, same height, fitted whole (no cropping).
 * - Right: Active zoom bubbles (circle + zoom photo present) stacked top-to-bottom,
 *   ordered by their circle's vertical position so lines never cross.
 */
export function computeCompositeLayout(
  input: Pick<
    CompositeRenderInput,
    'beforePhoto' | 'afterPhoto' | 'zoomPhotos' | 'circles' | 'zoomShape'
  >
): CompositeLayout {
  const { beforePhoto, afterPhoto, zoomPhotos, circles, zoomShape } = input;
  const rB = Math.max(0.25, Math.min(4, beforePhoto.width / beforePhoto.height));
  const rA = Math.max(0.25, Math.min(4, afterPhoto.width / afterPhoto.height));

  // Only bubbles that have BOTH a circle and a zoom photo are drawn in the final image.
  const activePairs = circles
    .map((circle) => ({
      circle,
      zoomPhoto: zoomPhotos[circle.num - 1],
    }))
    .filter(
      (item): item is { circle: CompositeCircle; zoomPhoto: CompositeSourcePhoto } =>
        Boolean(item.zoomPhoto)
    )
    .sort((a, b) => {
      if (a.circle.cy !== b.circle.cy) {
        return a.circle.cy - b.circle.cy;
      }
      return a.circle.num - b.circle.num;
    });

  const innerW = COMPOSITE_CANVAS_WIDTH - 2 * COMPOSITE_MARGIN;
  const nBubbles = activePairs.length;

  let bubbleW = 0;
  let bubbleH = 0;

  if (nBubbles > 0) {
    const estBubbleW = zoomShape === 'circle' ? 300 : 380;
    const estPairAvailW = Math.max(400, innerW - COMPOSITE_GAP - estBubbleW - COMPOSITE_GAP);
    const estPairH = clamp(estPairAvailW / (rB + rA), 420, 1040);

    if (nBubbles === 1) {
      bubbleH = Math.round(clamp(estPairH * 0.62, 240, 340));
    } else if (nBubbles === 2) {
      bubbleH = Math.floor(
        clamp((Math.max(estPairH, 560) - COMPOSITE_GAP) / 2, 220, 300)
      );
    } else {
      bubbleH = Math.floor(
        clamp((Math.max(estPairH, 700) - 2 * COMPOSITE_GAP) / 3, 210, 280)
      );
    }

    bubbleW = zoomShape === 'circle' ? bubbleH : Math.round((bubbleH * 4) / 3);
    if (bubbleW > 460) {
      bubbleW = 460;
      bubbleH = zoomShape === 'circle' ? bubbleW : Math.round((bubbleW * 3) / 4);
    }
  }

  const pairAreaW =
    nBubbles > 0 ? innerW - COMPOSITE_GAP - bubbleW : innerW;
  const photosAvailW = Math.max(200, pairAreaW - COMPOSITE_GAP);

  // Fit both Before and After at the exact same height without cropping.
  const naturalH = photosAvailW / (rB + rA);
  const photoH = Math.round(clamp(naturalH, 320, 1080));

  let beforeW = Math.round(photoH * rB);
  let afterW = Math.round(photoH * rA);

  // Guard rounding or extreme height clamp so total width never exceeds photosAvailW
  if (beforeW + afterW > photosAvailW) {
    const shrink = photosAvailW / (beforeW + afterW);
    beforeW = Math.max(1, Math.floor(beforeW * shrink));
    afterW = Math.max(1, Math.floor(afterW * shrink));
  }
  const actualPhotoH = Math.max(
    1,
    Math.min(
      photoH,
      Math.round(beforeW / rB),
      Math.round(afterW / rA)
    )
  );
  // Re-sync widths to actualPhotoH so both photos have identical height and zero crop
  beforeW = Math.max(1, Math.round(actualPhotoH * rB));
  afterW = Math.max(1, Math.round(actualPhotoH * rA));

  const bubbleStackH =
    nBubbles > 0 ? nBubbles * bubbleH + (nBubbles - 1) * COMPOSITE_GAP : 0;
  const contentH = Math.max(actualPhotoH, bubbleStackH);

  const pairTotalW = beforeW + COMPOSITE_GAP + afterW;
  const pairLeft =
    COMPOSITE_MARGIN + Math.max(0, Math.floor((pairAreaW - pairTotalW) / 2));
  const pairTop =
    COMPOSITE_MARGIN + Math.floor((contentH - actualPhotoH) / 2);

  const beforeRect: LayoutRect = {
    x: pairLeft,
    y: pairTop,
    w: beforeW,
    h: actualPhotoH,
  };

  const afterRect: LayoutRect = {
    x: pairLeft + beforeW + COMPOSITE_GAP,
    y: pairTop,
    w: afterW,
    h: actualPhotoH,
  };

  const bubbleLeft = COMPOSITE_CANVAS_WIDTH - COMPOSITE_MARGIN - bubbleW;
  const stackTop =
    COMPOSITE_MARGIN + Math.floor((contentH - bubbleStackH) / 2);

  const activeBubbles: ActiveBubbleLayout[] = activePairs.map((pair, idx) => ({
    circle: pair.circle,
    zoomPhoto: pair.zoomPhoto,
    bubbleRect: {
      x: bubbleLeft,
      y: stackTop + idx * (bubbleH + COMPOSITE_GAP),
      w: bubbleW,
      h: bubbleH,
    },
  }));

  return {
    canvasW: COMPOSITE_CANVAS_WIDTH,
    canvasH: contentH + 2 * COMPOSITE_MARGIN,
    beforeRect,
    afterRect,
    activeBubbles,
  };
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawImageCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  rect: LayoutRect
): void {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (srcW <= 0 || srcH <= 0) return;

  const scale = Math.max(rect.w / srcW, rect.h / srcH);
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const drawX = rect.x + (rect.w - drawW) / 2;
  const drawY = rect.y + (rect.h - drawH) / 2;
  ctx.drawImage(img, drawX, drawY, drawW, drawH);
}

function drawCaptionStrip(
  ctx: CanvasRenderingContext2D,
  rect: LayoutRect,
  rawText: string
): void {
  const text = rawText.trim();
  if (!text) return;

  const stripH = Math.round(clamp(rect.h * 0.085, 38, 54));
  const stripY = rect.y + rect.h - stripH;

  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.fillRect(rect.x, stripY, rect.w, stripH);

  const padX = 16;
  const maxTextW = Math.max(40, rect.w - padX * 2);
  let fontSize = Math.round(clamp(stripH * 0.5, 16, 26));
  const fontFamily =
    '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  ctx.font = `600 ${fontSize}px ${fontFamily}`;
  let measured = ctx.measureText(text).width;
  while (measured > maxTextW && fontSize > 12) {
    fontSize -= 1;
    ctx.font = `600 ${fontSize}px ${fontFamily}`;
    measured = ctx.measureText(text).width;
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, rect.x + rect.w / 2, stripY + stripH / 2, maxTextW);
  ctx.restore();
}

function drawNumberBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  num: number,
  fillHex: string
): void {
  const textHex = getBadgeTextColor(fillHex);
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = fillHex;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#FFFFFF';
  ctx.stroke();

  ctx.fillStyle = textHex;
  ctx.font = `700 ${Math.round(radius * 1.15)}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(num), cx, cy + 1);
  ctx.restore();
}

/**
 * Draws the final composite image onto the provided canvas at exact 1800 px width.
 * Used identically for BOTH live preview and final JPEG export.
 */
export function renderCompositeCanvas(
  canvas: HTMLCanvasElement,
  input: CompositeRenderInput
): CompositeLayout {
  const layout = computeCompositeLayout(input);
  const { beforePhoto, afterPhoto, beforeCaption, afterCaption, circles, colorHex, zoomShape } =
    input;

  canvas.width = layout.canvasW;
  canvas.height = layout.canvasH;

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize drawing canvas.');
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // 1. White background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, layout.canvasW, layout.canvasH);

  // 2. Before and After photos (fitted whole, no cropping)
  ctx.drawImage(
    beforePhoto.image,
    layout.beforeRect.x,
    layout.beforeRect.y,
    layout.beforeRect.w,
    layout.beforeRect.h
  );
  ctx.drawImage(
    afterPhoto.image,
    layout.afterRect.x,
    layout.afterRect.y,
    layout.afterRect.w,
    layout.afterRect.h
  );

  // Subtle 1px frame border around Before & After so light edges stay defined on white canvas
  ctx.save();
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.08)';
  ctx.lineWidth = 1;
  ctx.strokeRect(
    layout.beforeRect.x + 0.5,
    layout.beforeRect.y + 0.5,
    layout.beforeRect.w - 1,
    layout.beforeRect.h - 1
  );
  ctx.strokeRect(
    layout.afterRect.x + 0.5,
    layout.afterRect.y + 0.5,
    layout.afterRect.w - 1,
    layout.afterRect.h - 1
  );
  ctx.restore();

  // 3. Captions (white text on 55% dark strip at bottom of each photo)
  drawCaptionStrip(ctx, layout.beforeRect, beforeCaption);
  drawCaptionStrip(ctx, layout.afterRect, afterCaption);

  // 4. Active zoom bubbles on the right (only when both circle & zoom photo exist)
  for (const item of layout.activeBubbles) {
    const { bubbleRect, zoomPhoto, circle } = item;

    ctx.save();
    if (zoomShape === 'circle') {
      const r = Math.min(bubbleRect.w, bubbleRect.h) / 2;
      ctx.beginPath();
      ctx.arc(bubbleRect.x + bubbleRect.w / 2, bubbleRect.y + bubbleRect.h / 2, r, 0, Math.PI * 2);
      ctx.closePath();
    } else {
      traceRoundedRect(
        ctx,
        bubbleRect.x,
        bubbleRect.y,
        bubbleRect.w,
        bubbleRect.h,
        COMPOSITE_BUBBLE_RADIUS
      );
    }
    ctx.clip();
    drawImageCover(ctx, zoomPhoto.image, bubbleRect);
    ctx.restore();

    // Bubble border
    ctx.save();
    ctx.strokeStyle = colorHex;
    ctx.lineWidth = 4;
    if (zoomShape === 'circle') {
      const r = Math.min(bubbleRect.w, bubbleRect.h) / 2 - 2;
      ctx.beginPath();
      ctx.arc(bubbleRect.x + bubbleRect.w / 2, bubbleRect.y + bubbleRect.h / 2, r, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      traceRoundedRect(
        ctx,
        bubbleRect.x + 2,
        bubbleRect.y + 2,
        bubbleRect.w - 4,
        bubbleRect.h - 4,
        COMPOSITE_BUBBLE_RADIUS
      );
      ctx.stroke();
    }
    ctx.restore();

    // Number badge in top-left corner of the bubble
    const badgeR = 17;
    if (zoomShape === 'circle') {
      const r = Math.min(bubbleRect.w, bubbleRect.h) / 2;
      const angle = (-3 * Math.PI) / 4; // top-left 135 deg
      const bx = bubbleRect.x + bubbleRect.w / 2 + Math.cos(angle) * (r - 6);
      const by = bubbleRect.y + bubbleRect.h / 2 + Math.sin(angle) * (r - 6);
      drawNumberBadge(ctx, bx, by, badgeR, circle.num, colorHex);
    } else {
      drawNumberBadge(
        ctx,
        bubbleRect.x + 24,
        bubbleRect.y + 24,
        badgeR,
        circle.num,
        colorHex
      );
    }
  }

  // 5. Straight connecting lines (3 px) from circle edge to middle of bubble's left edge
  for (const item of layout.activeBubbles) {
    const { circle, bubbleRect } = item;
    const cxPx = layout.afterRect.x + circle.cx * layout.afterRect.w;
    const cyPx = layout.afterRect.y + circle.cy * layout.afterRect.h;
    const radiusPx = (circle.diameterPct * layout.afterRect.w) / 2;

    const targetX = bubbleRect.x;
    const targetY = bubbleRect.y + bubbleRect.h / 2;

    const dx = targetX - cxPx;
    const dy = targetY - cyPx;
    const dist = Math.hypot(dx, dy);

    if (dist > radiusPx + 1) {
      const startX = cxPx + (dx / dist) * radiusPx;
      const startY = cyPx + (dy / dist) * radiusPx;

      ctx.save();
      ctx.strokeStyle = colorHex;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      ctx.lineTo(targetX, targetY);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 6. Circles on the After photo (4 px outline, no fill, numbered badge)
  for (const circle of circles) {
    const cxPx = layout.afterRect.x + circle.cx * layout.afterRect.w;
    const cyPx = layout.afterRect.y + circle.cy * layout.afterRect.h;
    const radiusPx = (circle.diameterPct * layout.afterRect.w) / 2;

    ctx.save();
    ctx.strokeStyle = colorHex;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cxPx, cyPx, radiusPx, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Small numbered badge on the upper-left rim of the circle
    const angle = (-3 * Math.PI) / 4;
    const badgeR = 14;
    const bx = clamp(
      cxPx + Math.cos(angle) * radiusPx,
      layout.afterRect.x + badgeR + 2,
      layout.afterRect.x + layout.afterRect.w - badgeR - 2
    );
    const by = clamp(
      cyPx + Math.sin(angle) * radiusPx,
      layout.afterRect.y + badgeR + 2,
      layout.afterRect.y + layout.afterRect.h - badgeR - 2
    );
    drawNumberBadge(ctx, bx, by, badgeR, circle.num, colorHex);
  }

  return layout;
}

/**
 * Exports an already-drawn composite canvas as a single JPEG at quality 0.9,
 * stepping down to 0.8 if needed to keep size under 2 MB.
 */
export function exportCompositeCanvasToJpeg(canvas: HTMLCanvasElement): {
  base64: string;
  dataUrl: string;
  byteSize: number;
  width: number;
  height: number;
  quality: number;
} {
  if (canvas.width <= 0 || canvas.height <= 0) {
    throw new Error('Canvas has invalid dimensions.');
  }
  const qualities = [0.9, 0.88, 0.86, 0.84, 0.82, 0.8];

  let bestDataUrl = '';
  let bestBase64 = '';
  let bestSize = 0;
  let usedQuality = 0.9;

  for (const q of qualities) {
    const dataUrl = canvas.toDataURL('image/jpeg', q);
    if (!dataUrl || !dataUrl.startsWith('data:image/jpeg;base64,')) {
      continue;
    }
    const idx = dataUrl.indexOf(',');
    const base64 = idx >= 0 ? dataUrl.slice(idx + 1) : '';
    const byteSize = estimateBase64ByteSize(base64);
    if (!base64 || byteSize <= 0) continue;

    bestDataUrl = dataUrl;
    bestBase64 = base64;
    bestSize = byteSize;
    usedQuality = q;

    if (byteSize <= COMPOSITE_MAX_BYTES) {
      break;
    }
  }

  if (!bestBase64 || bestSize <= 0) {
    throw new Error('Failed to encode composite JPEG.');
  }

  return {
    base64: bestBase64,
    dataUrl: bestDataUrl,
    byteSize: bestSize,
    width: canvas.width,
    height: canvas.height,
    quality: usedQuality,
  };
}

/**
 * Renders the final 1800 px composite image as a single JPEG at quality 0.9,
 * stepping down to 0.8 if needed to keep size under 2 MB.
 */
export function exportCompositeJpeg(input: CompositeRenderInput): {
  base64: string;
  dataUrl: string;
  byteSize: number;
  width: number;
  height: number;
  quality: number;
} {
  const canvas = document.createElement('canvas');
  try {
    renderCompositeCanvas(canvas, input);
    return exportCompositeCanvasToJpeg(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
