import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type InputHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';

/** Single on/off switch for comma-to-dot decimal normalization & typing filter on L*, a*, b* cells. */
export const DECIMAL_NORMALIZE_ON = true;

/** Single on/off switch for the mobile touch ± sign-toggle button on L*, a*, b* cells. */
export const SIGN_BUTTON_ON = true;

const BUTTON_SIZE = 40;
const BUTTON_GAP = 6;
const VIEWPORT_MARGIN = 8;

/**
 * Filters live typing in L*, a*, b* inputs when DECIMAL_NORMALIZE_ON is true:
 * - Accepts digits, both ',' and '.', a leading '-', and temporary lone '-' / '-,' / '-.'.
 * - Ignores letters, extra '-' signs, and any second decimal separator.
 * - Preserves legacy non-numeric text while deleting so old corrupted data does not crash.
 */
export function filterLabTypingInput(raw: string, prevValue = ''): string {
  if (!DECIMAL_NORMALIZE_ON) return raw;
  if (raw === '') return '';

  const prevWasNonNumeric =
    prevValue.trim() !== '' &&
    !/^[+-]?(?:\d*(?:[.,]\d*)?)$/.test(prevValue.trim());
  if (prevWasNonNumeric && raw.length < prevValue.length) {
    return raw;
  }

  let out = '';
  let hasSign = false;
  let hasSep = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '-' && out.length === 0 && !hasSign) {
      out += '-';
      hasSign = true;
    } else if (ch >= '0' && ch <= '9') {
      out += ch;
    } else if ((ch === '.' || ch === ',') && !hasSep) {
      out += ch;
      hasSep = true;
    }
  }
  return out;
}

/**
 * Converts a valid numeric value using a comma decimal separator to a dot ("52,19" -> "52.19")
 * without changing the number of decimals the user typed.
 * Leaves non-numeric strings unchanged so user text is never lost or turned into NaN.
 */
export function normalizeLabDecimal(value: string | undefined): string {
  if (value == null) return '';
  if (!DECIMAL_NORMALIZE_ON) return value;
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (/^[+-]?(?:\d+(?:,\d*)?|,\d+)$/.test(trimmed)) {
    return trimmed.replace(',', '.');
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) {
    return trimmed;
  }
  return value;
}

/**
 * Flips the sign of a numeric L*, a*, b* string.
 * Returns null if the value cannot be read as a number (or partial numeric input while typing).
 */
export function toggleLabNumberSign(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return '-';

  // Temporary sign / decimal-separator states while typing (e.g. "-", "-,", ",", ".")
  if (/^[+-]?[.,]?$/.test(trimmed)) {
    if (trimmed.startsWith('-')) return trimmed.slice(1);
    if (trimmed.startsWith('+')) return `-${trimmed.slice(1)}`;
    return `-${trimmed}`;
  }

  // Valid numeric text with optional sign and at most one decimal separator
  if (!/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('-')) return trimmed.slice(1);
  if (trimmed.startsWith('+')) return `-${trimmed.slice(1)}`;
  return `-${trimmed}`;
}

/**
 * Treats temporary lone sign / separator states ("-", "-,", "-.", etc.) as empty
 * when saving, and normalizes valid comma decimals to dots when DECIMAL_NORMALIZE_ON is true.
 */
export function sanitizeLabValueForSave(value: string | undefined): string {
  if (value == null) return '';
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed === '-' ||
    trimmed === '+' ||
    trimmed === '.' ||
    trimmed === ',' ||
    trimmed === '-.' ||
    trimmed === '-,' ||
    trimmed === '+.' ||
    trimmed === '+,'
  ) {
    return '';
  }
  return DECIMAL_NORMALIZE_ON ? normalizeLabDecimal(value) : value;
}

export function detectTouchDevice(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia !== 'function') return false;
    if (window.matchMedia('(pointer: coarse)').matches) return true;
    if (
      window.matchMedia('(hover: none)').matches &&
      window.matchMedia('(any-pointer: coarse)').matches
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

interface FloatingPos {
  top: number;
  left: number;
}

interface LabNumberInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string;
  onValueChange: (nextValue: string) => void;
}

export function LabNumberInput({
  value,
  onValueChange,
  onFocus,
  onBlur,
  ...rest
}: LabNumberInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;
  const lastTouchActionRef = useRef(0);

  const [focused, setFocused] = useState(false);
  const [isTouch, setIsTouch] = useState(false);
  const [pos, setPos] = useState<FloatingPos | null>(null);

  const updatePosition = useCallback(() => {
    try {
      const el = inputRef.current;
      if (!el || typeof window === 'undefined') {
        setPos(null);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.right) ||
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.bottom < 0 ||
        rect.top > window.innerHeight
      ) {
        setPos(null);
        return;
      }

      const maxLeft = Math.max(
        VIEWPORT_MARGIN,
        window.innerWidth - BUTTON_SIZE - VIEWPORT_MARGIN
      );
      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.right - BUTTON_SIZE, maxLeft)
      );
      const top = Math.max(VIEWPORT_MARGIN, rect.top - BUTTON_SIZE - BUTTON_GAP);

      setPos({ top, left });
    } catch {
      setPos(null);
    }
  }, []);

  const showButton = SIGN_BUTTON_ON && focused && isTouch && pos !== null;

  useEffect(() => {
    if (!SIGN_BUTTON_ON || !focused || !isTouch) {
      setPos(null);
      return;
    }

    updatePosition();
    const rafId = requestAnimationFrame(updatePosition);
    const timerId = window.setTimeout(updatePosition, 250);

    window.addEventListener('scroll', updatePosition, true);
    window.addEventListener('resize', updatePosition);
    const vv = window.visualViewport;
    vv?.addEventListener('scroll', updatePosition);
    vv?.addEventListener('resize', updatePosition);

    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(timerId);
      window.removeEventListener('scroll', updatePosition, true);
      window.removeEventListener('resize', updatePosition);
      vv?.removeEventListener('scroll', updatePosition);
      vv?.removeEventListener('resize', updatePosition);
    };
  }, [focused, isTouch, updatePosition]);

  const triggerSignToggle = useCallback(() => {
    const nextVal = toggleLabNumberSign(valueRef.current);
    if (nextVal === null) return;

    onValueChangeRef.current(nextVal);

    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      if (document.activeElement !== input) {
        input.focus({ preventScroll: true });
      }
      try {
        const end = nextVal.length;
        input.setSelectionRange(end, end);
      } catch {
        // Ignore browsers that disallow setSelectionRange
      }
    });
  }, []);

  // Attach a non-passive native touchstart listener so iOS Safari and Android Chrome
  // never blur the input or dismiss the virtual keypad when tapping ±.
  useEffect(() => {
    const btn = buttonRef.current;
    if (!btn || !showButton) return;

    const handleNativeTouchStart = (e: TouchEvent) => {
      e.preventDefault();
      e.stopPropagation();
      lastTouchActionRef.current = Date.now();
      triggerSignToggle();
    };

    btn.addEventListener('touchstart', handleNativeTouchStart, {
      passive: false,
    });
    return () => {
      btn.removeEventListener('touchstart', handleNativeTouchStart);
    };
  }, [showButton, triggerSignToggle]);

  return (
    <>
      <input
        {...rest}
        ref={inputRef}
        type="text"
        inputMode="decimal"
        value={value}
        onChange={(e) => {
          const raw = e.target.value;
          const next = DECIMAL_NORMALIZE_ON
            ? filterLabTypingInput(raw, valueRef.current)
            : raw;
          if (next !== valueRef.current || !DECIMAL_NORMALIZE_ON) {
            onValueChange(next);
          }
        }}
        onFocus={(e) => {
          if (SIGN_BUTTON_ON) {
            const touch = detectTouchDevice();
            setIsTouch(touch);
            setFocused(true);
          }
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          setPos(null);
          if (DECIMAL_NORMALIZE_ON) {
            const normalized = normalizeLabDecimal(valueRef.current);
            if (normalized !== valueRef.current) {
              onValueChangeRef.current(normalized);
            }
          }
          onBlur?.(e);
        }}
      />

      {showButton &&
        typeof document !== 'undefined' &&
        document.body &&
        createPortal(
          <button
            ref={buttonRef}
            type="button"
            tabIndex={-1}
            aria-label="Toggle positive or negative sign"
            onPointerDown={(e) => {
              e.preventDefault();
            }}
            onMouseDown={(e) => {
              e.preventDefault();
              if (Date.now() - lastTouchActionRef.current < 500) return;
              triggerSignToggle();
            }}
            style={{ top: pos.top, left: pos.left }}
            className="fixed z-50 flex h-10 w-10 select-none items-center justify-center rounded-full border border-[#00227A]/25 bg-white/85 text-[18px] font-semibold leading-none text-[#00227A] shadow-[0_6px_20px_rgba(0,34,122,0.2),inset_0_1px_0_rgba(255,255,255,0.9)] backdrop-blur-md transition-transform active:scale-95 active:bg-[#00227A] active:text-white"
          >
            ±
          </button>,
          document.body
        )}
    </>
  );
}
