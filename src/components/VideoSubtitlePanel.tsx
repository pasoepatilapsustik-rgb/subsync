import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Film,
  Loader2,
  Music,
  Square,
  Subtitles,
  Upload,
  X,
} from 'lucide-react';
import type {
  GeneratedSegment,
  SubtitleBlock,
  SubtitleLanguage,
} from '../types/srt';
import {
  extractAudioChunksFromMedia,
  formatShortClock,
  validateMediaFile,
} from '../utils/audioExtractor';
import { getEffectiveTimes } from '../utils/srtParser';

interface VideoSubtitlePanelProps {
  /** Currently active subtitle blocks (used for live overlay preview on video) */
  blocks: SubtitleBlock[];
  appliedShiftMs: number;
  hasActiveSubtitles: boolean;
  onSubtitlesGenerated: (segments: GeneratedSegment[], sourceVideoName: string) => void;
  onError: (title: string, description?: string) => void;
}

const LANGUAGE_OPTIONS: Array<{ value: SubtitleLanguage; label: string }> = [
  { value: 'auto', label: 'Otomatis (sesuai audio)' },
  { value: 'id', label: 'Bahasa Indonesia' },
  { value: 'en', label: 'English (Inggris)' },
  { value: 'ja', label: '日本語 (Jepang)' },
  { value: 'ko', label: '한국어 (Korea)' },
  { value: 'zh', label: '中文 (Mandarin)' },
  { value: 'ms', label: 'Bahasa Melayu' },
  { value: 'ar', label: 'العربية (Arab)' },
  { value: 'es', label: 'Español (Spanyol)' },
];

export function VideoSubtitlePanel({
  blocks,
  appliedShiftMs,
  hasActiveSubtitles,
  onSubtitlesGenerated,
  onError,
}: VideoSubtitlePanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);

  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [language, setLanguage] = useState<SubtitleLanguage>('auto');
  const [translateToId, setTranslateToId] = useState(false);
  const [showLiveOverlay, setShowLiveOverlay] = useState(true);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [previewError, setPreviewError] = useState(false);

  const [isGenerating, setIsGenerating] = useState(false);
  const [progressPercent, setProgressPercent] = useState(0);
  const [progressLabel, setProgressLabel] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const isVideoFile = useMemo(() => {
    if (!mediaFile) return false;
    return (
      mediaFile.type.startsWith('video/') ||
      /\.(mp4|webm|mov|m4v|ogg)$/i.test(mediaFile.name)
    );
  }, [mediaFile]);

  // Create and revoke local preview URL cleanly
  useEffect(() => {
    if (!mediaFile) {
      setMediaUrl(null);
      setPreviewError(false);
      return;
    }
    const url = URL.createObjectURL(mediaFile);
    setMediaUrl(url);
    setPreviewError(false);
    setCurrentTimeMs(0);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [mediaFile]);

  // Abort ongoing request and guard state updates on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
    };
  }, []);

  // Compute live subtitle text matching current playback timestamp
  const liveSubtitleText = useMemo(() => {
    if (!showLiveOverlay || !hasActiveSubtitles || blocks.length === 0) {
      return '';
    }
    for (const block of blocks) {
      if (block.isDeleted) continue;
      const { startMs, endMs } = getEffectiveTimes(block, appliedShiftMs);
      if (currentTimeMs >= startMs && currentTimeMs <= endMs) {
        return block.text;
      }
    }
    return '';
  }, [showLiveOverlay, hasActiveSubtitles, blocks, appliedShiftMs, currentTimeMs]);

  const handleSelectFile = (file: File) => {
    setLocalError(null);
    const validationError = validateMediaFile(file);
    if (validationError) {
      setLocalError(validationError);
      onError('File media tidak valid', validationError);
      return;
    }
    setMediaFile(file);
    setProgressPercent(0);
    setProgressLabel('');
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
    const dropped = e.dataTransfer.files?.[0];
    if (dropped) {
      handleSelectFile(dropped);
    }
  };

  const handleClearMedia = () => {
    if (isGenerating) {
      abortControllerRef.current?.abort();
    }
    setMediaFile(null);
    setLocalError(null);
    setProgressPercent(0);
    setProgressLabel('');
  };

  const handleStopGeneration = () => {
    abortControllerRef.current?.abort();
  };

  const handleGenerate = async () => {
    if (!mediaFile || isGenerating) return;

    setLocalError(null);
    setIsGenerating(true);
    setProgressPercent(5);
    setProgressLabel('Mengekstrak trek audio dari media di browser...');

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const extracted = await extractAudioChunksFromMedia(mediaFile);

      if (controller.signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const totalChunks = extracted.chunks.length;
      const allSegments: GeneratedSegment[] = [];

      for (let i = 0; i < totalChunks; i++) {
        const chunk = extracted.chunks[i];
        const rangeLabel =
          chunk.durationMs > 0
            ? ` (${formatShortClock(chunk.offsetMs)} – ${formatShortClock(
                chunk.offsetMs + chunk.durationMs
              )})`
            : '';

        setProgressLabel(
          `Membuat subtitle bagian ${i + 1} dari ${totalChunks}${rangeLabel}...`
        );
        setProgressPercent(
          Math.min(92, Math.round(15 + (i / totalChunks) * 75))
        );

        const response = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            data: chunk.base64Data,
            mimeType: chunk.mimeType,
            language,
            translateToId: language === 'id' ? false : translateToId,
            chunkOffsetMs: chunk.offsetMs,
            chunkDurationMs: chunk.durationMs,
          }),
          signal: controller.signal,
        });

        const payload = (await response.json().catch(() => ({}))) as {
          segments?: GeneratedSegment[];
          error?: string;
        };

        if (!response.ok) {
          throw new Error(
            payload.error || 'Terjadi kesalahan saat membuat subtitle otomatis.'
          );
        }

        if (Array.isArray(payload.segments)) {
          allSegments.push(...payload.segments);
        }

        setProgressPercent(
          Math.min(96, Math.round(15 + ((i + 1) / totalChunks) * 80))
        );
      }

      if (allSegments.length === 0) {
        const emptyMsg =
          'Tidak ditemukan percakapan yang jelas pada media ini untuk dijadikan subtitle.';
        setLocalError(emptyMsg);
        onError('Subtitle kosong', emptyMsg);
        return;
      }

      setProgressPercent(100);
      setProgressLabel('Selesai menyusun subtitle.');

      // Sort chronologically and remove potential overlapping edge timestamps
      const sorted = [...allSegments].sort((a, b) => a.startMs - b.startMs);
      for (let i = 0; i < sorted.length - 1; i++) {
        if (sorted[i].endMs > sorted[i + 1].startMs) {
          sorted[i].endMs = Math.max(
            sorted[i].startMs + 250,
            sorted[i + 1].startMs - 40
          );
        }
      }

      if (!mountedRef.current) return;

      const baseName = mediaFile.name.replace(/\.[^.]+$/, '');
      onSubtitlesGenerated(sorted, `${baseName}.srt`);
    } catch (err) {
      const errObj =
        err && typeof err === 'object'
          ? (err as { name?: string; message?: string })
          : null;
      if (errObj?.name === 'AbortError' || controller.signal.aborted) {
        if (mountedRef.current) {
          setProgressLabel('Proses dihentikan.');
          setProgressPercent(0);
        }
        return;
      }
      if (!mountedRef.current) return;
      const isNetworkError =
        err instanceof TypeError && err.message.toLowerCase().includes('fetch');
      const message = isNetworkError
        ? 'Koneksi ke server terputus saat membuat subtitle. Pastikan koneksi stabil lalu coba lagi.'
        : err instanceof Error
          ? err.message
          : 'Gagal membuat subtitle dari video.';
      setLocalError(message);
      onError('Pembuatan subtitle gagal', message);
    } finally {
      if (mountedRef.current) {
        setIsGenerating(false);
      }
      abortControllerRef.current = null;
    }
  };

  const formattedFileSize = mediaFile
    ? mediaFile.size >= 1024 * 1024
      ? `${(mediaFile.size / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`
      : `${Math.max(1, Math.round(mediaFile.size / 1024))} KB`
    : '';

  return (
    <section
      id="generate"
      aria-label="Buat subtitle otomatis dari video"
      className="rounded-xl border border-slate-800 bg-[#111827] p-5 sm:p-6"
    >
      <input
        ref={inputRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,video/ogg,audio/*,.mp4,.webm,.mov,.m4v,.mp3,.wav,.m4a,.aac,.ogg,.flac"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleSelectFile(file);
          e.target.value = '';
        }}
        className="sr-only"
      />

      <div className="flex flex-col gap-2 border-b border-slate-800 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-slate-100">
            Buat Subtitle dari Video
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Unggah video atau audio untuk ditranskripsi otomatis menjadi blok subtitle{' '}
            <span className="font-mono text-slate-300">.srt</span> lengkap dengan
            timestamp yang siap diedit, dibersihkan, atau digeser.
          </p>
        </div>

        {mediaFile && (
          <button
            type="button"
            disabled={isGenerating}
            onClick={() => inputRef.current?.click()}
            className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 self-start whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 disabled:opacity-50"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Ganti Media</span>
          </button>
        )}
      </div>

      {!mediaFile ? (
        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`mt-5 rounded-xl border border-dashed p-8 text-center transition-colors sm:p-10 ${
            isDragging
              ? 'border-blue-400 bg-blue-500/10'
              : 'border-slate-700 bg-[#0B1120]/60 hover:border-slate-600'
          }`}
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-slate-700 bg-slate-800/80 text-blue-400">
            <Film className="h-6 w-6" aria-hidden="true" />
          </div>

          <h3 className="mt-4 text-base font-semibold text-slate-100">
            {isDragging ? 'Lepaskan file video atau audio di sini' : 'Unggah video atau audio'}
          </h3>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-400">
            Mendukung <span className="font-mono text-slate-300">.mp4</span>,{' '}
            <span className="font-mono text-slate-300">.webm</span>,{' '}
            <span className="font-mono text-slate-300">.mov</span>,{' '}
            <span className="font-mono text-slate-300">.mp3</span>,{' '}
            <span className="font-mono text-slate-300">.wav</span>, dan{' '}
            <span className="font-mono text-slate-300">.m4a</span>.
          </p>

          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="mt-5 inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
          >
            <Upload className="h-4 w-4" aria-hidden="true" />
            <span>Pilih Video / Audio</span>
          </button>

          <p className="mt-5 text-xs text-slate-500">
            Audio diekstrak langsung di browser untuk ukuran lebih ringan sebelum
            ditranskripsi menjadi subtitle.
          </p>

          {localError && (
            <div
              role="alert"
              className="mx-auto mt-5 flex max-w-lg items-start gap-3 rounded-lg border border-rose-500/35 bg-rose-950/30 p-3.5 text-left text-xs text-rose-200"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
                aria-hidden="true"
              />
              <span>{localError}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="mt-5 grid gap-6 lg:grid-cols-12">
          {/* Left column: Local video/audio preview with live subtitle overlay */}
          <div className="lg:col-span-7">
            <div className="mb-2 flex items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-slate-300">
                {isVideoFile ? (
                  <Film className="h-4 w-4 shrink-0 text-blue-400" aria-hidden="true" />
                ) : (
                  <Music className="h-4 w-4 shrink-0 text-blue-400" aria-hidden="true" />
                )}
                <span className="truncate font-medium">{mediaFile.name}</span>
                <span className="shrink-0 text-slate-500" aria-hidden="true">
                  ·
                </span>
                <span className="shrink-0 font-mono tabular-nums text-slate-400">
                  {formattedFileSize}
                </span>
              </div>

              <button
                type="button"
                onClick={handleClearMedia}
                aria-label="Hapus file media"
                className="cursor-pointer rounded p-1 text-slate-400 transition-colors hover:bg-slate-800 hover:text-rose-400"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {mediaUrl && isVideoFile ? (
              <div className="relative overflow-hidden rounded-lg border border-slate-800 bg-black">
                <video
                  ref={videoRef}
                  src={mediaUrl}
                  controls
                  playsInline
                  onError={() => setPreviewError(true)}
                  onTimeUpdate={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onSeeked={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  className="aspect-video w-full object-contain"
                />
                {liveSubtitleText && (
                  <div
                    aria-live="off"
                    className="pointer-events-none absolute inset-x-4 bottom-12 flex justify-center text-center"
                  >
                    <p className="max-w-[90%] whitespace-pre-wrap rounded bg-black/75 px-3 py-1.5 text-sm font-medium leading-snug text-white shadow-lg sm:text-base">
                      {liveSubtitleText}
                    </p>
                  </div>
                )}
              </div>
            ) : mediaUrl ? (
              <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-5">
                <audio
                  src={mediaUrl}
                  controls
                  onError={() => setPreviewError(true)}
                  onTimeUpdate={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onSeeked={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  className="w-full"
                />
                {liveSubtitleText && (
                  <p className="mt-4 whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-900/70 px-4 py-3 text-center text-sm text-slate-100">
                    {liveSubtitleText}
                  </p>
                )}
              </div>
            ) : null}

            {previewError && (
              <p className="mt-2 text-xs text-amber-300">
                Preview media tidak dapat diputar oleh codec browser ini, namun Anda tetap
                dapat mencoba menekan &ldquo;Buat Subtitle Otomatis&rdquo;.
              </p>
            )}

            {hasActiveSubtitles && (
              <label className="mt-2.5 inline-flex cursor-pointer items-center gap-2 text-xs text-slate-400">
                <input
                  type="checkbox"
                  checked={showLiveOverlay}
                  onChange={(e) => setShowLiveOverlay(e.target.checked)}
                  className="h-3.5 w-3.5 accent-blue-500"
                />
                <span>Tampilkan preview subtitle langsung saat memutar media</span>
              </label>
            )}
          </div>

          {/* Right column: Generation settings & progress */}
          <div className="flex flex-col justify-between gap-4 lg:col-span-5">
            <div className="space-y-4">
              <div>
                <label
                  htmlFor="subtitle-language"
                  className="block text-xs font-medium text-slate-300"
                >
                  Bahasa dalam video / audio
                </label>
                <select
                  id="subtitle-language"
                  disabled={isGenerating}
                  value={language}
                  onChange={(e) => {
                    const next = e.target.value as SubtitleLanguage;
                    setLanguage(next);
                    if (next === 'id') setTranslateToId(false);
                  }}
                  className="mt-1.5 min-h-[42px] w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-60"
                >
                  {LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <label
                className={`flex items-start gap-2.5 rounded-lg border border-slate-800 bg-[#0B1120]/70 p-3 text-sm ${
                  language === 'id' || isGenerating
                    ? 'cursor-not-allowed opacity-50'
                    : 'cursor-pointer hover:border-slate-700'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={language === 'id' || isGenerating}
                  checked={language === 'id' ? false : translateToId}
                  onChange={(e) => setTranslateToId(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-blue-500"
                />
                <div>
                  <span className="block font-medium text-slate-200">
                    Terjemahkan ke Bahasa Indonesia
                  </span>
                  <span className="block text-xs text-slate-500">
                    Ubah dialog bahasa asing langsung menjadi subtitle Indonesia.
                  </span>
                </div>
              </label>

              <p className="text-xs leading-relaxed text-slate-500">
                Video berdurasi panjang otomatis diproses per potongan 90 detik agar
                hasil timestamp tetap akurat dan stabil.
              </p>

              {isGenerating && (
                <div className="rounded-lg border border-blue-500/25 bg-blue-950/20 p-3.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="flex items-center gap-2 font-medium text-blue-200">
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin text-blue-400"
                        aria-hidden="true"
                      />
                      <span>{progressLabel || 'Memproses media...'}</span>
                    </span>
                    <span className="font-mono tabular-nums text-blue-300">
                      {progressPercent}%
                    </span>
                  </div>
                  <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className="h-full bg-blue-500 transition-all duration-300"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                </div>
              )}

              {localError && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-lg border border-rose-500/35 bg-rose-950/30 p-3 text-xs text-rose-200"
                >
                  <AlertCircle
                    className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
                    aria-hidden="true"
                  />
                  <span>{localError}</span>
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2 pt-2 sm:flex-row">
              {isGenerating ? (
                <button
                  type="button"
                  onClick={handleStopGeneration}
                  className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-rose-500/40 bg-rose-950/40 px-5 py-2.5 text-sm font-semibold text-rose-200 transition-colors hover:bg-rose-900/50"
                >
                  <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                  <span>Hentikan</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleGenerate}
                  className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
                >
                  <Subtitles className="h-4 w-4" aria-hidden="true" />
                  <span>Buat Subtitle Otomatis</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
