import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock } from 'lucide-react';
import { CleanerPanel } from './components/CleanerPanel';
import { ExportBar } from './components/ExportBar';
import { Header } from './components/Header';
import { ImportSection } from './components/ImportSection';
import { MergeSrtPanel } from './components/MergeSrtPanel';
import { PreviewPanel } from './components/PreviewPanel';
import { ShifterPanel } from './components/ShifterPanel';
import { ToastContainer } from './components/ToastContainer';
import { VideoSubtitlePanel } from './components/VideoSubtitlePanel';
import type {
  AppSection,
  GeneratedSegment,
  HistorySnapshot,
  InputMode,
  MatchMode,
  SubtitleBlock,
  TimeShiftConfig,
  ToastMessage,
  ToastType,
} from './types/srt';
import { SAMPLE_SRT_CONTENT, SAMPLE_SRT_FILENAME } from './utils/sampleSrt';
import { DEFAULT_KEYWORDS, applyCleanerRemoval } from './utils/srtCleaner';
import {
  buildExportFilename,
  downloadSrtFile,
  formatMsToTimestamp,
  formatSignedOffset,
  parseSrt,
  readFileAsUtf8,
  serializeSrt,
  validateSrtFile,
} from './utils/srtParser';
import {
  DEFAULT_SHIFT_CONFIG,
  clampShiftToSafeRange,
  msToShiftConfig,
  validateShift,
} from './utils/srtShifter';

const MAX_HISTORY = 25;

export default function App() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Imported file metadata
  const [filename, setFilename] = useState<string | null>(null);
  const [hadBom, setHadBom] = useState(false);
  const [lineEnding, setLineEnding] = useState<'\r\n' | '\n'>('\r\n');
  const [parseWarnings, setParseWarnings] = useState<string[]>([]);
  const [importError, setImportError] = useState<string | null>(null);
  const [isLoadingFile, setIsLoadingFile] = useState(false);

  // Subtitle working state & pristine backup for Reset
  const [originalBlocks, setOriginalBlocks] = useState<SubtitleBlock[]>([]);
  const [blocks, setBlocks] = useState<SubtitleBlock[]>([]);
  const [history, setHistory] = useState<HistorySnapshot[]>([]);

  // Cleaner state
  const [keywords, setKeywords] = useState<string[]>(DEFAULT_KEYWORDS);
  const [matchMode, setMatchMode] = useState<MatchMode>('whole_word');
  const [cleanerApplied, setCleanerApplied] = useState(false);
  const [cleanerRemovedCount, setCleanerRemovedCount] = useState(0);

  // Time shifter state
  const [shiftConfig, setShiftConfig] = useState<TimeShiftConfig>(
    DEFAULT_SHIFT_CONFIG
  );
  const [appliedShiftMs, setAppliedShiftMs] = useState(0);

  // Navigation & notifications
  const [inputMode, setInputMode] = useState<InputMode>('srt');
  const [activeSection, setActiveSection] = useState<AppSection>('import');
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const addToast = useCallback(
    (type: ToastType, title: string, description?: string) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setToasts((prev) => [...prev.slice(-3), { id, type, title, description }]);
      const timer = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 4500);
      toastTimersRef.current.set(id, timer);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushHistory = useCallback(
    (label: string) => {
      const snapshot: HistorySnapshot = {
        blocks: blocks.map((b) => ({
          ...b,
          matchedKeywords: [...b.matchedKeywords],
        })),
        appliedShiftMs,
        cleanerApplied,
        cleanerRemovedCount,
        label,
      };
      setHistory((prev) => [...prev.slice(-(MAX_HISTORY - 1)), snapshot]);
    },
    [blocks, appliedShiftMs, cleanerApplied, cleanerRemovedCount]
  );

  const handleLoadRawContent = useCallback(
    (content: string, sourceName: string, isSample = false) => {
      const result = parseSrt(content);
      if (!result.success) {
        setImportError(result.error ?? 'File .srt tidak valid.');
        addToast('error', 'Gagal mengimpor file', result.error);
        return;
      }

      const pristineCopy = result.blocks.map((b) => ({
        ...b,
        matchedKeywords: [...b.matchedKeywords],
      }));

      setFilename(sourceName);
      setHadBom(result.hadBom);
      setLineEnding(result.lineEnding);
      setParseWarnings(result.warnings);
      setImportError(null);
      setOriginalBlocks(pristineCopy);
      setBlocks(result.blocks);
      setHistory([]);
      setCleanerApplied(false);
      setCleanerRemovedCount(0);
      setAppliedShiftMs(0);
      setShiftConfig(DEFAULT_SHIFT_CONFIG);
      setActiveSection('cleaner');

      if (result.warnings.length > 0) {
        addToast(
          'warning',
          `${sourceName} berhasil dimuat dengan catatan`,
          `${result.blocks.length} blok terbaca, ${result.warnings.length} bagian perlu diperhatikan.`
        );
      } else {
        addToast(
          'success',
          isSample ? 'File contoh siap digunakan' : 'File .srt berhasil diimpor',
          `${result.blocks.length} blok subtitle dimuat${result.hadBom ? ' (BOM dibersihkan)' : ''}.`
        );
      }
    },
    [addToast]
  );

  const handleFileSelect = useCallback(
    async (file: File) => {
      setImportError(null);
      const validationError = validateSrtFile(file);
      if (validationError) {
        setImportError(validationError);
        addToast('error', 'File tidak valid', validationError);
        return;
      }

      setIsLoadingFile(true);
      try {
        const text = await readFileAsUtf8(file);
        handleLoadRawContent(text, file.name, false);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Gagal membaca file subtitle.';
        setImportError(message);
        addToast('error', 'Gagal membaca file', message);
      } finally {
        setIsLoadingFile(false);
      }
    },
    [addToast, handleLoadRawContent]
  );

  const handleLoadSample = useCallback(() => {
    setImportError(null);
    handleLoadRawContent(SAMPLE_SRT_CONTENT, SAMPLE_SRT_FILENAME, true);
  }, [handleLoadRawContent]);

  const handleNavigate = useCallback((section: AppSection) => {
    if (section === 'import') {
      setInputMode('srt');
    } else if (section === 'merge') {
      setInputMode('merge');
    } else if (section === 'generate') {
      setInputMode('video');
    }
    setActiveSection(section);
    requestAnimationFrame(() => {
      const el = document.getElementById(section);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }, []);

  const handleLoadMergedIntoEditor = useCallback(
    (mergedBlocks: SubtitleBlock[], mergedFilename: string) => {
      const pristineCopy = mergedBlocks.map((b) => ({
        ...b,
        matchedKeywords: [...b.matchedKeywords],
      }));

      setFilename(mergedFilename);
      setHadBom(false);
      setLineEnding('\r\n');
      setParseWarnings([]);
      setImportError(null);
      setOriginalBlocks(pristineCopy);
      setBlocks(mergedBlocks);
      setHistory([]);
      setCleanerApplied(false);
      setCleanerRemovedCount(0);
      setAppliedShiftMs(0);
      setShiftConfig(DEFAULT_SHIFT_CONFIG);
      setActiveSection('preview');

      addToast(
        'success',
        'Subtitle berhasil digabungkan',
        `${mergedBlocks.length} blok dimuat ke ${mergedFilename}. Anda dapat membersihkan, menggeser waktu, atau langsung mengunduh.`
      );

      requestAnimationFrame(() => {
        const el = document.getElementById('preview');
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    },
    [addToast]
  );

  const handleSubtitlesGenerated = useCallback(
    (segments: GeneratedSegment[], generatedFilename: string) => {
      const newBlocks: SubtitleBlock[] = segments.map((seg, idx) => {
        const startTime = formatMsToTimestamp(seg.startMs);
        const endTime = formatMsToTimestamp(seg.endMs);
        return {
          id: `gen-${Date.now()}-${idx + 1}`,
          rawIndex: idx + 1,
          rawStartTime: startTime,
          rawEndTime: endTime,
          rawStartMs: seg.startMs,
          rawEndMs: seg.endMs,
          rawText: seg.text,
          baseStartMs: seg.startMs,
          baseEndMs: seg.endMs,
          text: seg.text,
          isDeleted: false,
          deleteReason: null,
          matchedKeywords: [],
          isEdited: false,
        };
      });

      const pristineCopy = newBlocks.map((b) => ({
        ...b,
        matchedKeywords: [...b.matchedKeywords],
      }));

      setFilename(generatedFilename);
      setHadBom(false);
      setLineEnding('\r\n');
      setParseWarnings([]);
      setImportError(null);
      setOriginalBlocks(pristineCopy);
      setBlocks(newBlocks);
      setHistory([]);
      setCleanerApplied(false);
      setCleanerRemovedCount(0);
      setAppliedShiftMs(0);
      setShiftConfig(DEFAULT_SHIFT_CONFIG);
      setActiveSection('generate');

      addToast(
        'success',
        'Subtitle berhasil dibuat dari video',
        `${newBlocks.length} blok dimuat ke ${generatedFilename}. Anda dapat langsung memutar video untuk mengecek atau mengeditnya.`
      );
    },
    [addToast]
  );

  const handleVideoError = useCallback(
    (title: string, description?: string) => {
      addToast('error', title, description);
    },
    [addToast]
  );

  const handleConfirmClean = useCallback(
    (targetsById: Map<string, string[]>) => {
      if (targetsById.size === 0) return;
      pushHistory('Pembersihan iklan');

      const { updatedBlocks, removedCount } = applyCleanerRemoval(
        blocks,
        targetsById
      );

      if (removedCount === 0) return;

      setBlocks(updatedBlocks);
      setCleanerApplied(true);
      setCleanerRemovedCount((prev) => prev + removedCount);

      addToast(
        'success',
        'Pembersihan selesai',
        `${removedCount} blok iklan dihapus seluruhnya. Timestamp blok lain tetap utuh.`
      );
    },
    [blocks, pushHistory, addToast]
  );

  const handleApplyShift = useCallback(
    (offsetMs: number) => {
      const validation = validateShift(blocks, offsetMs);
      if (validation.hasNegativeTimestamp) {
        const safeOffset = clampShiftToSafeRange(blocks, offsetMs);
        addToast(
          'warning',
          'Pergeseran ditahan untuk mencegah timestamp negatif',
          `Batas aman memajukan adalah ${formatSignedOffset(safeOffset)}.`
        );
        return;
      }

      if (offsetMs === appliedShiftMs) return;

      pushHistory('Pergeseran waktu');
      setAppliedShiftMs(offsetMs);
      setShiftConfig(msToShiftConfig(offsetMs));

      if (offsetMs === 0) {
        addToast('info', 'Pergeseran dikembalikan ke 00:00:00,000');
      } else {
        addToast(
          'success',
          'Timestamp berhasil digeser',
          `Seluruh blok aktif digeser sebesar ${formatSignedOffset(offsetMs)}.`
        );
      }
    },
    [blocks, appliedShiftMs, pushHistory, addToast]
  );

  const handleResetShift = useCallback(() => {
    if (appliedShiftMs !== 0) {
      pushHistory('Reset pergeseran waktu');
    }
    setAppliedShiftMs(0);
    setShiftConfig(DEFAULT_SHIFT_CONFIG);
    addToast('info', 'Pergeseran waktu direset ke 0');
  }, [appliedShiftMs, pushHistory, addToast]);

  const handleDeleteBlock = useCallback(
    (id: string) => {
      pushHistory('Hapus blok manual');
      setBlocks((prev) =>
        prev.map((block) =>
          block.id === id
            ? {
                ...block,
                isDeleted: true,
                deleteReason: 'manual',
                matchedKeywords: [],
              }
            : block
        )
      );
      addToast('info', 'Blok subtitle ditandai dihapus');
    },
    [pushHistory, addToast]
  );

  const handleRestoreBlock = useCallback(
    (id: string) => {
      pushHistory('Pulihkan blok');
      setBlocks((prev) => {
        const next = prev.map((block) =>
          block.id === id
            ? {
                ...block,
                isDeleted: false,
                deleteReason: null,
                matchedKeywords: [],
              }
            : block
        );
        const remainingCleanerRemoved = next.filter(
          (b) => b.isDeleted && b.deleteReason === 'cleaner'
        ).length;
        setCleanerRemovedCount(remainingCleanerRemoved);
        setCleanerApplied(remainingCleanerRemoved > 0);
        return next;
      });
      addToast('success', 'Blok subtitle dipulihkan');
    },
    [pushHistory, addToast]
  );

  const handleEditBlock = useCallback(
    (
      id: string,
      payload: { startMs: number; endMs: number; text: string }
    ) => {
      pushHistory('Edit blok subtitle');
      setBlocks((prev) =>
        prev.map((block) => {
          if (block.id !== id) return block;
          // Store unshifted base timestamp so active global shift stays consistent
          const nextBaseStartMs = payload.startMs - appliedShiftMs;
          const nextBaseEndMs = payload.endMs - appliedShiftMs;
          return {
            ...block,
            baseStartMs: Math.max(0, nextBaseStartMs),
            baseEndMs: Math.max(0, nextBaseEndMs),
            text: payload.text,
            isEdited: true,
          };
        })
      );
      addToast('success', 'Perubahan blok disimpan');
    },
    [appliedShiftMs, pushHistory, addToast]
  );

  const handleUndo = useCallback(() => {
    if (history.length === 0) return;
    const previous = history[history.length - 1];
    setHistory((prev) => prev.slice(0, -1));
    setBlocks(previous.blocks);
    setAppliedShiftMs(previous.appliedShiftMs);
    setShiftConfig(msToShiftConfig(previous.appliedShiftMs));
    setCleanerApplied(previous.cleanerApplied);
    setCleanerRemovedCount(previous.cleanerRemovedCount);
    addToast('info', 'Tindakan terakhir dibatalkan', previous.label);
  }, [history, addToast]);

  const handleResetAll = useCallback(() => {
    if (originalBlocks.length === 0) return;
    pushHistory('Kembalikan data awal');
    setBlocks(
      originalBlocks.map((b) => ({
        ...b,
        matchedKeywords: [...b.matchedKeywords],
      }))
    );
    setAppliedShiftMs(0);
    setShiftConfig(DEFAULT_SHIFT_CONFIG);
    setCleanerApplied(false);
    setCleanerRemovedCount(0);
    addToast(
      'info',
      'Data dikembalikan ke kondisi awal',
      'Semua perubahan, penghapusan, dan pergeseran telah direset.'
    );
  }, [originalBlocks, pushHistory, addToast]);

  const handleReprocess = useCallback(() => {
    if (originalBlocks.length === 0) return;
    pushHistory('Proses ulang');
    setBlocks(
      originalBlocks.map((b) => ({
        ...b,
        matchedKeywords: [...b.matchedKeywords],
      }))
    );
    setAppliedShiftMs(0);
    setShiftConfig(DEFAULT_SHIFT_CONFIG);
    setCleanerApplied(false);
    setCleanerRemovedCount(0);
    handleNavigate('cleaner');
    addToast(
      'info',
      'Siap diproses ulang',
      'Daftar subtitle telah direset. Silakan jalankan pembersih dan penggeser waktu kembali.'
    );
  }, [originalBlocks, pushHistory, handleNavigate, addToast]);

  const activeCount = useMemo(
    () => blocks.filter((b) => !b.isDeleted).length,
    [blocks]
  );

  const deletedCount = blocks.length - activeCount;

  const hasManualEdit = useMemo(
    () => blocks.some((b) => b.isEdited || (b.isDeleted && b.deleteReason === 'manual')),
    [blocks]
  );

  const hasAnyChanges =
    cleanerApplied || appliedShiftMs !== 0 || hasManualEdit || deletedCount > 0;

  const outputFilename = useMemo(
    () =>
      buildExportFilename(filename ?? 'subtitle.srt', {
        hasCleaned: cleanerApplied && deletedCount > 0,
        hasSynced: appliedShiftMs !== 0,
        hasManualEdit,
      }),
    [filename, cleanerApplied, deletedCount, appliedShiftMs, hasManualEdit]
  );

  const handleDownload = useCallback(() => {
    if (!filename || activeCount === 0) {
      addToast('warning', 'Tidak ada subtitle yang dapat diunduh');
      return;
    }

    const srtOutput = serializeSrt(blocks, appliedShiftMs, lineEnding);
    downloadSrtFile(srtOutput, outputFilename);
    addToast(
      'success',
      'File subtitle berhasil diunduh',
      `${outputFilename} (${activeCount} blok aktif)`
    );
  }, [
    filename,
    activeCount,
    blocks,
    appliedShiftMs,
    lineEnding,
    outputFilename,
    addToast,
  ]);

  const handleCopySrt = useCallback(async (): Promise<boolean> => {
    if (!filename || activeCount === 0) return false;
    try {
      if (!navigator.clipboard?.writeText) {
        addToast('error', 'Browser ini tidak mendukung salin otomatis ke clipboard');
        return false;
      }
      const srtOutput = serializeSrt(blocks, appliedShiftMs, lineEnding);
      await navigator.clipboard.writeText(srtOutput);
      addToast('success', 'Isi file .srt disalin ke clipboard');
      return true;
    } catch {
      addToast('error', 'Gagal menyalin ke clipboard browser');
      return false;
    }
  }, [filename, activeCount, blocks, appliedShiftMs, lineEnding, addToast]);

  const handleResetKeywords = useCallback(() => {
    setKeywords(DEFAULT_KEYWORDS);
    addToast('info', 'Daftar kata kunci dikembalikan ke default');
  }, [addToast]);

  return (
    <div className="min-h-screen bg-[#0B1120] text-slate-100">
      <Header
        hasFile={Boolean(filename)}
        activeCount={activeCount}
        activeSection={activeSection}
        onNavigate={handleNavigate}
        onPickFile={() => {
          setInputMode('srt');
          setActiveSection('import');
          requestAnimationFrame(() => fileInputRef.current?.click());
        }}
        onDownload={handleDownload}
      />

      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10 lg:px-8">
        {/* Intro heading */}
        <div className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-50 sm:text-3xl">
              Subtitle Time Shifter &amp; Cleaner
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-slate-400">
              Edit, bersihkan iklan judol, dan geser waktu file{' '}
              <span className="font-mono text-slate-300">.srt</span> secara lokal di
              browser, atau buat subtitle otomatis dari video yang Anda unggah.
            </p>
          </div>
          {filename && inputMode === 'srt' && (
            <div className="flex items-center gap-2 text-xs text-slate-400 shrink-0">
              <Lock className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
              <span>File .srt diproses lokal 100%</span>
            </div>
          )}
        </div>

        {/* Input mode switcher: Upload SRT vs Merge SRT vs Create from Video */}
        <div
          role="tablist"
          aria-label="Sumber subtitle"
          className="mb-6 flex w-full items-center gap-1 overflow-x-auto rounded-lg border border-slate-800 bg-[#111827] p-1 sm:inline-flex sm:w-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={inputMode === 'srt'}
            onClick={() => {
              setInputMode('srt');
              setActiveSection('import');
            }}
            className={`min-h-[40px] flex-1 cursor-pointer whitespace-nowrap rounded-md px-3.5 py-2 text-xs font-medium transition-colors sm:flex-none sm:px-4 sm:text-sm ${
              inputMode === 'srt'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Unggah .SRT
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inputMode === 'merge'}
            onClick={() => {
              setInputMode('merge');
              setActiveSection('merge');
            }}
            className={`min-h-[40px] flex-1 cursor-pointer whitespace-nowrap rounded-md px-3.5 py-2 text-xs font-medium transition-colors sm:flex-none sm:px-4 sm:text-sm ${
              inputMode === 'merge'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Gabungkan .SRT
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inputMode === 'video'}
            onClick={() => {
              setInputMode('video');
              setActiveSection('generate');
            }}
            className={`min-h-[40px] flex-1 cursor-pointer whitespace-nowrap rounded-md px-3.5 py-2 text-xs font-medium transition-colors sm:flex-none sm:px-4 sm:text-sm ${
              inputMode === 'video'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Buat dari Video
          </button>
        </div>

        {/* Mobile section switcher */}
        {filename && (
          <nav
            aria-label="Navigasi bagian"
            className="mb-6 flex items-center gap-1 overflow-x-auto rounded-lg border border-slate-800 bg-[#111827] p-1 md:hidden"
          >
            {(
              [
                { id: 'import', label: 'Impor' },
                { id: 'merge', label: 'Gabung' },
                { id: 'generate', label: 'Video' },
                { id: 'cleaner', label: 'Bersih' },
                { id: 'shifter', label: 'Geser' },
                { id: 'preview', label: 'Preview' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavigate(item.id)}
                className={`min-h-[38px] flex-1 cursor-pointer whitespace-nowrap rounded-md px-2 py-1.5 text-xs font-medium transition-colors ${
                  activeSection === item.id
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>
        )}

        <div className="space-y-6">
          <div className={inputMode === 'srt' ? 'block' : 'hidden'}>
            <ImportSection
              filename={filename}
              blockCount={blocks.length}
              hadBom={hadBom}
              lineEnding={lineEnding}
              warnings={parseWarnings}
              error={importError}
              isLoading={isLoadingFile}
              onFileSelect={handleFileSelect}
              onLoadSample={handleLoadSample}
              fileInputRef={fileInputRef}
            />
          </div>

          <div className={inputMode === 'merge' ? 'block' : 'hidden'}>
            <MergeSrtPanel
              activeFilename={filename}
              activeBlocks={blocks}
              activeShiftMs={appliedShiftMs}
              onLoadMergedIntoEditor={handleLoadMergedIntoEditor}
              onNotify={addToast}
            />
          </div>

          <div className={inputMode === 'video' ? 'block' : 'hidden'}>
            <VideoSubtitlePanel
              blocks={blocks}
              appliedShiftMs={appliedShiftMs}
              hasActiveSubtitles={Boolean(filename) && activeCount > 0}
              onSubtitlesGenerated={handleSubtitlesGenerated}
              onJumpToEditor={() => handleNavigate('cleaner')}
              onError={handleVideoError}
            />
          </div>

          {filename && (
            <>
              <CleanerPanel
                blocks={blocks}
                appliedShiftMs={appliedShiftMs}
                keywords={keywords}
                matchMode={matchMode}
                cleanerRemovedCount={cleanerRemovedCount}
                onChangeKeywords={setKeywords}
                onResetKeywords={handleResetKeywords}
                onChangeMatchMode={setMatchMode}
                onConfirmClean={handleConfirmClean}
              />

              <ShifterPanel
                blocks={blocks}
                shiftConfig={shiftConfig}
                appliedShiftMs={appliedShiftMs}
                onChangeConfig={setShiftConfig}
                onApplyShift={handleApplyShift}
                onResetShift={handleResetShift}
              />

              <PreviewPanel
                blocks={blocks}
                appliedShiftMs={appliedShiftMs}
                canUndo={history.length > 0}
                hasAnyChanges={hasAnyChanges}
                onUndo={handleUndo}
                onResetAll={handleResetAll}
                onReprocess={handleReprocess}
                onDeleteBlock={handleDeleteBlock}
                onRestoreBlock={handleRestoreBlock}
                onEditBlock={handleEditBlock}
              />

              <ExportBar
                outputFilename={outputFilename}
                activeCount={activeCount}
                deletedCount={deletedCount}
                appliedShiftMs={appliedShiftMs}
                lineEnding={lineEnding}
                onDownload={handleDownload}
                onCopySrt={handleCopySrt}
              />
            </>
          )}
        </div>
      </main>

      <footer className="mt-12 border-t border-slate-800/80 py-6">
        <div className="mx-auto flex max-w-6xl flex-col items-center justify-between gap-2 px-4 text-xs text-slate-500 sm:flex-row sm:px-6 lg:px-8">
          <p>
            <span className="font-semibold text-slate-400">SUBSYNC</span> · Subtitle
            Time Shifter &amp; Cleaner
          </p>
          <p>
            Edit file .srt berjalan lokal di browser · Audio video hanya diproses untuk transkripsi otomatis.
          </p>
        </div>
      </footer>

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
