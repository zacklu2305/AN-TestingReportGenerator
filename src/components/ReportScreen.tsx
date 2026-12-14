import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Download,
  Loader2,
  Save,
} from 'lucide-react';
import {
  DISABLE_FIELD_MEMORY,
  ENABLE_NEW_LIST,
  ENABLE_PER_TIME_ZERO,
  ENABLE_SAMPLES,
  apiBuildReport,
  apiDeletePhoto,
  apiGetReport,
  apiSaveResults,
  getForgetfulFieldId,
  getForgetfulInputAttrs,
} from '../api';
import type {
  AppMeta,
  BlockMeta,
  LabRowReading,
  LabTableData,
  PhotoItem,
  ReportSuggest,
  SampleMoreData,
  SavedResults,
} from '../types';
import { base64ToBlob, downloadBlob } from '../utils/imageProcessing';
import { PhotoThumbnailQueue } from '../utils/photoQueue';
import {
  ADH_PER_SAMPLE,
  MAX_SAMPLES,
  MAX_SAMPLE_NAME_LENGTH,
  MAX_SAVED_RESULTS_CHARS,
  PER_SAMPLE_FIELD_KEYS,
  PER_SAMPLE_TABLE_KEYS,
  SHARED_SEPARATE_MODE_V1,
  blockHasPerSampleContent,
  getSampleSlotName,
  isPerSampleField,
  isPerSampleTable,
  parsePhotoSlotSampleNumber,
} from '../utils/samples';
import { ConfirmDialog } from './ConfirmDialog';
import { ErrorBanner } from './ErrorBanner';
import { LabTable, parseLabNumber } from './LabTable';
import {
  DECIMAL_NORMALIZE_ON,
  SIGN_BUTTON_ON,
  normalizeLabDecimal,
  sanitizeLabValueForSave,
} from './LabNumberInput';
import {
  PerTimeZeroLabTable,
  isPerTimeZeroBlock,
} from './PerTimeZeroLabTable';
import { PhotoSlotArea } from './PhotoSlotArea';
import {
  QUICK_ENTRY_PHONE_ON,
  QuickEntryPhoneView,
  detectPhoneQuickEntry,
  type QuickEntryTestEntry,
} from './QuickEntryPhoneView';
import {
  SamplesCard,
  SamplesErrorBoundary,
  type SampleDeleteProgress,
} from './SamplesCard';

export const LINKED_BLOCKS_ON = true;
export {
  ADH_PER_SAMPLE,
  DECIMAL_NORMALIZE_ON,
  QUICK_ENTRY_PHONE_ON,
  SHARED_SEPARATE_MODE_V1,
  SIGN_BUTTON_ON,
};

type SharedSeparateMode = 'shared' | 'separate';

function normalizeSharedSeparateMode(
  raw: string | undefined
): SharedSeparateMode {
  return raw === 'separate' ? 'separate' : 'shared';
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

interface ReportScreenProps {
  session: string;
  meta: AppMeta;
  reportNo: string;
  onBack: () => void;
}

type ProtocolCard =
  | {
      kind: 'single';
      blockKey: string;
      block: BlockMeta;
    }
  | {
      kind: 'shared-slot';
      slot: string;
      visKey: string;
      xrKey: string;
      title: string;
    };

function deriveSharedTitle(visLabel: string, xrLabel: string): string {
  const clean = (s: string) =>
    s
      .replace(/\s*\((?:visual|x-?rite)\)\s*$/i, '')
      .replace(/\s*[-–—:]\s*(?:visual|x-?rite)\s*$/i, '')
      .replace(/\s+(?:visual|x-?rite)\s*$/i, '')
      .trim();

  const a = clean(visLabel);
  const b = clean(xrLabel);
  if (a && a.toLowerCase() === b.toLowerCase()) return a;
  if (a) return a;
  return b || visLabel || xrLabel;
}

function buildProtocolCards(meta: AppMeta): ProtocolCard[] {
  const slotToKeys = new Map<string, string[]>();
  for (const key of meta.order) {
    const block = meta.blocks[key];
    if (!block || block.always || !block.slot) continue;
    const list = slotToKeys.get(block.slot) ?? [];
    list.push(key);
    slotToKeys.set(block.slot, list);
  }

  const cards: ProtocolCard[] = [];
  const consumed = new Set<string>();

  for (const key of meta.order) {
    if (consumed.has(key)) continue;
    const block = meta.blocks[key];
    if (!block) continue;

    if (!block.always && block.slot) {
      const group = slotToKeys.get(block.slot) ?? [];
      if (group.length > 1) {
        const visKey =
          group.find((k) => k.endsWith('_VIS')) ??
          group.find((k) => !meta.blocks[k]?.table) ??
          group[0];
        const xrKey =
          group.find((k) => k.endsWith('_XR')) ??
          group.find((k) => k !== visKey) ??
          group[1];

        for (const k of group) consumed.add(k);

        cards.push({
          kind: 'shared-slot',
          slot: block.slot,
          visKey,
          xrKey,
          title: deriveSharedTitle(
            meta.blocks[visKey]?.label ?? visKey,
            meta.blocks[xrKey]?.label ?? xrKey
          ),
        });
        continue;
      }
    }

    consumed.add(key);
    cards.push({
      kind: 'single',
      blockKey: key,
      block,
    });
  }

  const positionCardAfter = (
    targetBlockKey: string,
    isAnchor: (card: ProtocolCard) => boolean
  ) => {
    const targetIdx = cards.findIndex(
      (c) => c.kind === 'single' && c.blockKey === targetBlockKey
    );
    if (targetIdx === -1) return;

    const anchorIdx = cards.findIndex(isAnchor);
    if (anchorIdx === -1 || targetIdx === anchorIdx + 1) return;

    const [targetCard] = cards.splice(targetIdx, 1);
    const newAnchorIdx = cards.findIndex(isAnchor);
    cards.splice(newAnchorIdx + 1, 0, targetCard);
  };

  positionCardAfter(
    'CYCLE_ADH',
    (c) =>
      (c.kind === 'single' && c.blockKey === 'CYCLE') ||
      (c.kind === 'shared-slot' &&
        (c.visKey === 'CYCLE' || c.xrKey === 'CYCLE'))
  );

  positionCardAfter('WATER_ADH', (c) => {
    if (c.kind === 'single') {
      if (c.blockKey === 'WATER_ADH') return false;
      return (
        c.blockKey === 'WATER' ||
        c.blockKey === 'WATER_RES' ||
        c.blockKey === 'WATER_RESISTANCE' ||
        c.block.slot === 'WATER' ||
        (Array.isArray(c.block.fields) &&
          c.block.fields.some(([k]) => k === 'WATER_HRS')) ||
        /\bwater\s*resistance\b/i.test(c.block.label)
      );
    }
    return (
      c.slot === 'WATER' ||
      c.visKey === 'WATER' ||
      c.xrKey === 'WATER' ||
      [c.visKey, c.xrKey].some((k) =>
        Boolean(meta.blocks[k]?.fields?.some(([fk]) => fk === 'WATER_HRS'))
      ) ||
      /\bwater\s*resistance\b/i.test(c.title)
    );
  });

  return cards;
}

function getHoursFieldKeyForBlock(block: BlockMeta): 'HEAT_HRS' | 'YEL_HRS' {
  const fields = Array.isArray(block.fields) ? block.fields : [];
  const hasHeatField = fields.some(([k]) => k === 'HEAT_HRS');
  if (hasHeatField || block.slot === 'HEAT') return 'HEAT_HRS';
  return 'YEL_HRS';
}

function parseHoursValue(raw: string | number | undefined): number {
  if (raw == null) return 0;
  const match = String(raw).match(/\d+(?:[.,]\d+)?/);
  if (!match) return 0;
  const num = parseLabNumber(match[0]);
  return num !== null && num > 0 ? num : 0;
}

function generateDefaultTimes(
  block: BlockMeta,
  values: Record<string, string>
): number[] {
  if (block.table?.times && block.table.times.length > 0) {
    return [...block.table.times];
  }
  const hrsKey = getHoursFieldKeyForBlock(block);
  const totalHrs = parseHoursValue(values[hrsKey]);
  if (totalHrs <= 0) return [];
  const list: number[] = [];
  for (let h = 24; h <= totalHrs; h += 24) {
    list.push(h);
  }
  if (list.length === 0) {
    list.push(totalHrs);
  }
  return list;
}

function createEmptyLabTable(
  times: number[],
  perTimeZero = false
): LabTableData {
  return {
    times: [...times],
    base: { L: '', a: '', b: '' },
    rows: times.map(() =>
      perTimeZero
        ? { L: '', a: '', b: '', base: { L: '', a: '', b: '' } }
        : { L: '', a: '', b: '' }
    ),
  };
}

function normalizeLabTable(
  saved: LabTableData | undefined,
  fallbackTimes: number[],
  perTimeZero = false
): LabTableData {
  if (!saved || !Array.isArray(saved.times)) {
    return createEmptyLabTable(fallbackTimes, perTimeZero);
  }
  const times = saved.times
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t > 0);
  const base = {
    L: saved.base?.L != null ? normalizeLabDecimal(String(saved.base.L)) : '',
    a: saved.base?.a != null ? normalizeLabDecimal(String(saved.base.a)) : '',
    b: saved.base?.b != null ? normalizeLabDecimal(String(saved.base.b)) : '',
  };
  const rows: LabRowReading[] = times.map((_, idx) => {
    const r = saved.rows?.[idx];
    const baseFields = {
      L: r?.L != null ? normalizeLabDecimal(String(r.L)) : '',
      a: r?.a != null ? normalizeLabDecimal(String(r.a)) : '',
      b: r?.b != null ? normalizeLabDecimal(String(r.b)) : '',
    };
    if (!perTimeZero) {
      return baseFields;
    }
    const savedRowBase =
      r && r.base && typeof r.base === 'object'
        ? {
            L:
              r.base.L != null
                ? normalizeLabDecimal(String(r.base.L))
                : '',
            a:
              r.base.a != null
                ? normalizeLabDecimal(String(r.base.a))
                : '',
            b:
              r.base.b != null
                ? normalizeLabDecimal(String(r.base.b))
                : '',
          }
        : { L: base.L, a: base.a, b: base.b };
    return {
      ...baseFields,
      base: savedRowBase,
    };
  });
  const effectiveBase =
    perTimeZero && rows[0]?.base ? { ...rows[0].base } : base;
  return { times, base: effectiveBase, rows };
}

function isTableEmpty(table: LabTableData | undefined): boolean {
  if (!table) return true;
  if (table.base.L || table.base.a || table.base.b) return false;
  return table.rows.every(
    (r) =>
      !r.L && !r.a && !r.b && !r.base?.L && !r.base?.a && !r.base?.b
  );
}

function formatCurrentTime(): string {
  const now = new Date();
  return now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function ReportScreen({
  session,
  meta,
  reportNo,
  onBack,
}: ReportScreenProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [general, setGeneral] = useState<Record<string, unknown>>({});
  const [suggest, setSuggest] = useState<ReportSuggest>({});

  // Editable report state
  const [size, setSize] = useState('');
  const [enabledBlocks, setEnabledBlocks] = useState<Set<string>>(new Set());
  const [values, setValues] = useState<Record<string, string>>({});
  const [tables, setTables] = useState<Record<string, LabTableData>>({});
  const [customTimedTables, setCustomTimedTables] = useState<Set<string>>(
    new Set()
  );

  const sessionRef = useRef(session);
  sessionRef.current = session;

  // Photos grouped as flat array, filtered by slot
  const [photos, setPhotos] = useState<PhotoItem[]>([]);

  // Save & build states
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedTime, setSavedTime] = useState<string | null>(null);
  const [savedSinceChange, setSavedSinceChange] = useState(false);
  const [downloadPhase, setDownloadPhase] = useState<
    null | 'saving' | 'preparing'
  >(null);
  const [confirmBackOpen, setConfirmBackOpen] = useState(false);

  // Multi-sample state (active only when ENABLE_SAMPLES is true and >= 2 samples)
  const [samples, setSamples] = useState<string[]>([]);
  const [moreSamples, setMoreSamples] = useState<SampleMoreData[]>([]);
  const [selectedSampleIndex, setSelectedSampleIndex] = useState<number>(0);
  const [samplesError, setSamplesError] = useState<string | null>(null);
  const [confirmRemoveLastOpen, setConfirmRemoveLastOpen] = useState(false);
  const [deleteJob, setDeleteJob] = useState<{
    sampleName: string;
    sampleNumber: number;
    queue: PhotoItem[];
    index: number;
    failedError: string | null;
  } | null>(null);

  const headerRef = useRef<HTMLElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState<number>(60);
  const isMountedRef = useRef(true);

  const [isPhoneViewport, setIsPhoneViewport] = useState<boolean>(() =>
    detectPhoneQuickEntry()
  );
  const [quickEntryMode, setQuickEntryMode] = useState<boolean>(() =>
    detectPhoneQuickEntry()
  );

  const photoQueueRef = useRef<PhotoThumbnailQueue>(new PhotoThumbnailQueue());

  const protocolCards = useMemo(() => buildProtocolCards(meta), [meta]);
  const activeQuickTests = useMemo<QuickEntryTestEntry[]>(() => {
    const list: QuickEntryTestEntry[] = [];
    for (const card of protocolCards) {
      if (card.kind === 'shared-slot') {
        const activeKey = enabledBlocks.has(card.xrKey)
          ? card.xrKey
          : enabledBlocks.has(card.visKey)
            ? card.visKey
            : null;
        if (activeKey && meta.blocks[activeKey]) {
          list.push({ blockKey: activeKey, block: meta.blocks[activeKey] });
        }
      } else {
        if (card.block.always === true || enabledBlocks.has(card.blockKey)) {
          list.push({ blockKey: card.blockKey, block: card.block });
        }
      }
    }
    return list;
  }, [protocolCards, enabledBlocks, meta.blocks]);

  const hasUploadingPhotos = useMemo(
    () => photos.some((p) => p.uploading),
    [photos]
  );

  const samplesEnabled = ENABLE_SAMPLES && !samplesError;
  const samplesActive = samplesEnabled && samples.length >= 2;
  const activeSampleIndex = samplesActive
    ? Math.min(selectedSampleIndex, samples.length - 1)
    : 0;
  const activeSampleName = samplesActive ? (samples[activeSampleIndex] ?? '') : '';

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Track phone touch viewport safely; fall back to full view on any failure or desktop width
  useEffect(() => {
    if (!QUICK_ENTRY_PHONE_ON) {
      setIsPhoneViewport(false);
      return;
    }
    const updatePhone = () => {
      setIsPhoneViewport(detectPhoneQuickEntry());
    };
    updatePhone();
    window.addEventListener('resize', updatePhone);
    window.addEventListener('orientationchange', updatePhone);
    return () => {
      window.removeEventListener('resize', updatePhone);
      window.removeEventListener('orientationchange', updatePhone);
    };
  }, []);

  // Default phones to Quick Entry whenever a report is opened
  useEffect(() => {
    if (!QUICK_ENTRY_PHONE_ON) return;
    setQuickEntryMode(detectPhoneQuickEntry());
  }, [reportNo]);

  // Measure header height so the sticky Editing bar sits right below it
  useEffect(() => {
    if (!samplesActive) return;
    const el = headerRef.current;
    if (!el) return;
    const update = () => {
      setHeaderHeight(Math.ceil(el.getBoundingClientRect().height));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [samplesActive]);

  // Clear thumbnail queue on reportNo change or unmount
  useEffect(() => {
    const queue = photoQueueRef.current;
    return () => {
      queue.clear();
    };
  }, [reportNo]);

  // Fetch report data
  useEffect(() => {
    let cancelled = false;
    photoQueueRef.current.clear();
    setLoading(true);
    setError(null);
    setIsDirty(false);
    setSavedTime(null);
    setSavedSinceChange(false);
    setCustomTimedTables(new Set());
    setSamples([]);
    setMoreSamples([]);
    setSelectedSampleIndex(0);
    setSamplesError(null);
    setConfirmRemoveLastOpen(false);
    setDeleteJob(null);
    if (DISABLE_FIELD_MEMORY) {
      setGeneral({});
      setSuggest({});
      setSize('');
      setEnabledBlocks(new Set());
      setValues({});
      setTables({});
      setPhotos([]);
    }

    apiGetReport(sessionRef.current, reportNo)
      .then((res) => {
        if (cancelled) return;

        const nextGeneral =
          res.general && typeof res.general === 'object' ? res.general : {};
        const nextSuggest: ReportSuggest = res.suggest ?? {};
        const savedResults = res.results ?? null;

        setGeneral(nextGeneral);
        setSuggest(nextSuggest);

        // Size (cm)
        setSize(savedResults?.size != null ? String(savedResults.size) : '');

        // Enabled blocks: results.blocks if results is saved, otherwise suggest.blocks
        const sourceBlocks =
          savedResults && Array.isArray(savedResults.blocks)
            ? savedResults.blocks
            : Array.isArray(nextSuggest.blocks)
              ? nextSuggest.blocks
              : [];

        const nextEnabled = new Set<string>(sourceBlocks);
        // Always include blocks with always: true
        for (const key of meta.order) {
          if (meta.blocks[key]?.always) {
            nextEnabled.add(key);
          }
        }
        // Ensure at most one active block per shared slot
        for (const card of protocolCards) {
          if (card.kind === 'shared-slot') {
            if (nextEnabled.has(card.visKey) && nextEnabled.has(card.xrKey)) {
              if (nextSuggest.xrite) {
                nextEnabled.delete(card.visKey);
              } else {
                nextEnabled.delete(card.xrKey);
              }
            }
          }
        }
        if (
          LINKED_BLOCKS_ON &&
          meta.blocks['CYCLE'] &&
          meta.blocks['CYCLE_ADH']
        ) {
          if (nextEnabled.has('CYCLE')) {
            nextEnabled.add('CYCLE_ADH');
          } else {
            nextEnabled.delete('CYCLE_ADH');
          }
        }
        setEnabledBlocks(nextEnabled);

        // Field values: start from saved results, then pre-fill empty hours from suggest
        const nextValues: Record<string, string> = {};
        if (savedResults?.values) {
          for (const [k, v] of Object.entries(savedResults.values)) {
            nextValues[k] = v != null ? String(v) : '';
          }
        }
        if (
          !nextValues.YEL_HRS &&
          nextSuggest.yelHrs != null &&
          String(nextSuggest.yelHrs).trim() !== ''
        ) {
          nextValues.YEL_HRS = String(nextSuggest.yelHrs);
        }
        if (
          !nextValues.WATER_HRS &&
          nextSuggest.waterHrs != null &&
          String(nextSuggest.waterHrs).trim() !== ''
        ) {
          nextValues.WATER_HRS = String(nextSuggest.waterHrs);
        }
        if (
          !nextValues.HEAT_HRS &&
          nextSuggest.heatHrs != null &&
          String(nextSuggest.heatHrs).trim() !== ''
        ) {
          nextValues.HEAT_HRS = String(nextSuggest.heatHrs);
        }
        setValues(nextValues);

        // Tables initialization
        const nextTables: Record<string, LabTableData> = {};
        const nextCustom = new Set<string>();
        for (const key of meta.order) {
          const block = meta.blocks[key];
          if (!block?.table) continue;
          const savedTable = savedResults?.tables?.[key];
          const defaultTimes = generateDefaultTimes(block, nextValues);
          const usePerTimeZero = ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(key);
          nextTables[key] = normalizeLabTable(
            savedTable,
            defaultTimes,
            usePerTimeZero
          );
          if (savedTable && Array.isArray(savedTable.times)) {
            nextCustom.add(key);
          }
        }
        setTables(nextTables);

        // Multi-sample hydration (catch any unexpected error and fall back to normal screen)
        if (ENABLE_SAMPLES) {
          try {
            const rawSamples = savedResults?.samples;
            if (rawSamples !== undefined && rawSamples !== null) {
              if (!Array.isArray(rawSamples)) {
                throw new Error('Invalid samples format');
              }
              const parsedSamples = rawSamples
                .map((s) =>
                  typeof s === 'string'
                    ? s.trim().slice(0, MAX_SAMPLE_NAME_LENGTH)
                    : ''
                )
                .filter(Boolean)
                .slice(0, MAX_SAMPLES);

              if (parsedSamples.length >= 2) {
                const rawMoreList = savedResults?.more;
                if (
                  rawMoreList !== undefined &&
                  rawMoreList !== null &&
                  !Array.isArray(rawMoreList)
                ) {
                  throw new Error('Invalid samples more format');
                }
                const parsedMore: SampleMoreData[] = [];
                for (let mIdx = 0; mIdx < parsedSamples.length - 1; mIdx++) {
                  const rawItem = Array.isArray(rawMoreList)
                    ? rawMoreList[mIdx]
                    : undefined;
                  const mValues: Record<string, string> = {};
                  if (rawItem?.values && typeof rawItem.values === 'object') {
                    for (const [k, v] of Object.entries(rawItem.values)) {
                      if (PER_SAMPLE_FIELD_KEYS.has(k)) {
                        mValues[k] = v != null ? String(v) : '';
                      }
                    }
                  }
                  const mTables: Record<string, LabTableData> = {};
                  for (const key of meta.order) {
                    const block = meta.blocks[key];
                    if (!block?.table || !PER_SAMPLE_TABLE_KEYS.has(key)) continue;
                    const savedT = rawItem?.tables?.[key];
                    const defaultTimes = generateDefaultTimes(block, nextValues);
                    const usePerTimeZero =
                      ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(key);
                    mTables[key] = normalizeLabTable(
                      savedT,
                      defaultTimes,
                      usePerTimeZero
                    );
                    if (savedT && Array.isArray(savedT.times)) {
                      nextCustom.add(`s${mIdx + 1}_${key}`);
                    }
                  }
                  parsedMore.push({ values: mValues, tables: mTables });
                }
                setSamples(parsedSamples);
                setMoreSamples(parsedMore);
                setSelectedSampleIndex(0);
              } else {
                setSamples([]);
                setMoreSamples([]);
                setSelectedSampleIndex(0);
              }
            } else {
              setSamples([]);
              setMoreSamples([]);
              setSelectedSampleIndex(0);
            }
          } catch {
            setSamplesError('Samples could not be loaded');
            setSamples([]);
            setMoreSamples([]);
            setSelectedSampleIndex(0);
          }
        }

        setCustomTimedTables(nextCustom);

        // Photos
        const incomingPhotos = Array.isArray(res.photos) ? res.photos : [];
        const sortedPhotos = [...incomingPhotos].sort(
          (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0)
        );
        setPhotos(sortedPhotos);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load report.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [reportNo, meta, protocolCards]);

  // Warn before leaving page when there are unsaved changes or active uploads/builds
  useEffect(() => {
    if (!isDirty && !downloadPhase && !hasUploadingPhotos) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty, downloadPhase, hasUploadingPhotos]);

  const createEmptyMoreSample = useCallback(
    (currentValues: Record<string, string>): SampleMoreData => {
      const mTables: Record<string, LabTableData> = {};
      for (const key of meta.order) {
        const block = meta.blocks[key];
        if (!block?.table || !PER_SAMPLE_TABLE_KEYS.has(key)) continue;
        mTables[key] = createEmptyLabTable(
          generateDefaultTimes(block, currentValues),
          ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(key)
        );
      }
      return { values: {}, tables: mTables };
    },
    [meta]
  );

  const handleFieldChange = useCallback(
    (fieldKey: string, val: string) => {
      if (samplesActive && activeSampleIndex > 0 && isPerSampleField(fieldKey)) {
        const moreIdx = activeSampleIndex - 1;
        setMoreSamples((prev) =>
          prev.map((item, idx) =>
            idx === moreIdx
              ? { ...item, values: { ...item.values, [fieldKey]: val } }
              : item
          )
        );
        setIsDirty(true);
        return;
      }

      setValues((prev) => {
        const nextValues = { ...prev, [fieldKey]: val };

        // If YEL_HRS or HEAT_HRS changed, sync default times on untouched empty tables
        if (fieldKey === 'YEL_HRS' || fieldKey === 'HEAT_HRS') {
          setTables((prevTables) => {
            let changed = false;
            const nextTables = { ...prevTables };
            for (const key of meta.order) {
              const block = meta.blocks[key];
              if (!block?.table || block.table.times?.length) continue;
              if (getHoursFieldKeyForBlock(block) !== fieldKey) continue;
              if (customTimedTables.has(key)) continue;
              if (!isTableEmpty(prevTables[key])) continue;

              const newTimes = generateDefaultTimes(block, nextValues);
              nextTables[key] = createEmptyLabTable(
                newTimes,
                ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(key)
              );
              changed = true;
            }
            return changed ? nextTables : prevTables;
          });

          if (ENABLE_SAMPLES) {
            setMoreSamples((prevMore) => {
              if (prevMore.length === 0) return prevMore;
              let anyChanged = false;
              const nextMore = prevMore.map((item, mIdx) => {
                let itemChanged = false;
                const nextItemTables = { ...item.tables };
                for (const key of meta.order) {
                  const block = meta.blocks[key];
                  if (
                    !block?.table ||
                    block.table.times?.length ||
                    !PER_SAMPLE_TABLE_KEYS.has(key)
                  ) {
                    continue;
                  }
                  if (getHoursFieldKeyForBlock(block) !== fieldKey) continue;
                  if (customTimedTables.has(`s${mIdx + 1}_${key}`)) continue;
                  if (!isTableEmpty(item.tables[key])) continue;

                  const newTimes = generateDefaultTimes(block, nextValues);
                  nextItemTables[key] = createEmptyLabTable(
                    newTimes,
                    ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(key)
                  );
                  itemChanged = true;
                }
                if (itemChanged) {
                  anyChanged = true;
                  return { ...item, tables: nextItemTables };
                }
                return item;
              });
              return anyChanged ? nextMore : prevMore;
            });
          }
        }

        return nextValues;
      });
      setIsDirty(true);
    },
    [meta, customTimedTables, samplesActive, activeSampleIndex]
  );

  const cycleMode: SharedSeparateMode = SHARED_SEPARATE_MODE_V1
    ? normalizeSharedSeparateMode(values.CYCLE_MODE)
    : 'shared';
  const waterMode: SharedSeparateMode = SHARED_SEPARATE_MODE_V1
    ? normalizeSharedSeparateMode(values.WATER_MODE)
    : 'shared';

  const handleSharedSeparateModeChange = useCallback(
    (modeKey: 'CYCLE_MODE' | 'WATER_MODE', nextMode: SharedSeparateMode) => {
      const current = normalizeSharedSeparateMode(values[modeKey]);
      if (current === nextMode) return;
      setValues((prev) => ({ ...prev, [modeKey]: nextMode }));
      setIsDirty(true);
    },
    [values]
  );

  const handleTableChange = useCallback(
    (blockKey: string, nextTable: LabTableData) => {
      if (samplesActive && activeSampleIndex > 0 && isPerSampleTable(blockKey)) {
        const moreIdx = activeSampleIndex - 1;
        const customKey = `s${activeSampleIndex}_${blockKey}`;
        setMoreSamples((prev) =>
          prev.map((item, idx) => {
            if (idx !== moreIdx) return item;
            const old = item.tables[blockKey];
            if (
              old &&
              (old.times.length !== nextTable.times.length ||
                old.times.some((t, i) => t !== nextTable.times[i]))
            ) {
              setCustomTimedTables((prevCustom) => {
                const copy = new Set(prevCustom);
                copy.add(customKey);
                return copy;
              });
            }
            return {
              ...item,
              tables: { ...item.tables, [blockKey]: nextTable },
            };
          })
        );
        setIsDirty(true);
        return;
      }

      setTables((prev) => {
        const old = prev[blockKey];
        if (
          old &&
          (old.times.length !== nextTable.times.length ||
            old.times.some((t, i) => t !== nextTable.times[i]))
        ) {
          setCustomTimedTables((prevCustom) => {
            const copy = new Set(prevCustom);
            copy.add(blockKey);
            return copy;
          });
        }
        return { ...prev, [blockKey]: nextTable };
      });
      setIsDirty(true);
    },
    [samplesActive, activeSampleIndex]
  );

  function handleAddSample(name: string) {
    if (!samplesEnabled || samples.length >= MAX_SAMPLES || deleteJob) return;
    const nextSamples = [...samples, name];
    setSamples(nextSamples);
    if (nextSamples.length >= 2) {
      setMoreSamples((prev) => [...prev, createEmptyMoreSample(values)]);
      setIsDirty(true);
    }
  }

  function handleApplySamplePreset(names: string[]) {
    if (!samplesEnabled || samples.length > 0 || deleteJob) return;
    const sliced = names.slice(0, MAX_SAMPLES);
    setSamples(sliced);
    setMoreSamples(sliced.slice(1).map(() => createEmptyMoreSample(values)));
    setSelectedSampleIndex(0);
    setIsDirty(true);
  }

  function handleRenameSample(index: number, nextName: string) {
    if (!samplesEnabled || deleteJob) return;
    setSamples((prev) => prev.map((n, i) => (i === index ? nextName : n)));
    if (samples.length >= 2) {
      setIsDirty(true);
    }
  }

  function finalizeRemoveLastSample(removedSampleNumber: number) {
    if (removedSampleNumber <= 1) {
      // Never delete or overwrite sample 1's data when removing a lone draft sample name
      setSamples([]);
      setMoreSamples([]);
      setSelectedSampleIndex(0);
      return;
    }
    setSamples((prev) => prev.slice(0, removedSampleNumber - 1));
    setMoreSamples((prev) => prev.slice(0, removedSampleNumber - 2));
    setPhotos((prev) =>
      prev.filter(
        (p) =>
          p.slot === 'SYSTEM' ||
          parsePhotoSlotSampleNumber(p.slot) !== removedSampleNumber
      )
    );
    setSelectedSampleIndex((prev) =>
      Math.max(0, Math.min(prev, removedSampleNumber - 2))
    );
    setIsDirty(true);
  }

  async function runSamplePhotoDeleteStep(job: {
    sampleName: string;
    sampleNumber: number;
    queue: PhotoItem[];
    index: number;
    failedError: string | null;
  }) {
    if (!isMountedRef.current) return;
    if (job.index >= job.queue.length) {
      setDeleteJob(null);
      finalizeRemoveLastSample(job.sampleNumber);
      return;
    }

    setDeleteJob({ ...job, failedError: null });
    const target = job.queue[job.index];

    try {
      await apiDeletePhoto(sessionRef.current, target.id);
      if (!isMountedRef.current) return;
      photoQueueRef.current.removeCached(target.id);
      setPhotos((prev) => prev.filter((p) => p.id !== target.id));
      void runSamplePhotoDeleteStep({
        ...job,
        index: job.index + 1,
        failedError: null,
      });
    } catch (err) {
      if (!isMountedRef.current) return;
      setDeleteJob({
        ...job,
        failedError:
          err instanceof Error ? err.message : 'Failed to delete photo.',
      });
    }
  }

  function handleConfirmRemoveLastSample() {
    setConfirmRemoveLastOpen(false);
    if (samples.length === 0 || deleteJob) return;
    const removedSampleNumber = samples.length;
    const removedSampleName = samples[removedSampleNumber - 1];

    if (removedSampleNumber <= 1) {
      finalizeRemoveLastSample(1);
      return;
    }

    const targetPhotos = photos.filter(
      (p) =>
        p.slot !== 'SYSTEM' &&
        parsePhotoSlotSampleNumber(p.slot) === removedSampleNumber &&
        !p.uploading &&
        !p.id.startsWith('temp-')
    );

    if (targetPhotos.length === 0) {
      finalizeRemoveLastSample(removedSampleNumber);
      return;
    }

    void runSamplePhotoDeleteStep({
      sampleName: removedSampleName,
      sampleNumber: removedSampleNumber,
      queue: targetPhotos,
      index: 0,
      failedError: null,
    });
  }

  function handleRetryDeleteSamplePhoto() {
    if (!deleteJob || !deleteJob.failedError) return;
    void runSamplePhotoDeleteStep({ ...deleteJob, failedError: null });
  }

  function handleSkipDeleteSamplePhoto() {
    if (!deleteJob || !deleteJob.failedError) return;
    void runSamplePhotoDeleteStep({
      ...deleteJob,
      index: deleteJob.index + 1,
      failedError: null,
    });
  }

  function handleToggleSingleBlock(blockKey: string, nextOn: boolean) {
    const hasLinkedCycle =
      LINKED_BLOCKS_ON &&
      Boolean(meta.blocks['CYCLE']) &&
      Boolean(meta.blocks['CYCLE_ADH']);

    if (
      hasLinkedCycle &&
      blockKey === 'CYCLE_ADH' &&
      !nextOn &&
      (meta.blocks['CYCLE']?.always === true || enabledBlocks.has('CYCLE'))
    ) {
      return;
    }

    setEnabledBlocks((prev) => {
      const next = new Set(prev);
      if (nextOn) {
        next.add(blockKey);
        if (hasLinkedCycle && blockKey === 'CYCLE') {
          next.add('CYCLE_ADH');
        }
      } else {
        next.delete(blockKey);
        if (hasLinkedCycle && blockKey === 'CYCLE') {
          next.delete('CYCLE_ADH');
        }
      }
      return next;
    });
    if (nextOn) {
      const keysToInit =
        hasLinkedCycle && blockKey === 'CYCLE'
          ? [blockKey, 'CYCLE_ADH']
          : [blockKey];
      for (const keyToInit of keysToInit) {
        if (meta.blocks[keyToInit]?.table && !tables[keyToInit]) {
          const defaultTimes = generateDefaultTimes(
            meta.blocks[keyToInit],
            values
          );
          setTables((prev) => ({
            ...prev,
            [keyToInit]: createEmptyLabTable(
              defaultTimes,
              ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(keyToInit)
            ),
          }));
        }
      }
    }
    setIsDirty(true);
  }

  function handleSharedSlotMode(
    visKey: string,
    xrKey: string,
    mode: 'off' | 'visual' | 'xrite'
  ) {
    const hasLinkedCycle =
      LINKED_BLOCKS_ON &&
      Boolean(meta.blocks['CYCLE']) &&
      Boolean(meta.blocks['CYCLE_ADH']);

    setEnabledBlocks((prev) => {
      const next = new Set(prev);
      next.delete(visKey);
      next.delete(xrKey);
      if (mode === 'visual') next.add(visKey);
      if (mode === 'xrite') next.add(xrKey);
      if (hasLinkedCycle && (visKey === 'CYCLE' || xrKey === 'CYCLE')) {
        if (next.has('CYCLE')) {
          next.add('CYCLE_ADH');
        } else {
          next.delete('CYCLE_ADH');
        }
      }
      return next;
    });
    if (mode === 'xrite' && meta.blocks[xrKey]?.table && !tables[xrKey]) {
      const defaultTimes = generateDefaultTimes(meta.blocks[xrKey], values);
      setTables((prev) => ({
        ...prev,
        [xrKey]: createEmptyLabTable(
          defaultTimes,
          ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(xrKey)
        ),
      }));
    }
    setIsDirty(true);
  }

  const handleUpdateSlotPhotos = useCallback(
    (slot: string, updater: (prevSlotPhotos: PhotoItem[]) => PhotoItem[]) => {
      setSavedSinceChange(false);
      setPhotos((prevAll) => {
        const currentSlotPhotos = prevAll.filter((p) => p.slot === slot);
        const others = prevAll.filter((p) => p.slot !== slot);
        const nextSlotPhotos = updater(currentSlotPhotos);
        return [...others, ...nextSlotPhotos];
      });
    },
    []
  );

  function serializeTableForSave(
    key: string,
    block: BlockMeta,
    sourceTable: LabTableData | undefined
  ): LabTableData {
    const usePerTimeZero = ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(key);
    const t =
      sourceTable ??
      createEmptyLabTable(generateDefaultTimes(block, values), usePerTimeZero);
    if (usePerTimeZero) {
      const outRows = t.times.map((_, idx) => {
        const r = t.rows[idx];
        const rowBase = r?.base
          ? {
              L: sanitizeLabValueForSave(r.base.L),
              a: sanitizeLabValueForSave(r.base.a),
              b: sanitizeLabValueForSave(r.base.b),
            }
          : { L: '', a: '', b: '' };
        return {
          L: sanitizeLabValueForSave(r?.L),
          a: sanitizeLabValueForSave(r?.a),
          b: sanitizeLabValueForSave(r?.b),
          base: rowBase,
        };
      });
      const firstBase = outRows[0]?.base
        ? { ...outRows[0].base }
        : {
            L: sanitizeLabValueForSave(t.base.L),
            a: sanitizeLabValueForSave(t.base.a),
            b: sanitizeLabValueForSave(t.base.b),
          };
      return {
        times: [...t.times],
        base: firstBase,
        rows: outRows,
      };
    }
    return {
      times: [...t.times],
      base: {
        L: sanitizeLabValueForSave(t.base.L),
        a: sanitizeLabValueForSave(t.base.a),
        b: sanitizeLabValueForSave(t.base.b),
      },
      rows: t.times.map((_, idx) => ({
        L: sanitizeLabValueForSave(t.rows[idx]?.L),
        a: sanitizeLabValueForSave(t.rows[idx]?.a),
        b: sanitizeLabValueForSave(t.rows[idx]?.b),
      })),
    };
  }

  function buildResultsPayload(): SavedResults {
    const orderedBlocks = meta.order.filter(
      (key) => meta.blocks[key]?.always || enabledBlocks.has(key)
    );

    const outTables: Record<string, LabTableData> = {};
    for (const key of orderedBlocks) {
      const block = meta.blocks[key];
      if (!block?.table) continue;
      outTables[key] = serializeTableForSave(key, block, tables[key]);
    }

    const outValues: Record<string, string> = { ...values };
    if (SHARED_SEPARATE_MODE_V1) {
      outValues.CYCLE_MODE = normalizeSharedSeparateMode(outValues.CYCLE_MODE);
      outValues.WATER_MODE = normalizeSharedSeparateMode(outValues.WATER_MODE);
    }

    const payload: SavedResults = {
      size,
      blocks: orderedBlocks,
      values: outValues,
      tables: outTables,
    };

    if (ENABLE_SAMPLES && !samplesError) {
      if (samples.length >= 2) {
        payload.samples = [...samples];
        const outMore: SampleMoreData[] = [];
        for (let mIdx = 0; mIdx < samples.length - 1; mIdx++) {
          const item = moreSamples[mIdx];
          const mValues: Record<string, string> = {};
          if (item?.values) {
            for (const [k, v] of Object.entries(item.values)) {
              if (PER_SAMPLE_FIELD_KEYS.has(k) && v !== undefined) {
                mValues[k] = v;
              }
            }
          }
          const mTables: Record<string, LabTableData> = {};
          for (const key of orderedBlocks) {
            const block = meta.blocks[key];
            if (!block?.table || !PER_SAMPLE_TABLE_KEYS.has(key)) continue;
            mTables[key] = serializeTableForSave(key, block, item?.tables?.[key]);
          }
          outMore.push({ values: mValues, tables: mTables });
        }
        payload.more = outMore;
      } else {
        payload.samples = [];
      }
    }

    return payload;
  }

  async function performSave(): Promise<boolean> {
    if (saving || downloadPhase !== null || deleteJob !== null) return false;
    setError(null);
    const payload = buildResultsPayload();
    if (
      ENABLE_SAMPLES &&
      JSON.stringify(payload).length > MAX_SAVED_RESULTS_CHARS
    ) {
      setError(
        'Too much data to save. Remove a sample or shorten the entries.'
      );
      return false;
    }
    setSaving(true);
    try {
      await apiSaveResults(sessionRef.current, reportNo, payload);
      setIsDirty(false);
      setSavedTime(formatCurrentTime());
      setSavedSinceChange(true);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save results.');
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleDownloadWord() {
    if (downloadPhase !== null || saving || loading || deleteJob !== null) return;
    setError(null);

    try {
      // Silently save first when user taps Download without tapping Save first
      if (isDirty || !savedSinceChange) {
        const payload = buildResultsPayload();
        if (
          ENABLE_SAMPLES &&
          JSON.stringify(payload).length > MAX_SAVED_RESULTS_CHARS
        ) {
          setError(
            'Too much data to save. Remove a sample or shorten the entries.'
          );
          return;
        }
        setDownloadPhase('saving');
        try {
          await apiSaveResults(sessionRef.current, reportNo, payload);
          setIsDirty(false);
          setSavedTime(formatCurrentTime());
          setSavedSinceChange(true);
        } catch {
          setError('Save failed, please try again');
          return;
        }
      }

      setDownloadPhase('preparing');
      const res = await apiBuildReport(sessionRef.current, reportNo, 'docx');
      if (!res.data) {
        throw new Error('Server did not return report file data.');
      }
      const mime =
        res.mime ||
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      const fileName = res.fileName || `${reportNo}.docx`;
      const blob = base64ToBlob(res.data, mime);
      downloadBlob(blob, fileName);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to build report.');
    } finally {
      setDownloadPhase(null);
    }
  }

  function handleBackClick() {
    if (isDirty) {
      setConfirmBackOpen(true);
      return;
    }
    onBack();
  }

  const isBusy = saving || downloadPhase !== null || deleteJob !== null;
  const generalEntries = Object.entries(general);
  const warnings = Array.isArray(suggest.warnings)
    ? suggest.warnings.filter((w) => w && String(w).trim() !== '')
    : [];

  const maxVisibleSampleNumber = samplesActive ? samples.length : 1;

  function getSlotPhotos(slot: string): PhotoItem[] {
    return photos
      .filter((p) => {
        if (p.slot !== slot) return false;
        if (ENABLE_SAMPLES && slot !== 'SYSTEM') {
          return parsePhotoSlotSampleNumber(p.slot) <= maxVisibleSampleNumber;
        }
        return true;
      })
      .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  }

  function getFieldDisplayValue(fieldKey: string): string {
    if (samplesActive && activeSampleIndex > 0 && isPerSampleField(fieldKey)) {
      return moreSamples[activeSampleIndex - 1]?.values?.[fieldKey] ?? '';
    }
    return values[fieldKey] ?? '';
  }

  function getTableDisplayData(blockKey: string, block: BlockMeta): LabTableData {
    const usePerTimeZero = ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(blockKey);
    if (samplesActive && activeSampleIndex > 0 && isPerSampleTable(blockKey)) {
      return (
        moreSamples[activeSampleIndex - 1]?.tables?.[blockKey] ??
        createEmptyLabTable(generateDefaultTimes(block, values), usePerTimeZero)
      );
    }
    return (
      tables[blockKey] ??
      createEmptyLabTable(generateDefaultTimes(block, values), usePerTimeZero)
    );
  }

  function renderBlockBody(blockKey: string, block: BlockMeta) {
    const fields = Array.isArray(block.fields) ? block.fields : [];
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

    const visibleFields = hideSharedOnSecondarySample
      ? fields.filter(([fieldKey]) => {
          if (isCycleMain && fieldKey === 'CYCLE_RESULT') return false;
          if (isWaterMain && fieldKey === 'WATER_RESULT') return false;
          if (isWaterAdh && fieldKey === 'WATER_ADH_RESULT') return false;
          return true;
        })
      : fields;

    const hidePhotoSlot = hideSharedOnSecondarySample;
    const effectiveSlot = hidePhotoSlot
      ? ''
      : block.slot && samplesEnabled
        ? getSampleSlotName(block.slot, activeSampleIndex, samplesActive)
        : block.slot;
    const samplePhotoCaption =
      samplesActive && block.slot && block.slot !== 'SYSTEM'
        ? isSharedModeBlock
          ? 'Shared photos for all samples.'
          : `Photos of ${activeSampleName}. A photo shared by all samples: add it under the first sample.`
        : undefined;
    const firstSampleName = samples[0] ?? 'sample 1';

    return (
      <div className="mt-4 space-y-4">
        {showModeSwitch && (
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="radiogroup"
              aria-label={`${block.label} sample mode`}
              className="flex flex-wrap items-center gap-1.5"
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
                    onClick={() => handleSharedSeparateModeChange(modeKey, opt)}
                    className={`${
                      selected ? 'glass-pill-active' : 'glass-pill'
                    } px-3 py-1 text-[12px] font-medium whitespace-nowrap shrink-0`}
                  >
                    {optLabel}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {hideSharedOnSecondarySample && (
          <p className="text-[12px] text-[#86868b]">
            {isWaterAdh
              ? `Shared across samples — adhesion result and photos are under ${firstSampleName}.`
              : `Shared across samples — result and photos are under ${firstSampleName}.`}
          </p>
        )}

        {visibleFields.length > 0 && (
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {visibleFields.map(([fieldKey, label]) => {
              const sampleSuffix =
                samplesActive && isPerSampleField(fieldKey)
                  ? `_s${activeSampleIndex + 1}`
                  : '';
              const rawKey = `${blockKey}_${fieldKey}${sampleSuffix}`;
              const fallbackId = `field-${blockKey}-${fieldKey}${sampleSuffix}`;
              return (
                <div key={fieldKey} className="flex flex-col gap-1.5">
                  <label
                    htmlFor={getForgetfulFieldId(rawKey, fallbackId)}
                    className="px-1 text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b]"
                  >
                    {label}
                  </label>
                  <input
                    {...getForgetfulInputAttrs(rawKey, fallbackId)}
                    type="text"
                    value={getFieldDisplayValue(fieldKey)}
                    onChange={(e) => handleFieldChange(fieldKey, e.target.value)}
                    placeholder={`Enter ${label.toLowerCase()}`}
                    className="glass-input h-10 w-full px-3.5 text-[16px] sm:text-[13px] placeholder:text-[#86868b]"
                  />
                </div>
              );
            })}
          </div>
        )}

        {block.table &&
          (ENABLE_PER_TIME_ZERO && isPerTimeZeroBlock(blockKey) ? (
            <PerTimeZeroLabTable
              key={
                samplesActive && isPerSampleTable(blockKey)
                  ? `${blockKey}-s${activeSampleIndex}`
                  : blockKey
              }
              blockKey={blockKey}
              tableMeta={block.table}
              data={getTableDisplayData(blockKey, block)}
              onChange={(next) => handleTableChange(blockKey, next)}
            />
          ) : (
            <LabTable
              key={
                samplesActive && isPerSampleTable(blockKey)
                  ? `${blockKey}-s${activeSampleIndex}`
                  : blockKey
              }
              blockKey={blockKey}
              tableMeta={block.table}
              data={getTableDisplayData(blockKey, block)}
              onChange={(next) => handleTableChange(blockKey, next)}
            />
          ))}

        {effectiveSlot && (
          <PhotoSlotArea
            key={samplesActive ? effectiveSlot : block.slot}
            session={session}
            reportNo={reportNo}
            slot={effectiveSlot}
            photos={getSlotPhotos(effectiveSlot)}
            photoQueue={photoQueueRef.current}
            onUpdateSlotPhotos={handleUpdateSlotPhotos}
            onError={(msg) => setError(msg)}
            sampleCaption={samplePhotoCaption}
          />
        )}
      </div>
    );
  }

  const deleteProgress: SampleDeleteProgress | null = deleteJob
    ? {
        sampleName: deleteJob.sampleName,
        current: Math.min(deleteJob.index + 1, deleteJob.queue.length),
        total: deleteJob.queue.length,
        failedError: deleteJob.failedError,
      }
    : null;

  const lastSampleName =
    samples.length > 0 ? samples[samples.length - 1] : '';

  const showQuickEntry =
    QUICK_ENTRY_PHONE_ON && isPhoneViewport && quickEntryMode;

  if (showQuickEntry) {
    return (
      <>
        <QuickEntryPhoneView
          session={session}
          reportNo={reportNo}
          general={general}
          loading={loading}
          error={error}
          onError={setError}
          activeTests={activeQuickTests}
          samples={samples}
          samplesActive={samplesActive}
          samplesEnabled={samplesEnabled}
          activeSampleIndex={activeSampleIndex}
          activeSampleName={activeSampleName}
          onSelectSample={(idx) => setSelectedSampleIndex(idx)}
          cycleMode={cycleMode}
          waterMode={waterMode}
          onSharedSeparateModeChange={handleSharedSeparateModeChange}
          getFieldDisplayValue={getFieldDisplayValue}
          onFieldChange={handleFieldChange}
          getTableDisplayData={getTableDisplayData}
          onTableChange={handleTableChange}
          getSlotPhotos={getSlotPhotos}
          photoQueue={photoQueueRef.current}
          onUpdateSlotPhotos={handleUpdateSlotPhotos}
          saving={saving}
          isDirty={isDirty}
          savedTime={savedTime}
          onSave={performSave}
          onBackClick={handleBackClick}
          onSwitchToFullView={() => setQuickEntryMode(false)}
        />

        <ConfirmDialog
          open={confirmBackOpen}
          title="Unsaved changes"
          message="You have unsaved changes in this report. Would you like to save before leaving?"
          confirmLabel="Save & leave"
          secondaryLabel="Discard"
          onConfirm={async () => {
            setConfirmBackOpen(false);
            const ok = await performSave();
            if (ok) onBack();
          }}
          onSecondary={() => {
            setConfirmBackOpen(false);
            onBack();
          }}
          onCancel={() => setConfirmBackOpen(false)}
        />
      </>
    );
  }

  return (
    <div className="min-h-dvh flex flex-col pb-12">
      {/* Top Sticky Liquid Glass Nav */}
      <header
        ref={headerRef}
        className={
          ENABLE_NEW_LIST
            ? 'glass-nav mx-auto w-[calc(100%-2rem)] sm:w-[calc(100%-3rem)] lg:w-[calc(100%-4rem)] max-w-[1376px] mt-3 px-4 sm:px-6 py-3'
            : 'sticky top-0 z-30 bg-[#00227A] text-white shadow-sm'
        }
      >
        <div
          className={
            ENABLE_NEW_LIST
              ? 'flex flex-wrap items-center justify-between gap-2.5'
              : 'mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-3 sm:px-4'
          }
        >
          {/* Left: Back + Report number */}
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={handleBackClick}
              className={
                ENABLE_NEW_LIST
                  ? 'glass-pill inline-flex items-center gap-1.5 px-3.5 py-1.5 text-[13px] font-medium shrink-0 whitespace-nowrap'
                  : 'flex min-h-[40px] items-center gap-1 rounded-full px-3 py-1.5 text-[13px] font-medium text-white hover:bg-white/15 shrink-0 whitespace-nowrap'
              }
            >
              <ArrowLeft
                className={`h-3.5 w-3.5 ${ENABLE_NEW_LIST ? 'text-[#525257]' : ''}`}
                aria-hidden="true"
              />
              <span>Back</span>
            </button>

            <h1
              className={`truncate text-[16px] sm:text-[17px] font-semibold tracking-[-0.01em] font-mono-num ${
                ENABLE_NEW_LIST ? 'text-[#1d1d1f]' : 'text-white'
              }`}
            >
              {reportNo}
            </h1>
          </div>

          {/* Right: Quick entry (phones only) + Save + Word Download button */}
          <div className="flex items-center gap-2 shrink-0">
            {QUICK_ENTRY_PHONE_ON && isPhoneViewport && (
              <button
                type="button"
                onClick={() => setQuickEntryMode(true)}
                className="glass-pill inline-flex h-9 items-center px-3 text-[13px] font-semibold text-[#00227A] whitespace-nowrap"
              >
                Quick entry
              </button>
            )}
            <button
              type="button"
              onClick={() => void performSave()}
              disabled={loading || isBusy}
              className="glass-btn-primary relative inline-flex h-9 items-center gap-1.5 px-4 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : savedTime && !isDirty ? (
                <Check className="h-3.5 w-3.5 text-[#34c759]" aria-hidden="true" />
              ) : (
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>
                {saving
                  ? 'Saving...'
                  : savedTime && !isDirty
                    ? `Saved ${savedTime}`
                    : 'Save'}
              </span>
              {isDirty && (
                <span
                  title="Unsaved changes"
                  aria-label="Unsaved changes"
                  className="ml-0.5 inline-block h-2 w-2 rounded-full bg-[#ff9500] ring-2 ring-white"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleDownloadWord()}
              disabled={loading || isBusy || hasUploadingPhotos}
              className="glass-btn-secondary inline-flex h-9 items-center gap-1.5 px-4 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
            >
              {downloadPhase ? (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin text-[#00227A]"
                  aria-hidden="true"
                />
              ) : (
                <Download className="h-3.5 w-3.5 text-[#525257]" aria-hidden="true" />
              )}
              <span>
                {downloadPhase === 'saving'
                  ? 'Saving...'
                  : downloadPhase === 'preparing'
                    ? 'Preparing file...'
                    : 'Download'}
              </span>
            </button>
          </div>
        </div>
      </header>

      {/* Sticky Editing Tabs Bar (shown only when 2+ samples are active) */}
      {!loading && samplesActive && (
        <SamplesErrorBoundary
          onError={() => {
            setSamplesError('Samples could not be loaded');
            setSelectedSampleIndex(0);
          }}
        >
          <div
            className="sticky z-20 mx-auto w-[calc(100%-2rem)] sm:w-[calc(100%-3rem)] lg:w-[calc(100%-4rem)] max-w-[1376px] mt-2"
            style={{
              top: `${ENABLE_NEW_LIST ? headerHeight + 18 : headerHeight + 8}px`,
            }}
          >
            <div className="glass-panel flex items-center gap-2 px-3.5 sm:px-5 py-2 overflow-x-auto">
              <span className="shrink-0 text-[12px] font-medium text-[#525257] whitespace-nowrap">
                Editing:
              </span>
              <div
                role="tablist"
                aria-label="Editing sample"
                className="flex min-w-0 items-center gap-1.5"
              >
                {samples.map((name, idx) => {
                  const active = activeSampleIndex === idx;
                  return (
                    <button
                      key={`${idx}-${name}`}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setSelectedSampleIndex(idx)}
                      className={`${
                        active ? 'glass-pill-active' : 'glass-pill'
                      } shrink-0 px-3.5 py-1.5 text-[12px] font-medium whitespace-nowrap`}
                    >
                      {name}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </SamplesErrorBoundary>
      )}

      <main className="mx-auto w-full max-w-[1040px] flex-1 space-y-6 px-4 sm:px-6 pt-6">
        {/* Building report status banner */}
        {downloadPhase === 'preparing' && (
          <div
            role="status"
            className="glass-panel flex items-center gap-3 px-4 py-3.5 text-[13px] font-medium text-[#1d1d1f]"
          >
            <Loader2
              className="h-4 w-4 shrink-0 animate-spin text-[#00227A]"
              aria-hidden="true"
            />
            <span>Building report... this can take 10 to 40 seconds</span>
          </div>
        )}

        {/* Red error banner */}
        {error && (
          <ErrorBanner message={error} onDismiss={() => setError(null)} />
        )}

        {loading ? (
          <div className="glass-panel flex min-h-[320px] flex-col items-center justify-center p-10">
            <div
              className="h-8 w-8 animate-spin rounded-full border-2 border-[#00227A]/25 border-t-[#00227A]"
              aria-hidden="true"
            />
            <p className="mt-4 text-[15px] font-semibold text-[#1d1d1f]">
              Loading report {reportNo}...
            </p>
          </div>
        ) : (
          <>
            {/* SECTION A: General information */}
            <section aria-labelledby="section-general" className="glass-panel p-5 sm:p-6">
              <h2
                id="section-general"
                className="mb-4 text-[15px] font-semibold tracking-[-0.01em] text-[#1d1d1f]"
              >
                General information
              </h2>

              {generalEntries.length === 0 ? (
                <div className="glass-inset px-4 py-6 text-center text-[13px] text-[#86868b]">
                  No general information available.
                </div>
              ) : (
                <div className="glass-table-wrap overflow-hidden">
                  <dl className="grid grid-cols-1 divide-y divide-black/[0.06] sm:grid-cols-2 sm:divide-y-0">
                    {generalEntries.map(([key, val]) => (
                      <div
                        key={key}
                        className="px-4 py-3 sm:border-b sm:border-black/[0.06]"
                      >
                        <dt className="text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b]">
                          {key}
                        </dt>
                        <dd className="mt-0.5 text-[13px] font-medium text-[#1d1d1f] break-words">
                          {val == null || String(val).trim() === ''
                            ? '—'
                            : String(val)}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}

              <div className="mt-5 grid grid-cols-1 gap-4 border-t border-black/[0.06] pt-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={getForgetfulFieldId('size', 'report-size')}
                    className="px-1 text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b]"
                  >
                    Size (cm)
                  </label>
                  <input
                    {...getForgetfulInputAttrs('size', 'report-size')}
                    type="text"
                    value={size}
                    onChange={(e) => {
                      setSize(e.target.value);
                      setIsDirty(true);
                    }}
                    placeholder="Enter panel size in cm"
                    className="glass-input h-10 w-full px-3.5 text-[16px] sm:text-[13px] placeholder:text-[#86868b]"
                  />
                </div>
              </div>
            </section>

            {/* SECTION B: Finishing system sheet */}
            <section aria-labelledby="section-system" className="glass-panel p-5 sm:p-6">
              <h2
                id="section-system"
                className="mb-4 text-[15px] font-semibold tracking-[-0.01em] text-[#1d1d1f]"
              >
                Finishing system sheet
              </h2>

              <div className="[&>div]:border-t-0 [&>div]:pt-0">
                <PhotoSlotArea
                  session={session}
                  reportNo={reportNo}
                  slot="SYSTEM"
                  photos={getSlotPhotos('SYSTEM')}
                  photoQueue={photoQueueRef.current}
                  onUpdateSlotPhotos={handleUpdateSlotPhotos}
                  onError={(msg) => setError(msg)}
                />
              </div>
              <p className="mt-3 text-[12px] text-[#86868b]">
                Each photo is printed as one full page in the report. The order here is the page order.
              </p>
            </section>

            {/* SECTION C: Testing protocol */}
            <section aria-labelledby="section-protocol" className="space-y-4">
              <h2
                id="section-protocol"
                className="px-1 text-[15px] font-semibold tracking-[-0.01em] text-[#1d1d1f]"
              >
                Testing protocol
              </h2>

              {/* Suggest warnings banner */}
              {warnings.length > 0 && (
                <div
                  role="status"
                  className="rounded-[14px] border border-[#ff9500]/30 bg-[#ff9500]/[0.1] px-4 py-3 text-[13px] text-[#1d1d1f]"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0 text-[#ff9500]"
                      aria-hidden="true"
                    />
                    <div className="space-y-1">
                      {warnings.map((w, idx) => (
                        <p key={idx} className="leading-relaxed">
                          {w}
                        </p>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {/* Samples card above the first test card */}
              {ENABLE_SAMPLES &&
                (samplesError ? (
                  <p className="px-1 text-[12px] font-medium text-[#ff3b30]">
                    {samplesError}
                  </p>
                ) : (
                  <SamplesErrorBoundary
                    onError={() => {
                      setSamplesError('Samples could not be loaded');
                      setSelectedSampleIndex(0);
                    }}
                  >
                    <SamplesCard
                      samples={samples}
                      selectedSampleIndex={
                        samples.length > 0
                          ? Math.min(selectedSampleIndex, samples.length - 1)
                          : 0
                      }
                      deleteProgress={deleteProgress}
                      onSelectSample={(idx) => setSelectedSampleIndex(idx)}
                      onAddSample={handleAddSample}
                      onRenameSample={handleRenameSample}
                      onRequestRemoveLast={() => {
                        if (samples.length > 0 && !deleteJob) {
                          setConfirmRemoveLastOpen(true);
                        }
                      }}
                      onApplyPreset={handleApplySamplePreset}
                      onRetryDeletePhoto={handleRetryDeleteSamplePhoto}
                      onSkipDeletePhoto={handleSkipDeleteSamplePhoto}
                    />
                  </SamplesErrorBoundary>
                ))}

              <div className="space-y-4">
                {protocolCards.map((card) => {
                  if (card.kind === 'shared-slot') {
                    const mode: 'off' | 'visual' | 'xrite' = enabledBlocks.has(
                      card.xrKey
                    )
                      ? 'xrite'
                      : enabledBlocks.has(card.visKey)
                        ? 'visual'
                        : 'off';

                    const activeKey =
                      mode === 'xrite'
                        ? card.xrKey
                        : mode === 'visual'
                          ? card.visKey
                          : null;
                    const activeBlock = activeKey ? meta.blocks[activeKey] : null;
                    const showSamplePill =
                      samplesActive &&
                      Boolean(
                        activeKey &&
                          activeBlock &&
                          blockHasPerSampleContent(activeKey, activeBlock)
                      );

                    return (
                      <div
                        key={`slot-${card.slot}`}
                        className="glass-panel p-5 sm:p-6"
                      >
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-[#1d1d1f]">
                              {activeBlock ? activeBlock.label : card.title}
                            </h3>
                            {showSamplePill && (
                              <span className="inline-flex items-center rounded-full bg-[#00227A] px-2.5 py-0.5 text-[11px] font-medium text-white whitespace-nowrap">
                                {activeSampleName}
                              </span>
                            )}
                          </div>

                          {/* 3-way selector: Off / Visual / X-rite */}
                          <div
                            role="radiogroup"
                            aria-label={`${card.title} mode`}
                            className="flex flex-wrap items-center gap-1.5"
                          >
                            {(
                              [
                                ['off', 'Off'],
                                ['visual', 'Visual'],
                                ['xrite', 'X-rite'],
                              ] as const
                            ).map(([value, label]) => {
                              const selected = mode === value;
                              return (
                                <button
                                  key={value}
                                  type="button"
                                  role="radio"
                                  aria-checked={selected}
                                  onClick={() =>
                                    handleSharedSlotMode(
                                      card.visKey,
                                      card.xrKey,
                                      value
                                    )
                                  }
                                  className={`${
                                    selected
                                      ? value === 'off'
                                        ? 'rounded-full bg-white/90 border border-black/[0.12] text-[#1d1d1f] font-semibold shadow-xs transition-colors'
                                        : 'glass-pill-active'
                                      : 'glass-pill'
                                  } px-3.5 py-1.5 text-[13px] font-medium whitespace-nowrap shrink-0`}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {activeKey && activeBlock && renderBlockBody(activeKey, activeBlock)}
                      </div>
                    );
                  }

                  // Single block card
                  const { blockKey, block } = card;
                  const isAlways = block.always === true;
                  const isOn = isAlways || enabledBlocks.has(blockKey);
                  const isLockedByCycle =
                    LINKED_BLOCKS_ON &&
                    blockKey === 'CYCLE_ADH' &&
                    Boolean(meta.blocks['CYCLE']) &&
                    (meta.blocks['CYCLE']?.always === true ||
                      enabledBlocks.has('CYCLE'));
                  const isSharedOnlyCard =
                    SHARED_SEPARATE_MODE_V1 &&
                    samplesActive &&
                    ((blockKey === 'CYCLE' && cycleMode === 'shared') ||
                      ((isWaterMainBlock(blockKey, block) ||
                        blockKey === 'WATER_ADH') &&
                        waterMode === 'shared'));
                  const showSamplePill =
                    samplesActive &&
                    isOn &&
                    !isSharedOnlyCard &&
                    blockHasPerSampleContent(blockKey, block);

                  return (
                    <div
                      key={blockKey}
                      className="glass-panel p-5 sm:p-6"
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-[#1d1d1f]">
                            {block.label}
                          </h3>
                          {showSamplePill && (
                            <span className="inline-flex items-center rounded-full bg-[#00227A] px-2.5 py-0.5 text-[11px] font-medium text-white whitespace-nowrap">
                              {activeSampleName}
                            </span>
                          )}
                          {isLockedByCycle && (
                            <span className="text-[12px] font-medium text-[#6e6e73]">
                              Required for Hot &amp; Cold
                            </span>
                          )}
                        </div>

                        {isAlways ? (
                          <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b] whitespace-nowrap">
                            Always included
                          </span>
                        ) : (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={isOn}
                            aria-disabled={isLockedByCycle}
                            disabled={isLockedByCycle}
                            aria-label={`Toggle ${block.label}`}
                            onClick={() => {
                              if (isLockedByCycle) return;
                              handleToggleSingleBlock(blockKey, !isOn);
                            }}
                            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#00227A] ${
                              isLockedByCycle
                                ? 'cursor-not-allowed opacity-65'
                                : 'cursor-pointer'
                            } ${isOn ? 'bg-[#00227A]' : 'bg-black/15'}`}
                          >
                            <span
                              className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform ${
                                isOn ? 'translate-x-[22px]' : 'translate-x-[2px]'
                              }`}
                            />
                          </button>
                        )}
                      </div>

                      {isOn && renderBlockBody(blockKey, block)}
                    </div>
                  );
                })}
              </div>
            </section>
          </>
        )}
      </main>

      {/* Unsaved changes dialog when pressing Back */}
      <ConfirmDialog
        open={confirmBackOpen}
        title="Unsaved changes"
        message="You have unsaved changes in this report. Would you like to save before leaving?"
        confirmLabel="Save & leave"
        secondaryLabel="Discard"
        onConfirm={async () => {
          setConfirmBackOpen(false);
          const ok = await performSave();
          if (ok) onBack();
        }}
        onSecondary={() => {
          setConfirmBackOpen(false);
          onBack();
        }}
        onCancel={() => setConfirmBackOpen(false)}
      />

      {/* Confirm removing the last sample */}
      <ConfirmDialog
        open={confirmRemoveLastOpen}
        title="Remove sample"
        message={`Remove ${lastSampleName}? Its numbers and photos will be deleted.`}
        confirmLabel="Remove"
        confirmVariant="danger"
        onConfirm={handleConfirmRemoveLastSample}
        onCancel={() => setConfirmRemoveLastOpen(false)}
      />
    </div>
  );
}
