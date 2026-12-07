import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckSquare,
  ChevronRight,
  Download,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  ApiError,
  ENABLE_BATCH,
  ENABLE_FORMAT_CHOICE,
  ENABLE_NEW_LIST,
  apiBuildReport,
  apiList,
  getForgetfulInputAttrs,
} from '../api';
import type { BuildReportFormat, ReportListRow } from '../types';
import { base64ToBlob, downloadBlob } from '../utils/imageProcessing';
import { ErrorBanner } from './ErrorBanner';

export const BATCH_PARALLEL = true;
export const BATCH_CONCURRENCY = 3;
export const SHOW_UNSENT_ONLY_BY_DEFAULT = true;

const COMPANY_LOGO_URL =
  'https://res.cloudinary.com/dorqvdstv/image/upload/v1785116299/AN_Logo_Color_xzz9l2.png';
const JSZIP_CDN_URL =
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
const DEFAULT_ROW_LIMIT = 20;
const SEARCH_ROW_LIMIT = 50;
const MAX_BATCH_REPORTS = 10;
const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';

const FORMAT_OPTIONS: { value: BuildReportFormat; label: string }[] = [
  { value: 'docx', label: 'Word (.docx)' },
  { value: 'pdf', label: 'PDF (.pdf)' },
  { value: 'both', label: 'Both (.docx + .pdf)' },
];

interface JSZipInstance {
  file: (name: string, data: Blob) => void;
  generateAsync: (options: { type: 'blob' }) => Promise<Blob>;
}

type JSZipConstructor = new () => JSZipInstance;

interface WindowWithJSZip extends Window {
  JSZip?: JSZipConstructor;
}

interface ListScreenProps {
  session: string;
  onSelectReport: (reportNo: string) => void;
  onLogout: () => void;
}

function extractNumberParts(reportNo: string): number[] {
  const matches = String(reportNo || '').match(/\d+/g);
  if (!matches) return [];
  return matches.map((part) => Number.parseInt(part, 10));
}

function isRowSent(row: ReportListRow): boolean {
  return (row as ReportListRow & { sent?: unknown }).sent === true;
}

function compareVncaDesc(a: ReportListRow, b: ReportListRow): number {
  const aParts = extractNumberParts(a.reportNo);
  const bParts = extractNumberParts(b.reportNo);

  if (aParts.length > 0 && bParts.length === 0) return -1;
  if (aParts.length === 0 && bParts.length > 0) return 1;

  const maxLen = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < maxLen; i++) {
    const av = aParts[i] ?? -1;
    const bv = bParts[i] ?? -1;
    if (av !== bv) {
      return bv - av;
    }
  }

  return String(b.reportNo || '').localeCompare(
    String(a.reportNo || ''),
    undefined,
    { numeric: true, sensitivity: 'base' }
  );
}

function formatTodayYmd(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function loadJSZip(): Promise<JSZipConstructor | null> {
  const win = window as WindowWithJSZip;
  if (typeof win.JSZip === 'function') {
    return Promise.resolve(win.JSZip);
  }

  return new Promise((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${JSZIP_CDN_URL}"]`
    );

    const finish = () => {
      resolve(typeof win.JSZip === 'function' ? win.JSZip : null);
    };

    const timer = window.setTimeout(finish, 8000);

    const onLoad = () => {
      window.clearTimeout(timer);
      finish();
    };
    const onError = () => {
      window.clearTimeout(timer);
      resolve(null);
    };

    if (existing) {
      existing.addEventListener('load', onLoad, { once: true });
      existing.addEventListener('error', onError, { once: true });
      // In case the script already finished loading before listener attachment
      if (typeof win.JSZip === 'function') {
        onLoad();
      }
      return;
    }

    const script = document.createElement('script');
    script.src = JSZIP_CDN_URL;
    script.async = true;
    script.onload = onLoad;
    script.onerror = onError;
    document.head.appendChild(script);
  });
}

function makeUniqueFileName(rawName: string, usedNames: Set<string>): string {
  const clean = rawName.trim() || 'Report.docx';
  if (!usedNames.has(clean)) {
    usedNames.add(clean);
    return clean;
  }
  const dotIdx = clean.lastIndexOf('.');
  const base = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  const ext = dotIdx > 0 ? clean.slice(dotIdx) : '';
  let counter = 2;
  let candidate = `${base}_${counter}${ext}`;
  while (usedNames.has(candidate)) {
    counter += 1;
    candidate = `${base}_${counter}${ext}`;
  }
  usedNames.add(candidate);
  return candidate;
}

interface BuiltDownloadFile {
  fileName: string;
  blob: Blob;
}

function validateBuiltFile(
  file: { fileName?: string; mime?: string; data?: string } | undefined,
  expectedExt: '.docx' | '.pdf',
  fallbackMime: string
): BuiltDownloadFile | null {
  if (!file || typeof file.data !== 'string' || !file.data) return null;
  const trimmedName =
    typeof file.fileName === 'string' ? file.fileName.trim() : '';
  if (!trimmedName || !trimmedName.toLowerCase().endsWith(expectedExt)) {
    return null;
  }
  try {
    const blob = base64ToBlob(file.data, file.mime || fallbackMime);
    return { fileName: trimmedName, blob };
  } catch {
    return null;
  }
}

function alignMatchingPdfName(
  docxFile: BuiltDownloadFile,
  pdfFile: BuiltDownloadFile
): BuiltDownloadFile {
  const docxBase = docxFile.fileName.slice(0, -5);
  const pdfBase = pdfFile.fileName.slice(0, -4);
  if (docxBase && docxBase !== pdfBase) {
    return { ...pdfFile, fileName: `${docxBase}.pdf` };
  }
  return pdfFile;
}

interface SingleReportBuildResult {
  files: BuiltDownloadFile[];
  failedLabels: string[];
}

function isNeedLoginError(err: unknown): boolean {
  if (err instanceof ApiError && err.needLogin === true) {
    return true;
  }
  return Boolean(
    err &&
      typeof err === 'object' &&
      'needLogin' in err &&
      (err as { needLogin?: unknown }).needLogin === true
  );
}

function formatSeconds(ms: number): string {
  return (ms / 1000).toFixed(2);
}

export function ListScreen({
  session,
  onSelectReport,
  onLogout,
}: ListScreenProps) {
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<ReportListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [logoFailed, setLogoFailed] = useState(false);

  // Batch download state (used when ENABLE_BATCH is true)
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [maxLimitNotice, setMaxLimitNotice] = useState(false);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [formatModalOpen, setFormatModalOpen] = useState(false);
  const [selectedFormat, setSelectedFormat] =
    useState<BuildReportFormat>('docx');

  const requestCounterRef = useRef(0);
  const isFirstRunRef = useRef(true);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const selectedFormatRef = useRef<BuildReportFormat>(selectedFormat);
  selectedFormatRef.current = selectedFormat;
  const batchDownloadRef = useRef<(fmt: BuildReportFormat) => Promise<void>>(
    async () => {}
  );

  const fetchList = useCallback(async (searchText: string) => {
    const reqId = ++requestCounterRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await apiList(sessionRef.current, searchText);
      if (reqId !== requestCounterRef.current) return;
      setRows(Array.isArray(res.rows) ? res.rows : []);
    } catch (err) {
      if (reqId !== requestCounterRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load reports.');
    } finally {
      if (reqId === requestCounterRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // Load reports:
  // - When ENABLE_NEW_LIST is true: fetch all reports once on mount (and on Refresh); filter client-side.
  // - When ENABLE_NEW_LIST is false: keep previous server search with 400 ms debounce.
  useEffect(() => {
    if (ENABLE_NEW_LIST) {
      fetchList('');
    }
  }, [fetchList]);

  useEffect(() => {
    if (ENABLE_NEW_LIST) {
      return;
    }

    if (isFirstRunRef.current) {
      isFirstRunRef.current = false;
      fetchList(query);
      return;
    }
    const timer = window.setTimeout(() => {
      fetchList(query);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [query, fetchList]);

  // Sorted and filtered rows for the new list screen
  const { visibleRows, searchError } = useMemo(() => {
    if (!ENABLE_NEW_LIST) {
      return { visibleRows: rows, searchError: null as string | null };
    }

    try {
      const fullRows = Array.isArray(rows)
        ? rows.filter(
            (row): row is ReportListRow =>
              row !== null && row !== undefined && typeof row === 'object'
          )
        : [];
      const sorted = [...fullRows].sort(compareVncaDesc);
      const trimmed = String(query ?? '').trim().toLowerCase();

      if (!trimmed) {
        const defaultPool = SHOW_UNSENT_ONLY_BY_DEFAULT
          ? sorted.filter((row) => !isRowSent(row))
          : sorted;
        return {
          visibleRows: defaultPool.slice(0, DEFAULT_ROW_LIMIT),
          searchError: null as string | null,
        };
      }

      const matched = sorted.filter((row) => {
        const fields = [row.reportNo, row.buyer, row.factory, row.color];
        return fields.some((field) => {
          if (field === null || field === undefined) return false;
          return String(field).toLowerCase().includes(trimmed);
        });
      });

      return {
        visibleRows: SHOW_UNSENT_ONLY_BY_DEFAULT
          ? matched
          : matched.slice(0, SEARCH_ROW_LIMIT),
        searchError: null as string | null,
      };
    } catch (err) {
      console.error('[ListScreen] Search error:', err);
      return {
        visibleRows: [] as ReportListRow[],
        searchError: 'Could not search reports. Clear the search box or tap Refresh.',
      };
    }
  }, [rows, query]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const isBatchWorking = batchProgress !== null;

  function handleToggleSelectMode() {
    if (isBatchWorking) return;
    if (selectMode) {
      setSelectMode(false);
      setSelectedIds([]);
      setMaxLimitNotice(false);
    } else {
      setSelectMode(true);
      setSelectedIds([]);
      setMaxLimitNotice(false);
    }
  }

  function handleToggleRowSelection(reportNo: string) {
    if (isBatchWorking) return;
    setSelectedIds((prev) => {
      if (prev.includes(reportNo)) {
        setMaxLimitNotice(false);
        return prev.filter((id) => id !== reportNo);
      }
      if (prev.length >= MAX_BATCH_REPORTS) {
        setMaxLimitNotice(true);
        return prev;
      }
      setMaxLimitNotice(false);
      return [...prev, reportNo];
    });
  }

  function handleDownloadSelectedClick() {
    if (isBatchWorking || selectedIds.length === 0) return;
    if (!ENABLE_FORMAT_CHOICE) {
      void handleBatchDownload('docx');
      return;
    }
    setSelectedFormat('docx');
    setFormatModalOpen(true);
  }

  function handleConfirmFormatModal() {
    const chosen = selectedFormatRef.current;
    setFormatModalOpen(false);
    void handleBatchDownload(chosen);
  }

  async function handleBatchDownload(format: BuildReportFormat = 'docx') {
    if (isBatchWorking || selectedIds.length === 0) return;
    const targets = [...selectedIds];
    const total = targets.length;
    if (total < 1) return;

    setError(null);
    setMaxLimitNotice(false);

    const succeeded: BuiltDownloadFile[] = [];
    const failed: string[] = [];
    const batchStart = performance.now();

    const formatProgressLabel = (count: number) =>
      !ENABLE_FORMAT_CHOICE
        ? `Report ${count} of ${total}...`
        : `Building report ${count} of ${total}...`;

    async function buildSingleReport(
      reportNo: string,
      allowBothSplitFallback: boolean
    ): Promise<SingleReportBuildResult> {
      if (!ENABLE_FORMAT_CHOICE) {
        try {
          const res = await apiBuildReport(sessionRef.current, reportNo, 'docx');
          if (!res.data) {
            throw new Error('Missing file data');
          }
          const mime = res.mime || DOCX_MIME;
          const fileName = res.fileName || `${reportNo}.docx`;
          const blob = base64ToBlob(res.data, mime);
          return { files: [{ fileName, blob }], failedLabels: [] };
        } catch (err) {
          if (isNeedLoginError(err)) throw err;
          return { files: [], failedLabels: [reportNo] };
        }
      }

      if (format === 'docx') {
        try {
          const res = await apiBuildReport(sessionRef.current, reportNo, 'docx');
          const docxFile = validateBuiltFile(res, '.docx', DOCX_MIME);
          if (docxFile) {
            return { files: [docxFile], failedLabels: [] };
          }
          return { files: [], failedLabels: [`${reportNo} (Word)`] };
        } catch (err) {
          if (isNeedLoginError(err)) throw err;
          return { files: [], failedLabels: [`${reportNo} (Word)`] };
        }
      }

      if (format === 'pdf') {
        try {
          const res = await apiBuildReport(sessionRef.current, reportNo, 'pdf');
          const pdfFile = validateBuiltFile(res, '.pdf', PDF_MIME);
          if (pdfFile) {
            return { files: [pdfFile], failedLabels: [] };
          }
          return { files: [], failedLabels: [`${reportNo} (PDF)`] };
        } catch (err) {
          if (isNeedLoginError(err)) throw err;
          return { files: [], failedLabels: [`${reportNo} (PDF)`] };
        }
      }

      // format === 'both'
      let initialDocx: BuiltDownloadFile | null = null;
      let initialPdf: BuiltDownloadFile | null = null;
      try {
        const res = await apiBuildReport(sessionRef.current, reportNo, 'both');
        initialDocx = validateBuiltFile(res, '.docx', DOCX_MIME);
        initialPdf = validateBuiltFile(res.pdf, '.pdf', PDF_MIME);
      } catch (err) {
        if (isNeedLoginError(err)) throw err;
        initialDocx = null;
        initialPdf = null;
      }

      if (initialDocx && initialPdf) {
        return {
          files: [initialDocx, alignMatchingPdfName(initialDocx, initialPdf)],
          failedLabels: [],
        };
      }

      if (!allowBothSplitFallback) {
        const files: BuiltDownloadFile[] = [];
        const failedLabels: string[] = [];
        if (initialDocx) {
          files.push(initialDocx);
        } else {
          failedLabels.push(`${reportNo} (Word)`);
        }
        if (initialPdf) {
          files.push(initialPdf);
        } else {
          failedLabels.push(`${reportNo} (PDF)`);
        }
        return { files, failedLabels };
      }

      // Fallback: try once more with two separate requests (docx then pdf)
      let retryDocx: BuiltDownloadFile | null = null;
      try {
        const docxRes = await apiBuildReport(
          sessionRef.current,
          reportNo,
          'docx'
        );
        retryDocx = validateBuiltFile(docxRes, '.docx', DOCX_MIME);
      } catch (err) {
        if (isNeedLoginError(err)) throw err;
        retryDocx = null;
      }

      let retryPdf: BuiltDownloadFile | null = null;
      try {
        const pdfRes = await apiBuildReport(
          sessionRef.current,
          reportNo,
          'pdf'
        );
        retryPdf = validateBuiltFile(pdfRes, '.pdf', PDF_MIME);
      } catch (err) {
        if (isNeedLoginError(err)) throw err;
        retryPdf = null;
      }

      const finalDocx = retryDocx ?? initialDocx;
      const finalPdf = retryPdf ?? initialPdf;

      if (finalDocx && finalPdf) {
        return {
          files: [finalDocx, alignMatchingPdfName(finalDocx, finalPdf)],
          failedLabels: [],
        };
      }

      const files: BuiltDownloadFile[] = [];
      const failedLabels: string[] = [];
      if (finalDocx) {
        files.push(finalDocx);
      } else {
        failedLabels.push(`${reportNo} (Word)`);
      }
      if (finalPdf) {
        files.push(finalPdf);
      } else {
        failedLabels.push(`${reportNo} (PDF)`);
      }
      return { files, failedLabels };
    }

    try {
      let sessionExpired = false;
      let sessionExpiredMessage: string | null = null;

      if (!BATCH_PARALLEL) {
        for (let i = 0; i < total; i++) {
          const reportNo = targets[i];
          setBatchProgress(formatProgressLabel(i + 1));
          const reportStart = performance.now();
          try {
            const res = await buildSingleReport(reportNo, true);
            succeeded.push(...res.files);
            failed.push(...res.failedLabels);
            console.log(
              `[BatchDownload] ${reportNo}: ${formatSeconds(performance.now() - reportStart)}s (${res.failedLabels.length === 0 ? 'ok' : 'failed'})`
            );
          } catch (err) {
            if (isNeedLoginError(err)) {
              sessionExpired = true;
              sessionExpiredMessage =
                err instanceof Error
                  ? err.message
                  : 'Session expired. Please log in again.';
              break;
            }
            failed.push(
              !ENABLE_FORMAT_CHOICE
                ? reportNo
                : format === 'pdf'
                  ? `${reportNo} (PDF)`
                  : `${reportNo} (Word)`
            );
          }
        }
      } else {
        const resultsByIndex: Array<SingleReportBuildResult | null> = new Array(
          total
        ).fill(null);
        const retryIndices: number[] = [];
        let finishedCount = 0;
        let nextIndex = 0;

        setBatchProgress(formatProgressLabel(0));

        const workerCount = Math.max(
          1,
          Math.min(Math.floor(BATCH_CONCURRENCY) || 1, total)
        );

        const runWorker = async () => {
          while (!sessionExpired && nextIndex < total) {
            const idx = nextIndex++;
            const reportNo = targets[idx];
            const reportStart = performance.now();
            try {
              const res = await buildSingleReport(reportNo, false);
              if (res.failedLabels.length === 0) {
                resultsByIndex[idx] = res;
                finishedCount += 1;
                setBatchProgress(formatProgressLabel(finishedCount));
                console.log(
                  `[BatchDownload] ${reportNo}: ${formatSeconds(performance.now() - reportStart)}s (ok)`
                );
              } else {
                retryIndices.push(idx);
                console.log(
                  `[BatchDownload] ${reportNo}: ${formatSeconds(performance.now() - reportStart)}s (failed in parallel, queued for solo retry)`
                );
              }
            } catch (err) {
              if (isNeedLoginError(err)) {
                sessionExpired = true;
                sessionExpiredMessage =
                  err instanceof Error
                    ? err.message
                    : 'Session expired. Please log in again.';
                break;
              }
              retryIndices.push(idx);
              console.log(
                `[BatchDownload] ${reportNo}: ${formatSeconds(performance.now() - reportStart)}s (error in parallel, queued for solo retry)`
              );
            }
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

        // Pool is now empty: retry any failed report ONCE alone in ticked order
        if (!sessionExpired && retryIndices.length > 0) {
          retryIndices.sort((a, b) => a - b);
          for (const idx of retryIndices) {
            if (sessionExpired) break;
            const reportNo = targets[idx];
            const retryStart = performance.now();
            try {
              const retryRes = await buildSingleReport(reportNo, true);
              resultsByIndex[idx] = retryRes;
              finishedCount += 1;
              setBatchProgress(formatProgressLabel(finishedCount));
              console.log(
                `[BatchDownload] ${reportNo} (solo retry): ${formatSeconds(performance.now() - retryStart)}s (${retryRes.failedLabels.length === 0 ? 'ok' : 'failed'})`
              );
            } catch (err) {
              if (isNeedLoginError(err)) {
                sessionExpired = true;
                sessionExpiredMessage =
                  err instanceof Error
                    ? err.message
                    : 'Session expired. Please log in again.';
                break;
              }
              const fallbackFailed =
                !ENABLE_FORMAT_CHOICE
                  ? [reportNo]
                  : format === 'both'
                    ? [`${reportNo} (Word)`, `${reportNo} (PDF)`]
                    : format === 'pdf'
                      ? [`${reportNo} (PDF)`]
                      : [`${reportNo} (Word)`];
              resultsByIndex[idx] = { files: [], failedLabels: fallbackFailed };
              finishedCount += 1;
              setBatchProgress(formatProgressLabel(finishedCount));
              console.log(
                `[BatchDownload] ${reportNo} (solo retry): ${formatSeconds(performance.now() - retryStart)}s (failed)`
              );
            }
          }
        }

        if (!sessionExpired) {
          for (let i = 0; i < total; i++) {
            const res = resultsByIndex[i];
            if (res) {
              succeeded.push(...res.files);
              failed.push(...res.failedLabels);
            } else {
              const reportNo = targets[i];
              if (!ENABLE_FORMAT_CHOICE) {
                failed.push(reportNo);
              } else if (format === 'both') {
                failed.push(`${reportNo} (Word)`, `${reportNo} (PDF)`);
              } else if (format === 'pdf') {
                failed.push(`${reportNo} (PDF)`);
              } else {
                failed.push(`${reportNo} (Word)`);
              }
            }
          }
        }
      }

      const totalElapsedSec = formatSeconds(performance.now() - batchStart);

      if (sessionExpired) {
        console.log(
          `[BatchDownload] Stopped after ${totalElapsedSec}s (session expired, login required)`
        );
        if (sessionExpiredMessage) {
          setError(sessionExpiredMessage);
        }
        return;
      }

      const expectedFileCount =
        ENABLE_FORMAT_CHOICE && format === 'both' ? total * 2 : total;
      const accountedCount = succeeded.length + failed.length;
      if (accountedCount !== expectedFileCount) {
        console.warn(
          `[BatchDownload] Count mismatch: delivered (${succeeded.length}) + failed (${failed.length}) !== expected (${expectedFileCount})`
        );
      }
      console.log(
        `[BatchDownload] Total batch time: ${totalElapsedSec}s (mode=${BATCH_PARALLEL ? `parallel x${BATCH_CONCURRENCY}` : 'sequential'}, ticked=${total}, deliveredFiles=${succeeded.length}, failed=${failed.length})`
      );

      if (succeeded.length === 1) {
        downloadBlob(succeeded[0].blob, succeeded[0].fileName);
      } else if (succeeded.length > 1) {
        let zipped = false;
        try {
          const JSZipCtor = await loadJSZip();
          if (JSZipCtor) {
            const zip = new JSZipCtor();
            const usedNames = new Set<string>();
            for (const item of succeeded) {
              const uniqueName = makeUniqueFileName(item.fileName, usedNames);
              zip.file(uniqueName, item.blob);
            }
            const zipBlob = await zip.generateAsync({ type: 'blob' });
            downloadBlob(zipBlob, `Testing_Reports_${formatTodayYmd()}.zip`);
            zipped = true;
          }
        } catch {
          zipped = false;
        }

        // Fallback: download files one by one if JSZip failed to load or zip
        if (!zipped) {
          for (let i = 0; i < succeeded.length; i++) {
            downloadBlob(succeeded[i].blob, succeeded[i].fileName);
            if (i < succeeded.length - 1) {
              await new Promise((r) => window.setTimeout(r, 250));
            }
          }
        }
      }

      if (failed.length > 0) {
        if (!ENABLE_FORMAT_CHOICE) {
          setError(`Failed to download: ${failed.join(', ')}`);
        } else {
          const fileCountLabel =
            failed.length === 1 ? '1 file' : `${failed.length} files`;
          setError(`${fileCountLabel} could not be built: ${failed.join(', ')}`);
        }
      }

      if (succeeded.length > 0) {
        setSelectMode(false);
        setSelectedIds([]);
      }
    } finally {
      setBatchProgress(null);
    }
  }

  batchDownloadRef.current = handleBatchDownload;

  useEffect(() => {
    if (!ENABLE_FORMAT_CHOICE || !formatModalOpen) return;

    function handleModalKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setFormatModalOpen(false);
        return;
      }
      if (e.key === 'Enter') {
        const target = e.target as HTMLElement | null;
        if (target?.dataset.formatCancel === 'true') {
          return;
        }
        e.preventDefault();
        const chosen = selectedFormatRef.current;
        setFormatModalOpen(false);
        void batchDownloadRef.current(chosen);
      }
    }

    window.addEventListener('keydown', handleModalKeyDown, true);
    return () => window.removeEventListener('keydown', handleModalKeyDown, true);
  }, [formatModalOpen]);

  // Fallback: previous list screen & previous header when ENABLE_NEW_LIST is false
  if (!ENABLE_NEW_LIST) {
    return (
      <div className="min-h-dvh flex flex-col bg-gray-100">
        <header className="sticky top-0 z-30 bg-[#1F3A8A] text-white shadow-sm">
          <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-2 px-4">
            <h1 className="text-lg font-semibold tracking-tight whitespace-nowrap">
              Testing Report
            </h1>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => fetchList(query)}
                disabled={loading}
                className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-white/20 active:bg-white/25 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <RefreshCw
                  className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                onClick={onLogout}
                className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-white/20 active:bg-white/25 whitespace-nowrap shrink-0"
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                <span>Log out</span>
              </button>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-4 sm:py-6">
          <div className="mb-4">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400"
                aria-hidden="true"
              />
              <input
                {...getForgetfulInputAttrs('list_q_alt')}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search report no., buyer, factory, color..."
                aria-label="Search testing reports"
                className="block w-full min-h-[46px] rounded-xl border border-gray-300 bg-white pl-11 pr-10 py-2.5 text-base text-gray-900 shadow-xs placeholder:text-gray-400 focus:border-[#1F3A8A] focus:outline-none focus:ring-2 focus:ring-[#1F3A8A]/20"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear search"
                  className="absolute right-1.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-600"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <p className="mt-1.5 px-0.5 text-xs text-gray-500">
              Showing open reports only (no completion date yet)
            </p>
          </div>

          {error && (
            <div className="mb-4">
              <ErrorBanner message={error} onDismiss={() => setError(null)} />
            </div>
          )}

          {loading && rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-gray-200 bg-white py-14 text-gray-500">
              <Loader2 className="h-7 w-7 animate-spin text-[#1F3A8A]" aria-hidden="true" />
              <p className="mt-3 text-sm">Loading reports...</p>
            </div>
          ) : rows.length === 0 ? (
            <div className="rounded-2xl border border-gray-200 bg-white px-6 py-12 text-center">
              <p className="text-base font-medium text-gray-900">
                No open reports found.
              </p>
              <p className="mt-1 text-sm text-gray-500">
                {query.trim()
                  ? 'Try a different search keyword or clear the search box.'
                  : 'No open testing reports are available right now.'}
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
              {rows.map((row) => {
                const subtitleParts = [row.buyer, row.factory, row.color]
                  .map((part) => (part == null ? '' : String(part).trim()))
                  .filter(Boolean);
                const subtitle = subtitleParts.join(' · ');

                return (
                  <button
                    key={row.reportNo}
                    type="button"
                    onClick={() => onSelectReport(row.reportNo)}
                    className="group flex w-full items-start justify-between gap-3 rounded-xl border border-gray-200 bg-white p-4 text-left shadow-xs transition-colors hover:border-[#1F3A8A]/40 hover:bg-blue-50/20 active:bg-gray-50 focus-visible:outline-2 focus-visible:outline-[#1F3A8A]"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base font-bold text-gray-900 tabular-nums break-words">
                          {row.reportNo}
                        </span>
                        {row.saved === true && (
                          <span className="inline-flex items-center rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700 whitespace-nowrap">
                            Saved
                          </span>
                        )}
                      </div>

                      {subtitle && (
                        <p className="text-sm text-gray-700 leading-snug break-words">
                          {subtitle}
                        </p>
                      )}

                      {row.request && (
                        <p className="text-xs text-gray-500 leading-relaxed line-clamp-2 break-words">
                          {row.request}
                        </p>
                      )}
                    </div>

                    <ChevronRight
                      className="mt-1 h-5 w-5 shrink-0 text-gray-400 transition-transform group-hover:translate-x-0.5 group-hover:text-[#1F3A8A]"
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
          )}
        </main>
      </div>
    );
  }

  return (
    <div
      className={`min-h-dvh flex flex-col ${
        selectMode ? 'pb-24' : ''
      }`}
    >
      {/* Top Sticky Liquid Glass Nav */}
      <header className="glass-nav mx-auto w-[calc(100%-2rem)] sm:w-[calc(100%-3rem)] lg:w-[calc(100%-4rem)] max-w-[1376px] mt-3 px-4 sm:px-6 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {!logoFailed && (
              <img
                src={COMPANY_LOGO_URL}
                alt="Company logo"
                referrerPolicy="no-referrer"
                onError={() => setLogoFailed(true)}
                className="h-[22px] min-[769px]:h-[28px] w-auto object-contain shrink-0"
              />
            )}
            <h1 className="truncate text-[19px] min-[769px]:text-[25px] leading-[1.15] font-semibold tracking-[-0.02em] text-[#1d1d1f] whitespace-nowrap">
              Testing Report Generator
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => fetchList('')}
              disabled={loading || isBatchWorking}
              className="glass-pill inline-flex items-center gap-1.5 px-4 py-1.5 text-[13px] font-medium disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 text-[#525257] ${
                  loading ? 'animate-spin text-[#00227A]' : ''
                }`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={onLogout}
              disabled={isBatchWorking}
              className="glass-pill inline-flex items-center gap-1.5 px-4 py-1.5 text-[13px] font-medium disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <LogOut className="h-3.5 w-3.5 text-[#525257]" aria-hidden="true" />
              <span>Log out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1440px] flex-1 space-y-6 px-4 sm:px-6 lg:px-8 pt-6 pb-8">
        {/* Search & Filter Control Card */}
        <section className="glass-panel p-5 space-y-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#86868b]"
                aria-hidden="true"
              />
              <input
                {...getForgetfulInputAttrs('list_q')}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search VNCA No., Buyer, Factory, or Color Name..."
                aria-label="Search testing reports"
                className="glass-input h-10 w-full pl-9 pr-9 text-[16px] sm:text-[13px] placeholder:text-[#86868b]"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-[#86868b] transition-colors hover:bg-black/[0.06] hover:text-[#1d1d1f]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {ENABLE_BATCH && (
              <div className="flex items-center justify-between gap-3 sm:justify-end">
                <div className="text-[12px] font-medium text-[#86868b] font-mono-num whitespace-nowrap">
                  {selectMode
                    ? maxLimitNotice
                      ? 'Max 10 reports'
                      : `Selected ${selectedIds.length} of ${MAX_BATCH_REPORTS} max`
                    : query.trim()
                      ? `${visibleRows.length} result${visibleRows.length === 1 ? '' : 's'}`
                      : `Latest ${visibleRows.length} report${visibleRows.length === 1 ? '' : 's'}`}
                </div>

                <button
                  type="button"
                  onClick={handleToggleSelectMode}
                  disabled={loading || isBatchWorking || visibleRows.length === 0}
                  className={`${
                    selectMode ? 'glass-pill-active' : 'glass-pill'
                  } inline-flex items-center gap-1.5 px-4 py-1.5 text-[13px] font-medium disabled:opacity-50 whitespace-nowrap shrink-0`}
                >
                  <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{selectMode ? 'Cancel' : 'Select'}</span>
                </button>
              </div>
            )}
          </div>

          {/* Max 10 reports notice */}
          {selectMode && maxLimitNotice && (
            <div
              role="status"
              className="rounded-[14px] border border-[#ff9500]/30 bg-[#ff9500]/[0.1] px-3.5 py-2 text-[13px] font-medium text-[#1d1d1f]"
            >
              Max 10 reports
            </div>
          )}

          {error && (
            <ErrorBanner message={error} onDismiss={() => setError(null)} />
          )}
        </section>

        {/* Report Rows */}
        {loading && rows.length === 0 ? (
          <div className="glass-panel flex min-h-[320px] flex-col items-center justify-center p-10">
            <div
              className="h-8 w-8 animate-spin rounded-full border-2 border-[#00227A]/25 border-t-[#00227A]"
              aria-hidden="true"
            />
            <p className="mt-4 text-[15px] font-semibold text-[#1d1d1f]">
              Loading reports...
            </p>
          </div>
        ) : searchError ? (
          <section className="glass-panel p-6">
            <div className="glass-inset flex h-[220px] items-center justify-center px-4 text-center text-[14px] text-[#86868b]">
              {searchError}
            </div>
          </section>
        ) : rows.length === 0 ? (
          <section className="glass-panel p-6">
            <div className="glass-inset flex h-[220px] items-center justify-center px-4 text-center text-[14px] text-[#86868b]">
              No reports available.
            </div>
          </section>
        ) : visibleRows.length === 0 ? (
          <section className="glass-panel p-6">
            <div className="glass-inset flex h-[220px] items-center justify-center px-4 text-center text-[14px] text-[#86868b]">
              {SHOW_UNSENT_ONLY_BY_DEFAULT && !query.trim() && rows.length > 0
                ? 'No unsent reports. Type in the search box to find any report.'
                : 'No report found'}
            </div>
          </section>
        ) : (
          <section className="glass-panel p-4 sm:p-6">
            <div className="glass-table-wrap overflow-hidden">
              {/* Desktop column header */}
              <div
                className={`hidden md:grid items-center gap-3 border-b border-black/[0.07] bg-white/45 px-4 py-3 text-[11px] font-medium uppercase tracking-[0.04em] text-[#86868b] ${
                  selectMode
                    ? 'md:grid-cols-[36px_minmax(150px,1.2fr)_minmax(110px,1fr)_minmax(110px,1fr)_minmax(120px,1.2fr)]'
                    : 'md:grid-cols-[minmax(150px,1.2fr)_minmax(110px,1fr)_minmax(110px,1fr)_minmax(120px,1.2fr)_24px]'
                }`}
              >
                {selectMode && <div aria-hidden="true" />}
                <div>VNCA No.</div>
                <div>Buyer</div>
                <div>Factory</div>
                <div>Color Name</div>
                {!selectMode && <div aria-hidden="true" />}
              </div>

              <div className="divide-y divide-black/[0.06]">
                {visibleRows.map((row, idx) => {
                  const reportNoText =
                    row.reportNo == null ? '' : String(row.reportNo);
                  const isChecked = selectedSet.has(reportNoText);
                  const isSent = isRowSent(row);
                  const buyer = row.buyer == null ? '' : String(row.buyer).trim();
                  const factory =
                    row.factory == null ? '' : String(row.factory).trim();
                  const color = row.color == null ? '' : String(row.color).trim();
                  const mobileDetails = [buyer, factory, color]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <button
                      key={reportNoText || `row-${idx}`}
                      type="button"
                      disabled={isBatchWorking}
                      onClick={() => {
                        if (selectMode) {
                          handleToggleRowSelection(reportNoText);
                        } else {
                          onSelectReport(reportNoText);
                        }
                      }}
                      className={`group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-[#00227A] disabled:opacity-70 ${
                        isChecked
                          ? 'bg-[#00227A]/[0.06] hover:bg-[#00227A]/[0.09]'
                          : 'hover:bg-white/45 active:bg-[#00227A]/[0.05]'
                      }`}
                    >
                      {/* Checkbox in select mode */}
                      {selectMode && (
                        <span
                          role="checkbox"
                          aria-checked={isChecked}
                          aria-label={`Select ${reportNoText}`}
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] border transition-colors ${
                            isChecked
                              ? 'border-[#00227A] bg-[#00227A] text-white'
                              : 'border-black/20 bg-white/75'
                          }`}
                        >
                          {isChecked && (
                            <Check className="h-3.5 w-3.5 stroke-[3]" aria-hidden="true" />
                          )}
                        </span>
                      )}

                      {/* Mobile layout: 2-line row */}
                      <div className="min-w-0 flex-1 md:hidden">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-semibold text-[#00227A] font-mono-num break-words">
                            {reportNoText}
                          </span>
                          {SHOW_UNSENT_ONLY_BY_DEFAULT && isSent && (
                            <span className="inline-flex items-center rounded-full border border-black/10 bg-black/[0.06] px-2.5 py-0.5 text-[11px] font-semibold text-[#525257] whitespace-nowrap">
                              Sent
                            </span>
                          )}
                          {row.saved === true && (
                            <span className="inline-flex items-center rounded-full border border-[#34c759]/25 bg-[#34c759]/[0.1] px-2.5 py-0.5 text-[11px] font-semibold text-[#248a3d] whitespace-nowrap">
                              Saved
                            </span>
                          )}
                        </div>
                        {mobileDetails && (
                          <p className="mt-0.5 text-[13px] text-[#525257] truncate">
                            {mobileDetails}
                          </p>
                        )}
                      </div>

                      {/* Desktop layout: aligned row columns */}
                      <div className="hidden min-w-0 flex-1 md:grid md:grid-cols-[minmax(150px,1.2fr)_minmax(110px,1fr)_minmax(110px,1fr)_minmax(120px,1.2fr)] md:items-center md:gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[13px] font-semibold text-[#00227A] group-hover:text-[#0a35a3] font-mono-num">
                            {reportNoText}
                          </span>
                          {SHOW_UNSENT_ONLY_BY_DEFAULT && isSent && (
                            <span className="inline-flex shrink-0 items-center rounded-full border border-black/10 bg-black/[0.06] px-2.5 py-0.5 text-[11px] font-semibold text-[#525257] whitespace-nowrap">
                              Sent
                            </span>
                          )}
                          {row.saved === true && (
                            <span className="inline-flex shrink-0 items-center rounded-full border border-[#34c759]/25 bg-[#34c759]/[0.1] px-2.5 py-0.5 text-[11px] font-semibold text-[#248a3d] whitespace-nowrap">
                              Saved
                            </span>
                          )}
                        </div>
                        <div className={`truncate text-[13px] ${buyer ? 'text-[#1d1d1f]' : 'text-[#86868b]'}`}>
                          {buyer || '—'}
                        </div>
                        <div className={`truncate text-[13px] ${factory ? 'text-[#1d1d1f]' : 'text-[#86868b]'}`}>
                          {factory || '—'}
                        </div>
                        <div className={`truncate text-[13px] ${color ? 'text-[#1d1d1f]' : 'text-[#86868b]'}`}>
                          {color || '—'}
                        </div>
                      </div>

                      {!selectMode && (
                        <ChevronRight
                          className="h-4 w-4 shrink-0 text-[#86868b] transition-transform group-hover:translate-x-0.5 group-hover:text-[#00227A]"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        )}
      </main>

      {/* Footer */}
      <footer className="mt-auto px-4 sm:px-6 lg:px-8 py-4 text-center text-[12px] text-[#86868b]">
        Developed by Zack Lu
      </footer>

      {/* Floating Batch Download Bottom Bar */}
      {ENABLE_BATCH && selectMode && (
        <div className="fixed bottom-3 left-4 right-4 sm:left-6 sm:right-6 z-30 mx-auto max-w-[1376px]">
          <div className="glass-panel px-4 sm:px-6 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                {batchProgress ? (
                  <div className="flex items-center gap-2 text-[13px] font-semibold text-[#00227A]">
                    <Loader2
                      className="h-4 w-4 shrink-0 animate-spin"
                      aria-hidden="true"
                    />
                    <span className="truncate">{batchProgress}</span>
                  </div>
                ) : (
                  <span className="text-[13px] font-medium text-[#525257] font-mono-num">
                    {maxLimitNotice
                      ? 'Max 10 reports'
                      : `${selectedIds.length} selected`}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={handleToggleSelectMode}
                  disabled={isBatchWorking}
                  className="glass-btn-secondary h-10 px-5 text-[13px] font-medium disabled:opacity-50 whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleDownloadSelectedClick}
                  disabled={isBatchWorking || selectedIds.length === 0}
                  className="glass-btn-primary inline-flex h-10 items-center gap-1.5 px-5 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap"
                >
                  {isBatchWorking ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {isBatchWorking
                      ? batchProgress
                      : `Download (${selectedIds.length})`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Download Format Choice Pop-up */}
      {ENABLE_BATCH && ENABLE_FORMAT_CHOICE && formatModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="download-format-title"
          onClick={() => setFormatModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="glass-panel w-full max-w-[420px] p-6"
          >
            <h2
              id="download-format-title"
              className="text-[17px] font-semibold tracking-[-0.01em] text-[#1d1d1f]"
            >
              Download format
            </h2>
            <p className="mt-1 text-[13px] text-[#525257] font-mono-num">
              {selectedIds.length}{' '}
              {selectedIds.length === 1 ? 'report' : 'reports'} selected
            </p>

            <div
              role="radiogroup"
              aria-labelledby="download-format-title"
              className="mt-5 flex flex-col gap-2.5"
            >
              {FORMAT_OPTIONS.map((option) => {
                const isSelected = selectedFormat === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    onClick={() => setSelectedFormat(option.value)}
                    className={`flex h-[54px] w-full items-center gap-3 rounded-[14px] px-4 text-left transition-colors focus-visible:outline-2 focus-visible:outline-[#00227A] ${
                      isSelected
                        ? 'border-[1.5px] border-[#00227A] bg-[#00227A]/[0.08]'
                        : 'border border-black/[0.08] bg-white/55 hover:bg-white/82 hover:border-[#00227A]/20'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors ${
                        isSelected
                          ? 'border-[#00227A] bg-white'
                          : 'border-black/25 bg-white/80'
                      }`}
                    >
                      {isSelected && (
                        <span className="h-2.5 w-2.5 rounded-full bg-[#00227A]" />
                      )}
                    </span>
                    <span className="text-[14px] font-medium text-[#1d1d1f]">
                      {option.label}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="mt-6 grid grid-cols-2 gap-3">
              <button
                type="button"
                data-format-cancel="true"
                onClick={() => setFormatModalOpen(false)}
                className="glass-btn-secondary flex h-11 items-center justify-center px-5 text-[13px] font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmFormatModal}
                className="glass-btn-primary flex h-11 items-center justify-center px-5 text-[13px] font-medium"
              >
                Download
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
