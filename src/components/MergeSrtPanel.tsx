import { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Download,
  FilePlus2,
  FileText,
  Layers,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import type { MergeFileItem, MergeMode, SubtitleBlock } from '../types/srt';
import {
  buildMergedFilename,
  getBlockBounds,
  mergeSrtFiles,
} from '../utils/srtMerger';
import {
  downloadSrtFile,
  formatMsToTimestamp,
  formatSignedOffset,
  parseSrt,
  readFileAsUtf8,
  serializeSrt,
  validateSrtFile,
} from '../utils/srtParser';

interface MergeSrtPanelProps {
  /** Currently active file in the editor (optional one-click add to merge queue) */
  activeFilename: string | null;
  activeBlocks: SubtitleBlock[];
  activeShiftMs: number;
  onLoadMergedIntoEditor: (blocks: SubtitleBlock[], filename: string) => void;
  onNotify: (
    type: 'success' | 'error' | 'warning' | 'info',
    title: string,
    description?: string
  ) => void;
}

const GAP_PRESETS = [
  { label: '0 dtk', ms: 0 },
  { label: '0,5 dtk', ms: 500 },
  { label: '1 dtk', ms: 1000 },
  { label: '2 dtk', ms: 2000 },
];

export function MergeSrtPanel({
  activeFilename,
  activeBlocks,
  activeShiftMs,
  onLoadMergedIntoEditor,
  onNotify,
}: MergeSrtPanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);

  const [files, setFiles] = useState<MergeFileItem[]>([]);
  const [mode, setMode] = useState<MergeMode>('sequential');
  const [gapMs, setGapMs] = useState(500);
  const [useManualOffsets, setUseManualOffsets] = useState(false);
  const [combineOverlapping, setCombineOverlapping] = useState(true);
  const [overlapToleranceMs, setOverlapToleranceMs] = useState(500);
  const [customOutputName, setCustomOutputName] = useState('');

  const [isDragging, setIsDragging] = useState(false);
  const [isReading, setIsReading] = useState(false);
  const [readErrors, setReadErrors] = useState<string[]>([]);

  const activeNonDeletedCount = useMemo(
    () => activeBlocks.filter((b) => !b.isDeleted).length,
    [activeBlocks]
  );

  // Live merge result preview
  const mergeResult = useMemo(
    () =>
      mergeSrtFiles(files, {
        mode,
        gapMs,
        useManualOffsets,
        combineOverlapping,
        overlapToleranceMs,
      }),
    [files, mode, gapMs, useManualOffsets, combineOverlapping, overlapToleranceMs]
  );

  const placementMap = useMemo(
    () => new Map(mergeResult.placements.map((p) => [p.fileId, p])),
    [mergeResult.placements]
  );

  const defaultFilename = useMemo(() => buildMergedFilename(files), [files]);
  const finalFilename = useMemo(() => {
    const trimmed = customOutputName.trim();
    if (!trimmed) return defaultFilename;
    return trimmed.toLowerCase().endsWith('.srt') ? trimmed : `${trimmed}.srt`;
  }, [customOutputName, defaultFilename]);

  const previewSampleBlocks = useMemo(() => {
    const list = mergeResult.blocks;
    if (list.length <= 4) return list;
    return [list[0], list[1], list[list.length - 2], list[list.length - 1]];
  }, [mergeResult.blocks]);

  const handleAddFiles = async (incoming: FileList | File[]) => {
    const fileArray = Array.from(incoming);
    if (fileArray.length === 0) return;

    setIsReading(true);
    setReadErrors([]);
    const errors: string[] = [];
    const added: MergeFileItem[] = [];

    try {
      for (const file of fileArray) {
        const validationErr = validateSrtFile(file);
        if (validationErr) {
          errors.push(`${file.name}: ${validationErr}`);
          continue;
        }

        try {
          const text = await readFileAsUtf8(file);
          const parsed = parseSrt(text);
          if (!parsed.success) {
            errors.push(`${file.name}: ${parsed.error ?? 'Format .srt tidak valid.'}`);
            continue;
          }
          const bounds = getBlockBounds(parsed.blocks);
          added.push({
            id: `merge-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            filename: file.name,
            blocks: parsed.blocks,
            hadBom: parsed.hadBom,
            lineEnding: parsed.lineEnding,
            firstStartMs: bounds.firstStartMs,
            lastEndMs: bounds.lastEndMs,
            manualOffsetMs: 0,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Gagal membaca file.';
          errors.push(`${file.name}: ${msg}`);
        }
      }

      if (added.length > 0) {
        setFiles((prev) => [...prev, ...added]);
        onNotify(
          'success',
          `${added.length} file .srt ditambahkan`,
          errors.length > 0
            ? `${errors.length} file dilewati karena tidak valid.`
            : 'Siap digabungkan sesuai urutan yang Anda tentukan.'
        );
      }

      if (errors.length > 0) {
        setReadErrors(errors);
        if (added.length === 0) {
          onNotify('error', 'Gagal memuat file .srt', errors[0]);
        }
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Terjadi kesalahan saat memproses file .srt.';
      setReadErrors([msg]);
      onNotify('error', 'Gagal memuat file .srt', msg);
    } finally {
      setIsReading(false);
    }
  };

  const handleAddActiveEditorFile = () => {
    if (!activeFilename || activeNonDeletedCount === 0) return;

    // Snapshot active editor state (respecting deletions, edits, and shift!)
    const snapshotBlocks: SubtitleBlock[] = activeBlocks
      .filter((b) => !b.isDeleted)
      .map((b, idx) => {
        const startMs = Math.max(0, b.baseStartMs + activeShiftMs);
        const endMs = Math.max(startMs, b.baseEndMs + activeShiftMs);
        return {
          ...b,
          id: `active-snap-${Date.now()}-${idx}`,
          rawIndex: idx + 1,
          rawStartMs: startMs,
          rawEndMs: endMs,
          rawStartTime: formatMsToTimestamp(startMs),
          rawEndTime: formatMsToTimestamp(endMs),
          baseStartMs: startMs,
          baseEndMs: endMs,
          matchedKeywords: [],
        };
      });

    const bounds = getBlockBounds(snapshotBlocks);
    setFiles((prev) => [
      ...prev,
      {
        id: `merge-active-${Date.now()}`,
        filename: activeFilename,
        blocks: snapshotBlocks,
        hadBom: false,
        lineEnding: '\r\n',
        firstStartMs: bounds.firstStartMs,
        lastEndMs: bounds.lastEndMs,
        manualOffsetMs: 0,
      },
    ]);

    onNotify(
      'info',
      'File aktif ditambahkan ke antrean gabung',
      `${activeFilename} (${snapshotBlocks.length} blok)`
    );
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= files.length) return;
    setFiles((prev) => {
      const next = [...prev];
      const temp = next[index];
      next[index] = next[targetIdx];
      next[targetIdx] = temp;
      return next;
    });
  };

  const handleRemoveFile = (id: string) => {
    setFiles((prev) => prev.filter((f) => f.id !== id));
  };

  const handleUpdateManualOffsetSec = (id: string, rawSeconds: string) => {
    const parsed = rawSeconds === '' ? 0 : Number(rawSeconds);
    const offsetMs = Number.isFinite(parsed) ? Math.round(parsed * 1000) : 0;
    setFiles((prev) =>
      prev.map((f) => (f.id === id ? { ...f, manualOffsetMs: offsetMs } : f))
    );
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      setIsDragging(true);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current -= 1;
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleAddFiles(e.dataTransfer.files);
    }
  };

  const handleOpenInEditor = () => {
    if (mergeResult.blocks.length === 0 || files.length < 2) return;
    onLoadMergedIntoEditor(mergeResult.blocks, finalFilename);
  };

  const handleDirectDownload = () => {
    if (mergeResult.blocks.length === 0 || files.length < 2) return;
    const output = serializeSrt(mergeResult.blocks, 0, '\r\n');
    downloadSrtFile(output, finalFilename);
    onNotify(
      'success',
      'File gabungan berhasil diunduh',
      `${finalFilename} (${mergeResult.outputBlockCount} blok)`
    );
  };

  const canMerge = files.length >= 2 && mergeResult.blocks.length > 0;

  return (
    <section
      id="merge"
      aria-label="Gabungkan beberapa file subtitle SRT"
      className="rounded-xl border border-slate-800 bg-[#111827] p-5 sm:p-6"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".srt,text/plain,application/x-subrip"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void handleAddFiles(e.target.files);
          }
          e.target.value = '';
        }}
        className="sr-only"
      />

      {/* Section Header */}
      <div className="flex flex-col gap-3 border-b border-slate-800 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-slate-100">
            Gabungkan File Subtitle (.SRT)
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Sambung beberapa bagian subtitle secara berurutan atau satukan dua jalur
            subtitle (misalnya bilingual) secara lokal di browser.
          </p>
        </div>

        {/* Mode toggle */}
        <div
          role="group"
          aria-label="Mode penggabungan subtitle"
          className="inline-flex shrink-0 items-center self-start rounded-lg border border-slate-800 bg-[#0B1120] p-1"
        >
          <button
            type="button"
            onClick={() => setMode('sequential')}
            className={`min-h-[34px] cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === 'sequential'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Berurutan
          </button>
          <button
            type="button"
            onClick={() => setMode('overlay')}
            className={`min-h-[34px] cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              mode === 'overlay'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Bersamaan
          </button>
        </div>
      </div>

      {/* Add / Dropzone Bar */}
      <div
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`mt-5 rounded-xl border border-dashed p-5 text-center transition-colors ${
          isDragging
            ? 'border-blue-400 bg-blue-500/10'
            : 'border-slate-700 bg-[#0B1120]/60 hover:border-slate-600'
        }`}
      >
        <div className="flex flex-col items-center justify-center gap-3 sm:flex-row sm:flex-wrap">
          <button
            type="button"
            disabled={isReading}
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:opacity-50"
          >
            <FilePlus2 className="h-4 w-4" aria-hidden="true" />
            <span>
              {isReading
                ? 'Membaca file...'
                : files.length === 0
                  ? 'Pilih Beberapa File .SRT'
                  : 'Tambah File .SRT'}
            </span>
          </button>

          {activeFilename && activeNonDeletedCount > 0 && (
            <button
              type="button"
              onClick={handleAddActiveEditorFile}
              className="inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="max-w-[200px] truncate">
                Tambahkan {activeFilename}
              </span>
            </button>
          )}
        </div>

        <p className="mt-2.5 text-xs text-slate-500">
          {isDragging
            ? 'Lepaskan file .srt di sini untuk menambahkannya ke antrean.'
            : 'Anda dapat menyeret sekaligus 2 atau lebih file .srt. Semua diproses lokal di browser.'}
        </p>
      </div>

      {/* Invalid file error list */}
      {readErrors.length > 0 && (
        <div
          role="alert"
          className="mt-4 flex items-start gap-2.5 rounded-lg border border-rose-500/35 bg-rose-950/30 p-3.5 text-xs text-rose-200"
        >
          <AlertCircle
            className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
            aria-hidden="true"
          />
          <ul className="space-y-1">
            {readErrors.map((err, idx) => (
              <li key={idx}>{err}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Queue & Settings */}
      {files.length > 0 && (
        <div className="mt-6 grid gap-6 lg:grid-cols-12">
          {/* Left column: Reorderable File Queue */}
          <div className="lg:col-span-7">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-200">
                Daftar file ({files.length})
              </span>
              <button
                type="button"
                onClick={() => {
                  setFiles([]);
                  setReadErrors([]);
                  setCustomOutputName('');
                }}
                className="cursor-pointer text-xs text-slate-400 transition-colors hover:text-rose-400"
              >
                Kosongkan semua
              </button>
            </div>

            <div className="mt-2.5 divide-y divide-slate-800/80 overflow-hidden rounded-lg border border-slate-800 bg-[#0B1120]/70">
              {files.map((item, idx) => {
                const placement = placementMap.get(item.id);
                const showOffsetField =
                  mode === 'overlay' || (mode === 'sequential' && useManualOffsets);

                return (
                  <div key={item.id} className="p-3.5 sm:px-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <span className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-slate-400">
                          {idx + 1}.
                        </span>
                        <div className="min-w-0">
                          <p className="flex items-center gap-1.5 truncate text-sm font-medium text-slate-100">
                            <FileText
                              className="h-3.5 w-3.5 shrink-0 text-blue-400"
                              aria-hidden="true"
                            />
                            <span className="truncate">{item.filename}</span>
                          </p>
                          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums text-slate-400">
                            <span>{item.blocks.length} blok</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              Asli {formatMsToTimestamp(item.firstStartMs)} –{' '}
                              {formatMsToTimestamp(item.lastEndMs)}
                            </span>
                          </p>
                          {placement && (
                            <p className="mt-1 font-mono text-[11px] tabular-nums text-blue-300">
                              Hasil {formatMsToTimestamp(placement.resultStartMs)} –{' '}
                              {formatMsToTimestamp(placement.resultEndMs)}
                              {placement.appliedOffsetMs !== 0 && (
                                <span className="ml-1.5 text-slate-400">
                                  (geser {formatSignedOffset(placement.appliedOffsetMs)})
                                </span>
                              )}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => handleMove(idx, -1)}
                          aria-label={`Pindahkan ${item.filename} ke atas`}
                          className="cursor-pointer rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === files.length - 1}
                          onClick={() => handleMove(idx, 1)}
                          aria-label={`Pindahkan ${item.filename} ke bawah`}
                          className="cursor-pointer rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveFile(item.id)}
                          aria-label={`Hapus ${item.filename} dari antrean`}
                          className="cursor-pointer rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {showOffsetField && (
                      <div className="mt-2.5 flex items-center gap-2 pl-6">
                        <label
                          htmlFor={`offset-${item.id}`}
                          className="text-xs text-slate-400"
                        >
                          Offset manual (detik):
                        </label>
                        <input
                          id={`offset-${item.id}`}
                          type="number"
                          step="0.1"
                          value={item.manualOffsetMs / 1000}
                          onChange={(e) =>
                            handleUpdateManualOffsetSec(item.id, e.target.value)
                          }
                          className="w-24 rounded border border-slate-700 bg-[#111827] px-2 py-1 text-right font-mono text-xs tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
                        />
                        <span className="text-[11px] text-slate-500">
                          (bisa +/-)
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {files.length === 1 && (
              <p className="mt-2.5 text-xs text-amber-300">
                Tambahkan minimal 1 file .srt lagi untuk mulai menggabungkan.
              </p>
            )}
          </div>

          {/* Right column: Options, Live Preview & Actions */}
          <div className="flex flex-col gap-4 lg:col-span-5">
            {mode === 'sequential' ? (
              <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0B1120]/70 p-4">
                <p className="text-xs font-semibold text-slate-200">
                  Pengaturan sambung berurutan
                </p>

                <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={!useManualOffsets}
                    onChange={(e) => setUseManualOffsets(!e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-blue-500"
                  />
                  <span>
                    Otomatis sambung setelah blok terakhir file sebelumnya
                  </span>
                </label>

                {!useManualOffsets && (
                  <div className="pt-1">
                    <label
                      htmlFor="merge-gap-ms"
                      className="block text-xs text-slate-400"
                    >
                      Jeda antar file (milidetik)
                    </label>
                    <input
                      id="merge-gap-ms"
                      type="number"
                      min={0}
                      max={60000}
                      step={100}
                      inputMode="numeric"
                      value={gapMs}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setGapMs(
                          Number.isFinite(val) ? Math.max(0, Math.min(60000, Math.round(val))) : 0
                        );
                      }}
                      className="mt-1.5 min-h-[40px] w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-sm tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {GAP_PRESETS.map((preset) => (
                        <button
                          key={preset.ms}
                          type="button"
                          onClick={() => setGapMs(preset.ms)}
                          className={`cursor-pointer rounded border px-2.5 py-1 font-mono text-[11px] tabular-nums transition-colors ${
                            gapMs === preset.ms
                              ? 'border-blue-500 bg-blue-600/20 text-blue-300'
                              : 'border-slate-700 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0B1120]/70 p-4">
                <p className="text-xs font-semibold text-slate-200">
                  Pengaturan gabung bersamaan (bilingual)
                </p>

                <label className="flex cursor-pointer items-start gap-2.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={combineOverlapping}
                    onChange={(e) => setCombineOverlapping(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-blue-500"
                  />
                  <span>
                    Satukan blok yang waktunya bertumpuk menjadi 1 blok multi-baris
                  </span>
                </label>

                {combineOverlapping && (
                  <div className="pt-1">
                    <label
                      htmlFor="overlap-tolerance-ms"
                      className="block text-xs text-slate-400"
                    >
                      Toleransi kemiripan waktu mulai (ms)
                    </label>
                    <input
                      id="overlap-tolerance-ms"
                      type="number"
                      min={0}
                      max={3000}
                      step={50}
                      inputMode="numeric"
                      value={overlapToleranceMs}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setOverlapToleranceMs(
                          Number.isFinite(val) ? Math.max(0, Math.min(3000, Math.round(val))) : 0
                        );
                      }}
                      className="mt-1.5 min-h-[40px] w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-sm tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Output Summary & Preview */}
            <div className="rounded-lg border border-slate-800 bg-[#0B1120]/70 p-4">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-slate-200">
                  Ringkasan hasil gabungan
                </span>
                <span className="font-mono tabular-nums text-emerald-400">
                  {mergeResult.outputBlockCount} blok
                </span>
              </div>

              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums text-slate-400">
                <span>
                  {formatMsToTimestamp(mergeResult.totalStartMs)} –{' '}
                  {formatMsToTimestamp(mergeResult.totalEndMs)}
                </span>
                {mergeResult.combinedOverlapCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-blue-300">
                      {mergeResult.combinedOverlapCount} blok bertumpuk disatukan
                    </span>
                  </>
                )}
              </p>

              {previewSampleBlocks.length > 0 && (
                <div className="mt-3 divide-y divide-slate-800/80 border-t border-slate-800 pt-2">
                  {previewSampleBlocks.map((b, idx) => (
                    <div key={`${b.id}-${idx}`} className="py-2 text-xs">
                      <p className="font-mono text-[11px] tabular-nums text-slate-500">
                        #{b.rawIndex} · {b.rawStartTime} --&gt; {b.rawEndTime}
                      </p>
                      <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-slate-200">
                        {b.text}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-3 border-t border-slate-800 pt-3">
                <label
                  htmlFor="merged-filename"
                  className="block text-xs text-slate-400"
                >
                  Nama file hasil
                </label>
                <input
                  id="merged-filename"
                  type="text"
                  value={customOutputName}
                  onChange={(e) => setCustomOutputName(e.target.value)}
                  placeholder={defaultFilename}
                  className="mt-1 min-h-[38px] w-full rounded-lg border border-slate-700 bg-[#111827] px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>

            {/* Action buttons */}
            <div className="flex flex-col gap-2">
              <button
                type="button"
                disabled={!canMerge}
                onClick={handleOpenInEditor}
                className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
              >
                <Layers className="h-4 w-4" aria-hidden="true" />
                <span>Gabungkan &amp; Buka di Editor</span>
              </button>

              <button
                type="button"
                disabled={!canMerge}
                onClick={handleDirectDownload}
                className="inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>Unduh Langsung .SRT</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
