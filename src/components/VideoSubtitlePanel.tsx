import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  CheckCircle2,
  Circle,
  Clock,
  Film,
  Loader2,
  Music,
  Play,
  RotateCcw,
  Square,
  Subtitles,
  Upload,
  X,
  XCircle,
} from 'lucide-react';
import type {
  GeneratedSegment,
  SubtitleBlock,
  SubtitleLanguage,
} from '../types/srt';
import {
  CHUNK_DURATION_SECONDS,
  deleteServerMediaJob,
  extractAudioChunksLocally,
  formatShortClock,
  readMediaDurationMs,
  shouldUseServerStreamingExtraction,
  uploadAndPrepareMediaOnServer,
  validateMediaFile,
  type AudioChunkDescriptor,
  type LazyExtractedAudioResult,
} from '../utils/audioExtractor';
import {
  formatSignedOffset,
  getEffectiveTimes,
  serializeVtt,
} from '../utils/srtParser';

interface VideoSubtitlePanelProps {
  /** Currently active subtitle blocks (used for live overlay preview on video) */
  blocks: SubtitleBlock[];
  appliedShiftMs: number;
  hasActiveSubtitles: boolean;
  onSubtitlesGenerated: (segments: GeneratedSegment[], sourceVideoName: string) => void;
  onJumpToEditor: () => void;
  onError: (title: string, description?: string) => void;
}

type StepStatus = 'pending' | 'active' | 'done' | 'error' | 'aborted';

interface ProcessStep {
  id: 'validate' | 'extract' | 'transcribe' | 'finalize';
  title: string;
  detail: string;
  status: StepStatus;
}

interface ChunkProgress {
  index: number;
  label: string;
  status: 'pending' | 'active' | 'retrying' | 'done' | 'error';
  cueCount: number;
  note?: string;
}

interface ResumableSession {
  mode: 'server' | 'local';
  serverJobId: string | null;
  localExtractor: LazyExtractedAudioResult | null;
  chunks: AudioChunkDescriptor[];
  completedSegments: Map<number, GeneratedSegment[]>;
  nextChunkIndex: number;
  language: SubtitleLanguage;
  translateToId: boolean;
  sourceFileName: string;
}

type SubtitleSize = 'sm' | 'md' | 'lg';
type SubtitlePosition = 'bottom' | 'raised';
type SubtitleBackdrop = 'box' | 'outline';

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

const INITIAL_STEPS: ProcessStep[] = [
  {
    id: 'validate',
    title: 'Membaca & validasi media',
    detail: 'Menunggu proses dimulai',
    status: 'pending',
  },
  {
    id: 'extract',
    title: 'Ekstraksi & pemotongan audio',
    detail: `Memecah audio per ${CHUNK_DURATION_SECONDS / 60} menit agar ringan`,
    status: 'pending',
  },
  {
    id: 'transcribe',
    title: 'Transkripsi & sinkronisasi timestamp',
    detail: 'Mengubah dialog menjadi teks ber-timestamp',
    status: 'pending',
  },
  {
    id: 'finalize',
    title: 'Penyusunan & preview pada video',
    detail: 'Mengurutkan blok & merapikan waktu',
    status: 'pending',
  },
];

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function mergeAndCleanSegments(raw: GeneratedSegment[]): GeneratedSegment[] {
  const sorted = [...raw].sort((a, b) => a.startMs - b.startMs);
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i].endMs > sorted[i + 1].startMs) {
      sorted[i] = {
        ...sorted[i],
        endMs: Math.max(sorted[i].startMs + 250, sorted[i + 1].startMs - 40),
      };
    }
  }
  return sorted;
}

function collectSessionSegments(session: ResumableSession): GeneratedSegment[] {
  const combined: GeneratedSegment[] = [];
  const sortedKeys = Array.from(session.completedSegments.keys()).sort((a, b) => a - b);
  for (const key of sortedKeys) {
    const items = session.completedSegments.get(key);
    if (items && items.length > 0) {
      combined.push(...items);
    }
  }
  return combined;
}

async function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort);
  });
}

export function VideoSubtitlePanel({
  blocks,
  appliedShiftMs,
  hasActiveSubtitles,
  onSubtitlesGenerated,
  onJumpToEditor,
  onError,
}: VideoSubtitlePanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const activeCueRowRef = useRef<HTMLButtonElement | null>(null);
  const cueListContainerRef = useRef<HTMLDivElement | null>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const sessionRef = useRef<ResumableSession | null>(null);

  const [hasServerFfmpeg, setHasServerFfmpeg] = useState(false);

  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaDurationMs, setMediaDurationMs] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const [language, setLanguage] = useState<SubtitleLanguage>('auto');
  const [translateToId, setTranslateToId] = useState(false);

  // Live preview styling & playback state
  const [showLiveOverlay, setShowLiveOverlay] = useState(true);
  const [subtitleSize, setSubtitleSize] = useState<SubtitleSize>('md');
  const [subtitlePosition, setSubtitlePosition] =
    useState<SubtitlePosition>('bottom');
  const [subtitleBackdrop, setSubtitleBackdrop] =
    useState<SubtitleBackdrop>('box');
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [previewError, setPreviewError] = useState(false);

  // Process tracking state
  const [isGenerating, setIsGenerating] = useState(false);
  const [hasCompletedRun, setHasCompletedRun] = useState(false);
  const [progressPercent, setProgressPercent] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [steps, setSteps] = useState<ProcessStep[]>(INITIAL_STEPS);
  const [chunkProgress, setChunkProgress] = useState<ChunkProgress[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [resumeInfo, setResumeInfo] = useState<{
    nextChunkNumber: number;
    totalChunks: number;
    completedCueCount: number;
  } | null>(null);

  // Check server streaming extraction capabilities once on mount
  useEffect(() => {
    const capController = new AbortController();
    fetch('/api/capabilities', { signal: capController.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { hasFfmpeg?: boolean } | null) => {
        if (!capController.signal.aborted && mountedRef.current && data?.hasFfmpeg) {
          setHasServerFfmpeg(true);
        }
      })
      .catch(() => {});
    return () => {
      capController.abort();
    };
  }, []);

  const disposeActiveSession = (cleanupRemote = true) => {
    const existing = sessionRef.current;
    if (!existing) return;
    existing.localExtractor?.dispose();
    if (cleanupRemote && existing.serverJobId) {
      deleteServerMediaJob(existing.serverJobId);
    }
    sessionRef.current = null;
    if (mountedRef.current) {
      setResumeInfo(null);
    }
  };

  const isVideoFile = useMemo(() => {
    if (!mediaFile) return false;
    return (
      mediaFile.type.startsWith('video/') ||
      /\.(mp4|webm|mov|m4v|mkv|avi|ogg)$/i.test(mediaFile.name)
    );
  }, [mediaFile]);

  const activeCues = useMemo(() => {
    return blocks
      .filter((b) => !b.isDeleted)
      .map((block, idx) => {
        const eff = getEffectiveTimes(block, appliedShiftMs);
        const startMs = Math.max(0, Math.round(eff.startMs));
        const endMs = Math.max(startMs + 250, Math.round(eff.endMs));
        return {
          id: block.id,
          index: idx + 1,
          startMs,
          endMs,
          startTime: eff.startTime,
          endTime: eff.endTime,
          text: block.text,
        };
      })
      .sort((a, b) => a.startMs - b.startMs);
  }, [blocks, appliedShiftMs]);

  // Native WebVTT track URL (enables subtitles in fullscreen video mode too)
  const vttUrl = useMemo(() => {
    if (!showLiveOverlay || activeCues.length === 0) return null;
    const vttText = serializeVtt(blocks, appliedShiftMs);
    const blob = new Blob([vttText], { type: 'text/vtt;charset=utf-8' });
    return URL.createObjectURL(blob);
  }, [showLiveOverlay, activeCues.length, blocks, appliedShiftMs]);

  useEffect(() => {
    return () => {
      if (vttUrl) URL.revokeObjectURL(vttUrl);
    };
  }, [vttUrl]);

  // Create and revoke local preview URL cleanly
  useEffect(() => {
    if (!mediaFile) {
      setMediaUrl(null);
      setMediaDurationMs(0);
      setPreviewError(false);
      return;
    }
    const url = URL.createObjectURL(mediaFile);
    setMediaUrl(url);
    setPreviewError(false);
    setCurrentTimeMs(0);
    setIsPlaying(false);

    let cancelled = false;
    readMediaDurationMs(mediaFile)
      .then((dur) => {
        if (!cancelled && mountedRef.current && dur > 0) {
          setMediaDurationMs(dur);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      URL.revokeObjectURL(url);
    };
  }, [mediaFile]);

  // Frame-accurate playback sync while video/audio is playing
  useEffect(() => {
    const el = mediaRef.current;
    if (!el || !isPlaying) return;
    let rafId = 0;
    let lastMs = -1;

    const tick = () => {
      const target = mediaRef.current;
      if (target) {
        const ms = Math.round(target.currentTime * 1000);
        if (ms !== lastMs) {
          lastMs = ms;
          setCurrentTimeMs(ms);
        }
        if (target.paused || target.ended) {
          setIsPlaying(false);
          return;
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, mediaUrl]);

  // Enable native WebVTT captions only inside fullscreen (avoid double subtitles inline)
  useEffect(() => {
    const handleFullscreenChange = () => {
      const video = mediaRef.current as HTMLVideoElement | null;
      if (!video || !video.textTracks) return;
      const isFs = document.fullscreenElement === video;
      for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = isFs && showLiveOverlay ? 'showing' : 'hidden';
      }
    };
    handleFullscreenChange();
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, [vttUrl, showLiveOverlay]);

  // Elapsed timer during generation
  useEffect(() => {
    if (isGenerating) {
      const startedAt = Date.now();
      setElapsedSec(0);
      timerIntervalRef.current = setInterval(() => {
        setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
      }, 1000);
    } else if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
        timerIntervalRef.current = null;
      }
    };
  }, [isGenerating]);

  // Abort ongoing request and clean up temporary resources on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
      const existing = sessionRef.current;
      if (existing) {
        existing.localExtractor?.dispose();
        if (existing.serverJobId) {
          deleteServerMediaJob(existing.serverJobId);
        }
        sessionRef.current = null;
      }
    };
  }, []);

  // Active cues matching current playback timestamp (supports overlapping cues)
  const matchingCues = useMemo(() => {
    if (activeCues.length === 0) return [];
    const hits: typeof activeCues = [];
    for (const cue of activeCues) {
      if (currentTimeMs >= cue.startMs && currentTimeMs <= cue.endMs) {
        hits.push(cue);
      } else if (cue.startMs > currentTimeMs) {
        break;
      }
    }
    return hits;
  }, [activeCues, currentTimeMs]);

  const activeCue = matchingCues[0] ?? null;

  // Scroll only inside the cue list container (never jump the whole page viewport)
  useEffect(() => {
    const container = cueListContainerRef.current;
    const row = activeCueRowRef.current;
    if (!activeCue || !isPlaying || !container || !row) return;

    const rowTop = row.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;

    if (rowTop < viewTop) {
      container.scrollTop = rowTop;
    } else if (rowBottom > viewBottom) {
      container.scrollTop = rowBottom - container.clientHeight;
    }
  }, [activeCue?.id, isPlaying]);

  const updateStep = (
    id: ProcessStep['id'],
    status: StepStatus,
    detail?: string
  ) => {
    setSteps((prev) =>
      prev.map((step) =>
        step.id === id
          ? {
              ...step,
              status,
              detail: detail ?? step.detail,
            }
          : step
      )
    );
  };

  const resetProgressState = () => {
    setSteps(INITIAL_STEPS);
    setChunkProgress([]);
    setProgressPercent(0);
    setElapsedSec(0);
    setHasCompletedRun(false);
    setLocalError(null);
    setResumeInfo(null);
  };

  const handleSelectFile = (file: File) => {
    setLocalError(null);
    const validationError = validateMediaFile(file, hasServerFfmpeg);
    if (validationError) {
      setLocalError(validationError);
      onError('File media tidak valid', validationError);
      return;
    }
    disposeActiveSession(true);
    setMediaFile(file);
    resetProgressState();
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
    disposeActiveSession(true);
    setMediaFile(null);
    resetProgressState();
  };

  const handleStopGeneration = () => {
    abortControllerRef.current?.abort();
  };

  const handleSeekToCue = (startMs: number) => {
    const el = mediaRef.current;
    if (!el) return;
    const targetSec = Math.max(0, startMs / 1000);
    setCurrentTimeMs(Math.max(0, startMs));

    const performSeekAndPlay = () => {
      try {
        el.currentTime = targetSec;
      } catch {
        // Ignore seek errors on unready media elements
      }
      el.play().catch(() => {});
    };

    if (el.readyState >= 1) {
      performSeekAndPlay();
    } else {
      const onReady = () => {
        el.removeEventListener('loadedmetadata', onReady);
        performSeekAndPlay();
      };
      el.addEventListener('loadedmetadata', onReady);
      try {
        el.load();
      } catch {
        el.removeEventListener('loadedmetadata', onReady);
      }
    }
  };

  const handleUsePartialResults = () => {
    const session = sessionRef.current;
    if (!session) return;
    const partial = collectSessionSegments(session);
    if (partial.length === 0) return;
    const cleaned = mergeAndCleanSegments(partial);
    const baseName = session.sourceFileName.replace(/\.[^.]+$/, '');
    onSubtitlesGenerated(cleaned, `${baseName}.srt`);
    updateStep(
      'finalize',
      'done',
      `${cleaned.length} blok sementara dimuat ke preview video`
    );
    setHasCompletedRun(true);
    setProgressPercent(100);
  };

  const runTranscriptionLoop = async (
    session: ResumableSession,
    controller: AbortController
  ) => {
    const totalChunks = session.chunks.length;
    const effectiveTranslateToId =
      session.language === 'id' ? false : session.translateToId;

    for (let i = session.nextChunkIndex; i < totalChunks; i++) {
      const chunk = session.chunks[i];
      const rangeLabel =
        chunk.durationMs > 0
          ? `${formatShortClock(chunk.offsetMs)} – ${formatShortClock(
              chunk.offsetMs + chunk.durationMs
            )}`
          : `Potongan ${i + 1}`;

      setChunkProgress((prev) =>
        prev.map((row) =>
          row.index === i
            ? { ...row, status: 'active', note: undefined }
            : row
        )
      );
      updateStep(
        'transcribe',
        'active',
        `Memproses potongan ${i + 1} dari ${totalChunks} (${rangeLabel})...`
      );
      setProgressPercent(Math.min(90, Math.round(28 + (i / totalChunks) * 60)));

      // Encode lazily for local extraction so only one base64 chunk exists in memory at a time
      let localBase64: string | null = null;
      if (session.mode === 'local' && session.localExtractor) {
        localBase64 = await session.localExtractor.encodeChunk(i);
      }

      let chunkSegments: GeneratedSegment[] | null = null;
      let lastChunkError: Error | null = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (controller.signal.aborted) {
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }

        if (attempt > 0) {
          const waitMs = 2000 * attempt;
          setChunkProgress((prev) =>
            prev.map((row) =>
              row.index === i
                ? {
                    ...row,
                    status: 'retrying',
                    note: `Coba ulang ${attempt + 1}/3`,
                  }
                : row
            )
          );
          updateStep(
            'transcribe',
            'active',
            `Koneksi padat di potongan ${i + 1}/${totalChunks}, mencoba ulang (${attempt + 1}/3)...`
          );
          await waitWithAbort(waitMs, controller.signal);
        }

        try {
          const response =
            session.mode === 'server' && session.serverJobId
              ? await fetch('/api/media/transcribe-chunk', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    jobId: session.serverJobId,
                    chunkIndex: chunk.index,
                    language: session.language,
                    translateToId: effectiveTranslateToId,
                  }),
                  signal: controller.signal,
                })
              : await fetch('/api/transcribe', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    data: localBase64 ?? '',
                    mimeType: chunk.mimeType,
                    language: session.language,
                    translateToId: effectiveTranslateToId,
                    chunkOffsetMs: chunk.offsetMs,
                    chunkDurationMs: chunk.durationMs,
                    fastMode: totalChunks > 1,
                  }),
                  signal: controller.signal,
                });

          const payload = (await response.json().catch(() => ({}))) as {
            segments?: GeneratedSegment[];
            error?: string;
            retryable?: boolean;
            code?: string;
          };

          if (!response.ok) {
            const errMsg =
              payload.error || 'Terjadi kesalahan saat membuat subtitle otomatis.';
            const statusRetryable =
              response.status === 429 ||
              response.status === 500 ||
              response.status === 502 ||
              response.status === 503 ||
              response.status === 504;
            const shouldRetry =
              payload.retryable === false ? false : statusRetryable;

            const nonRetryableErr = Object.assign(new Error(errMsg), {
              nonRetryable: !shouldRetry,
              sessionExpired: response.status === 404,
            });
            lastChunkError = nonRetryableErr;
            if (!shouldRetry || attempt === 2) {
              throw nonRetryableErr;
            }
            continue;
          }

          chunkSegments = Array.isArray(payload.segments) ? payload.segments : [];
          break;
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err instanceof Error && err.name === 'AbortError') ||
            (err &&
              typeof err === 'object' &&
              (err as { nonRetryable?: boolean }).nonRetryable === true)
          ) {
            throw err;
          }

          const isNetworkError =
            err instanceof TypeError &&
            err.message.toLowerCase().includes('fetch');
          lastChunkError = isNetworkError
            ? new Error(
                'Koneksi ke server terputus saat memproses potongan audio.'
              )
            : err instanceof Error
              ? err
              : new Error('Gagal memproses potongan audio.');

          if (attempt === 2) {
            throw lastChunkError;
          }
        }
      }

      // Release base64 chunk reference promptly
      localBase64 = null;

      if (chunkSegments === null) {
        throw lastChunkError || new Error('Gagal memproses potongan audio.');
      }

      session.completedSegments.set(i, chunkSegments);
      session.nextChunkIndex = i + 1;

      setChunkProgress((prev) =>
        prev.map((row) =>
          row.index === i
            ? {
                ...row,
                status: 'done',
                cueCount: chunkSegments.length,
                note: undefined,
              }
            : row
        )
      );
      setProgressPercent(
        Math.min(92, Math.round(28 + ((i + 1) / totalChunks) * 62))
      );

      // Gentle pacing between chunks on long multi-chunk jobs to avoid RPM spikes
      if (i < totalChunks - 1 && totalChunks > 2) {
        await waitWithAbort(600, controller.signal);
      }
    }

    const allSegments = collectSessionSegments(session);
    if (allSegments.length === 0) {
      updateStep(
        'transcribe',
        'error',
        'Tidak ada percakapan yang terdeteksi pada audio.'
      );
      const emptyMsg =
        'Tidak ditemukan percakapan yang jelas pada media ini untuk dijadikan subtitle.';
      setLocalError(emptyMsg);
      onError('Subtitle kosong', emptyMsg);
      disposeActiveSession(true);
      return;
    }

    updateStep(
      'transcribe',
      'done',
      `${totalChunks} potongan selesai · ${allSegments.length} segmen terdeteksi`
    );

    // Step 4: Sort, de-overlap, and mount to video preview
    setProgressPercent(96);
    updateStep(
      'finalize',
      'active',
      'Mengurutkan kronologis & merapikan tumpang tindih timestamp...'
    );

    const sorted = mergeAndCleanSegments(allSegments);
    if (!mountedRef.current) return;

    const baseName = session.sourceFileName.replace(/\.[^.]+$/, '');
    onSubtitlesGenerated(sorted, `${baseName}.srt`);
    disposeActiveSession(true);

    updateStep(
      'finalize',
      'done',
      `${sorted.length} blok subtitle siap diputar di preview video`
    );
    setProgressPercent(100);
    setHasCompletedRun(true);
  };

  const handleGenerate = async (resume = false) => {
    if (!mediaFile || isGenerating) return;

    const existingSession = resume ? sessionRef.current : null;
    if (!resume) {
      disposeActiveSession(true);
      resetProgressState();
    } else {
      setLocalError(null);
      setResumeInfo(null);
    }

    setIsGenerating(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    let activeStepId: ProcessStep['id'] = existingSession
      ? 'transcribe'
      : 'validate';

    try {
      let activeSession = existingSession;

      if (!activeSession) {
        // Step 1: Validate & inspect media
        setProgressPercent(4);
        updateStep(
          'validate',
          'active',
          `Memeriksa ${mediaFile.name} (${formatBytes(mediaFile.size)})...`
        );

        const durMs = mediaDurationMs || (await readMediaDurationMs(mediaFile));
        if (mountedRef.current && durMs > 0) {
          setMediaDurationMs(durMs);
        }

        const preferServerStreaming = shouldUseServerStreamingExtraction(
          mediaFile,
          durMs,
          hasServerFfmpeg
        );

        updateStep(
          'validate',
          'done',
          `${formatBytes(mediaFile.size)}${
            durMs > 0 ? ` · durasi ${formatShortClock(durMs)}` : ''
          } · mode ${preferServerStreaming ? 'streaming server' : 'lokal browser'}`
        );

        // Step 2: Audio extraction (either streaming server ffmpeg or lightweight local browser)
        activeStepId = 'extract';
        setProgressPercent(10);

        const runServerExtraction = async (): Promise<ResumableSession> => {
          updateStep(
            'extract',
            'active',
            `Mengirim potongan video ke server (0 / ${formatBytes(mediaFile.size)})...`
          );

          const prepared = await uploadAndPrepareMediaOnServer(
            mediaFile,
            controller.signal,
            (uploadedBytes, totalBytes) => {
              if (!mountedRef.current) return;
              const ratio = totalBytes > 0 ? uploadedBytes / totalBytes : 0;
              setProgressPercent(Math.min(24, Math.round(10 + ratio * 14)));
              updateStep(
                'extract',
                'active',
                `Mengirim video per bagian (${formatBytes(uploadedBytes)} / ${formatBytes(totalBytes)})...`
              );
            },
            () => {
              if (!mountedRef.current) return;
              setProgressPercent(25);
              updateStep(
                'extract',
                'active',
                `Mengekstrak audio ringan 16 kHz mono MP3 per ${CHUNK_DURATION_SECONDS / 60} menit di server...`
              );
            }
          );

          if (mountedRef.current && prepared.totalDurationMs > 0) {
            setMediaDurationMs(prepared.totalDurationMs);
          }

          return {
            mode: 'server',
            serverJobId: prepared.jobId,
            localExtractor: null,
            chunks: prepared.chunks,
            completedSegments: new Map(),
            nextChunkIndex: 0,
            language,
            translateToId,
            sourceFileName: mediaFile.name,
          };
        };

        if (preferServerStreaming) {
          activeSession = await runServerExtraction();
        } else {
          updateStep(
            'extract',
            'active',
            `Mendekode & memotong trek audio lokal per ${CHUNK_DURATION_SECONDS / 60} menit...`
          );
          try {
            const extracted = await extractAudioChunksLocally(mediaFile);
            if (controller.signal.aborted) {
              extracted.dispose();
              throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
            if (mountedRef.current && extracted.totalDurationMs > 0) {
              setMediaDurationMs(extracted.totalDurationMs);
            }
            activeSession = {
              mode: 'local',
              serverJobId: null,
              localExtractor: extracted,
              chunks: extracted.chunks,
              completedSegments: new Map(),
              nextChunkIndex: 0,
              language,
              translateToId,
              sourceFileName: mediaFile.name,
            };
          } catch (localExtractErr) {
            if (
              controller.signal.aborted ||
              (localExtractErr instanceof Error &&
                localExtractErr.name === 'AbortError')
            ) {
              throw localExtractErr;
            }
            // Fallback seamlessly to server streaming ffmpeg when browser decode fails/OOMs
            if (hasServerFfmpeg) {
              activeSession = await runServerExtraction();
            } else {
              throw localExtractErr;
            }
          }
        }

        if (controller.signal.aborted) {
          activeSession.localExtractor?.dispose();
          if (activeSession.serverJobId) {
            deleteServerMediaJob(activeSession.serverJobId);
          }
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }

        sessionRef.current = activeSession;

        const initialChunkRows: ChunkProgress[] = activeSession.chunks.map(
          (c, idx) => ({
            index: idx,
            label:
              c.durationMs > 0
                ? `${formatShortClock(c.offsetMs)} – ${formatShortClock(
                    c.offsetMs + c.durationMs
                  )}`
                : `Potongan ${idx + 1}`,
            status: 'pending',
            cueCount: 0,
          })
        );
        setChunkProgress(initialChunkRows);

        updateStep(
          'extract',
          'done',
          activeSession.mode === 'server'
            ? `Audio siap · ${activeSession.chunks.length} potongan (16 kHz mono MP3 · video sementara sudah dihapus)`
            : activeSession.localExtractor?.method === 'wav_chunked_lazy'
              ? `Audio siap · ${activeSession.chunks.length} potongan (16 kHz mono WAV lokal)`
              : 'Menggunakan file media langsung (format tidak dapat didekode browser)'
        );
      }

      // Step 3 & 4: Transcribe chunks (resumable) and finalize
      activeStepId = 'transcribe';
      await runTranscriptionLoop(activeSession, controller);
    } catch (err) {
      const errObj =
        err && typeof err === 'object'
          ? (err as { name?: string; message?: string })
          : null;

      const activeSession = sessionRef.current;
      const savedCueCount = activeSession
        ? collectSessionSegments(activeSession).length
        : 0;
      const canResume =
        Boolean(activeSession) &&
        activeStepId === 'transcribe' &&
        activeSession!.nextChunkIndex < activeSession!.chunks.length;

      if (errObj?.name === 'AbortError' || controller.signal.aborted) {
        if (mountedRef.current) {
          updateStep(
            activeStepId,
            'aborted',
            canResume
              ? `Dihentikan sementara pada potongan ${activeSession!.nextChunkIndex + 1} dari ${activeSession!.chunks.length}.`
              : 'Dihentikan oleh pengguna'
          );
          setChunkProgress((prev) =>
            prev.map((row) =>
              row.status === 'active' || row.status === 'retrying'
                ? { ...row, status: 'pending', note: undefined }
                : row
            )
          );
          if (canResume && activeSession) {
            setResumeInfo({
              nextChunkNumber: activeSession.nextChunkIndex + 1,
              totalChunks: activeSession.chunks.length,
              completedCueCount: savedCueCount,
            });
          } else {
            disposeActiveSession(true);
          }
        }
        return;
      }

      if (!mountedRef.current) return;
      const isNetworkError =
        err instanceof TypeError && err.message.toLowerCase().includes('fetch');
      const message = isNetworkError
        ? 'Koneksi ke server terputus saat membuat subtitle. Pastikan koneksi stabil lalu lanjutkan proses.'
        : err instanceof Error
          ? err.message
          : 'Gagal membuat subtitle dari video.';

      setChunkProgress((prev) =>
        prev.map((row) =>
          row.status === 'active' || row.status === 'retrying'
            ? { ...row, status: 'error', note: 'Gagal' }
            : row
        )
      );
      updateStep(activeStepId, 'error', message);
      setLocalError(message);

      const isSessionExpired =
        Boolean(err) &&
        typeof err === 'object' &&
        (err as { sessionExpired?: boolean }).sessionExpired === true;

      if (isSessionExpired) {
        if (savedCueCount > 0 && activeSession) {
          const partial = mergeAndCleanSegments(
            collectSessionSegments(activeSession)
          );
          const baseName = activeSession.sourceFileName.replace(/\.[^.]+$/, '');
          onSubtitlesGenerated(partial, `${baseName}.srt`);
        }
        disposeActiveSession(false);
        onError(
          'Sesi server berakhir',
          savedCueCount > 0
            ? `${savedCueCount} blok yang sudah selesai tetap dimuat ke preview video. Silakan mulai ulang untuk melengkapi sisanya.`
            : message
        );
        return;
      }

      if (canResume && activeSession) {
        setResumeInfo({
          nextChunkNumber: activeSession.nextChunkIndex + 1,
          totalChunks: activeSession.chunks.length,
          completedCueCount: savedCueCount,
        });
      } else {
        disposeActiveSession(true);
      }

      onError('Pembuatan subtitle gagal', message);
    } finally {
      if (mountedRef.current) {
        setIsGenerating(false);
      }
      abortControllerRef.current = null;
    }
  };

  const showProcessTracker =
    isGenerating ||
    hasCompletedRun ||
    Boolean(localError) ||
    Boolean(resumeInfo) ||
    steps.some((s) => s.status !== 'pending');

  const overlaySizeClass =
    subtitleSize === 'sm'
      ? 'text-xs sm:text-sm'
      : subtitleSize === 'lg'
        ? 'text-base sm:text-xl'
        : 'text-sm sm:text-base';

  const overlayPositionClass =
    subtitlePosition === 'raised'
      ? 'bottom-20 sm:bottom-24'
      : 'bottom-14 sm:bottom-16';

  const overlayBackdropClass =
    subtitleBackdrop === 'box'
      ? 'rounded bg-black/80 px-3 py-1.5 shadow-lg'
      : 'px-2 py-1 [text-shadow:0_1px_4px_rgba(0,0,0,0.95),0_0_2px_rgba(0,0,0,0.95)]';

  const renderStepIcon = (status: StepStatus) => {
    switch (status) {
      case 'done':
        return (
          <CheckCircle2
            className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400"
            aria-hidden="true"
          />
        );
      case 'active':
        return (
          <Loader2
            className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-blue-400"
            aria-hidden="true"
          />
        );
      case 'error':
        return (
          <XCircle
            className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
            aria-hidden="true"
          />
        );
      case 'aborted':
        return (
          <Square
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400"
            aria-hidden="true"
          />
        );
      default:
        return (
          <Circle
            className="mt-0.5 h-4 w-4 shrink-0 text-slate-600"
            aria-hidden="true"
          />
        );
    }
  };

  return (
    <section
      id="generate"
      aria-label="Buat subtitle otomatis dari video"
      className="rounded-xl border border-slate-800 bg-[#111827] p-5 sm:p-6"
    >
      <input
        ref={inputRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,video/ogg,video/x-matroska,video/x-msvideo,audio/*,.mp4,.webm,.mov,.m4v,.mkv,.avi,.mp3,.wav,.m4a,.aac,.ogg,.flac"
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
            Unggah video pendek maupun berdurasi panjang (±40+ menit) untuk
            membuat subtitle ber-timestamp dan preview langsung di atas video.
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
            {isDragging
              ? 'Lepaskan file video atau audio di sini'
              : 'Unggah video atau audio'}
          </h3>
          <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-400">
            Mendukung <span className="font-mono text-slate-300">.mp4</span>,{' '}
            <span className="font-mono text-slate-300">.webm</span>,{' '}
            <span className="font-mono text-slate-300">.mov</span>,{' '}
            <span className="font-mono text-slate-300">.mkv</span>,{' '}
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
            {hasActiveSubtitles
              ? 'Video yang diunggah juga langsung bisa memutar preview subtitle yang sedang aktif di editor.'
              : hasServerFfmpeg
                ? 'Video pendek diekstrak lokal di browser. Video besar/panjang (>15 menit atau >120 MB) otomatis dikirim per bagian ke server untuk ekstraksi audio ringan lalu file sementara langsung dihapus.'
                : 'Audio diekstrak langsung di browser untuk ukuran lebih ringan sebelum ditranskripsi menjadi subtitle.'}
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
          {/* Left column: Video / Audio player + Subtitle Preview Controls + Clickable Timeline */}
          <div className="space-y-3 lg:col-span-7">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-slate-300">
                {isVideoFile ? (
                  <Film
                    className="h-4 w-4 shrink-0 text-blue-400"
                    aria-hidden="true"
                  />
                ) : (
                  <Music
                    className="h-4 w-4 shrink-0 text-blue-400"
                    aria-hidden="true"
                  />
                )}
                <span className="truncate font-medium">{mediaFile.name}</span>
                <span className="shrink-0 text-slate-600" aria-hidden="true">
                  ·
                </span>
                <span className="shrink-0 font-mono tabular-nums text-slate-400">
                  {formatBytes(mediaFile.size)}
                </span>
                {mediaDurationMs > 0 && (
                  <>
                    <span className="shrink-0 text-slate-600" aria-hidden="true">
                      ·
                    </span>
                    <span className="shrink-0 font-mono tabular-nums text-slate-400">
                      {formatShortClock(mediaDurationMs)}
                    </span>
                  </>
                )}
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
                  ref={(el) => {
                    mediaRef.current = el;
                  }}
                  src={mediaUrl}
                  controls
                  playsInline
                  onError={() => setPreviewError(true)}
                  onPlay={() => setIsPlaying(true)}
                  onPlaying={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onEnded={() => setIsPlaying(false)}
                  onLoadedMetadata={(e) => {
                    if (
                      Number.isFinite(e.currentTarget.duration) &&
                      e.currentTarget.duration > 0
                    ) {
                      setMediaDurationMs(Math.round(e.currentTarget.duration * 1000));
                    }
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000));
                  }}
                  onLoadedData={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onTimeUpdate={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onSeeking={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onSeeked={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onRateChange={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  className="aspect-video w-full object-contain"
                >
                  {vttUrl && (
                    <track
                      key={vttUrl}
                      kind="subtitles"
                      src={vttUrl}
                      srcLang={language === 'auto' ? 'id' : language}
                      label="Preview SUBSYNC"
                    />
                  )}
                </video>

                {showLiveOverlay && matchingCues.length > 0 && (
                  <div
                    aria-live="off"
                    className={`pointer-events-none absolute inset-x-4 z-20 flex flex-col items-center gap-1 text-center ${overlayPositionClass}`}
                  >
                    {matchingCues.map((cue) => (
                      <p
                        key={cue.id}
                        className={`max-w-[92%] break-words whitespace-pre-wrap font-medium leading-snug text-white ${overlaySizeClass} ${overlayBackdropClass}`}
                      >
                        {cue.text}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            ) : mediaUrl ? (
              <div className="rounded-lg border border-slate-800 bg-[#0B1120] p-5">
                <audio
                  ref={(el) => {
                    mediaRef.current = el;
                  }}
                  src={mediaUrl}
                  controls
                  onError={() => setPreviewError(true)}
                  onPlay={() => setIsPlaying(true)}
                  onPlaying={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onEnded={() => setIsPlaying(false)}
                  onLoadedMetadata={(e) => {
                    if (
                      Number.isFinite(e.currentTarget.duration) &&
                      e.currentTarget.duration > 0
                    ) {
                      setMediaDurationMs(Math.round(e.currentTarget.duration * 1000));
                    }
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000));
                  }}
                  onTimeUpdate={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onSeeking={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  onSeeked={(e) =>
                    setCurrentTimeMs(Math.round(e.currentTarget.currentTime * 1000))
                  }
                  className="w-full"
                />
                {showLiveOverlay && matchingCues.length > 0 && (
                  <div className="mt-4 space-y-1.5">
                    {matchingCues.map((cue) => (
                      <p
                        key={cue.id}
                        className={`whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-900/80 px-4 py-3 text-center text-slate-100 ${overlaySizeClass}`}
                      >
                        {cue.text}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {previewError && (
              <p className="text-xs text-amber-300">
                Preview media tidak dapat diputar oleh codec browser ini, namun Anda tetap
                dapat langsung menekan &ldquo;Buat Subtitle Otomatis&rdquo;.
              </p>
            )}

            {activeCues.length > 0 && (
              <div className="space-y-3 rounded-lg border border-slate-800 bg-[#0B1120]/70 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-slate-200">
                    <input
                      type="checkbox"
                      checked={showLiveOverlay}
                      onChange={(e) => setShowLiveOverlay(e.target.checked)}
                      className="h-3.5 w-3.5 accent-blue-500"
                    />
                    <span>Preview subtitle di video</span>
                  </label>

                  <div className="flex items-center gap-2 font-mono tabular-nums text-slate-400">
                    <span>
                      {formatShortClock(currentTimeMs)} /{' '}
                      {formatShortClock(mediaDurationMs)}
                    </span>
                    {appliedShiftMs !== 0 && (
                      <>
                        <span className="text-slate-600" aria-hidden="true">
                          ·
                        </span>
                        <span className="text-blue-400">
                          Geser {formatSignedOffset(appliedShiftMs)}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {showLiveOverlay && isVideoFile && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-800/80 pt-2.5 text-xs">
                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-500">Ukuran:</span>
                      {(
                        [
                          { id: 'sm', label: 'Kecil' },
                          { id: 'md', label: 'Sedang' },
                          { id: 'lg', label: 'Besar' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setSubtitleSize(opt.id)}
                          className={`cursor-pointer rounded px-2 py-1 transition-colors ${
                            subtitleSize === opt.id
                              ? 'bg-blue-600/25 font-medium text-blue-300'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-500">Posisi:</span>
                      {(
                        [
                          { id: 'bottom', label: 'Bawah' },
                          { id: 'raised', label: 'Naik' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setSubtitlePosition(opt.id)}
                          className={`cursor-pointer rounded px-2 py-1 transition-colors ${
                            subtitlePosition === opt.id
                              ? 'bg-blue-600/25 font-medium text-blue-300'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-slate-500">Latar:</span>
                      {(
                        [
                          { id: 'box', label: 'Kotak' },
                          { id: 'outline', label: 'Bayangan' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setSubtitleBackdrop(opt.id)}
                          className={`cursor-pointer rounded px-2 py-1 transition-colors ${
                            subtitleBackdrop === opt.id
                              ? 'bg-blue-600/25 font-medium text-blue-300'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="border-t border-slate-800/80 pt-2.5">
                  <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-slate-300">
                      Daftar preview subtitle ({activeCues.length} blok)
                    </span>
                    <span className="text-[11px] text-slate-500">
                      Klik baris untuk melompat ke waktu tersebut
                    </span>
                  </div>

                  <div
                    ref={cueListContainerRef}
                    className="relative max-h-52 divide-y divide-slate-800/70 overflow-y-auto rounded-md border border-slate-800 bg-[#111827]/70"
                  >
                    {activeCues.map((cue) => {
                      const isCurrent = matchingCues.some((m) => m.id === cue.id);
                      return (
                        <button
                          key={cue.id}
                          ref={isCurrent ? activeCueRowRef : null}
                          type="button"
                          onClick={() => handleSeekToCue(cue.startMs)}
                          className={`flex w-full cursor-pointer items-start gap-2.5 px-3 py-2 text-left transition-colors ${
                            isCurrent
                              ? 'bg-blue-600/20 text-slate-50'
                              : 'text-slate-300 hover:bg-slate-800/50'
                          }`}
                        >
                          <Play
                            className={`mt-1 h-3 w-3 shrink-0 ${
                              isCurrent ? 'text-blue-400' : 'text-slate-600'
                            }`}
                            aria-hidden="true"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="font-mono text-[11px] tabular-nums text-slate-400">
                              #{cue.index} · {cue.startTime} --&gt; {cue.endTime}
                            </p>
                            <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-xs leading-relaxed">
                              {cue.text}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Right column: Settings + Actions + Live Step-by-Step Process Tracker */}
          <div className="flex flex-col gap-4 lg:col-span-5">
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
            </div>

            {/* Action buttons */}
            <div className="flex flex-col gap-2">
              {isGenerating ? (
                <button
                  type="button"
                  onClick={handleStopGeneration}
                  className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-rose-500/40 bg-rose-950/40 px-5 py-2.5 text-sm font-semibold text-rose-200 transition-colors hover:bg-rose-900/50"
                >
                  <Square
                    className="h-3.5 w-3.5 fill-current"
                    aria-hidden="true"
                  />
                  <span>Hentikan Proses</span>
                </button>
              ) : resumeInfo ? (
                <>
                  <button
                    type="button"
                    onClick={() => handleGenerate(true)}
                    className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    <span>
                      Lanjutkan dari Potongan {resumeInfo.nextChunkNumber} /{' '}
                      {resumeInfo.totalChunks}
                    </span>
                  </button>
                  {resumeInfo.completedCueCount > 0 && (
                    <button
                      type="button"
                      onClick={handleUsePartialResults}
                      className="inline-flex min-h-[38px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800"
                    >
                      <span>
                        Gunakan Hasil Sementara ({resumeInfo.completedCueCount} blok)
                      </span>
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => handleGenerate(false)}
                  className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
                >
                  <Subtitles className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {hasCompletedRun
                      ? 'Buat Ulang Subtitle'
                      : 'Buat Subtitle Otomatis'}
                  </span>
                </button>
              )}
            </div>

            {/* Live Process Tracker */}
            {showProcessTracker && (
              <div className="rounded-lg border border-slate-800 bg-[#0B1120]/80 p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-100">
                    Proses Pengerjaan
                  </h3>
                  <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      {formatShortClock(elapsedSec * 1000)}
                    </span>
                    <span className="text-slate-600" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className={
                        hasCompletedRun
                          ? 'font-semibold text-emerald-400'
                          : isGenerating
                            ? 'font-semibold text-blue-400'
                            : 'text-slate-400'
                      }
                    >
                      {progressPercent}%
                    </span>
                  </div>
                </div>

                <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full transition-all duration-300 ${
                      localError
                        ? 'bg-rose-500'
                        : hasCompletedRun
                          ? 'bg-emerald-500'
                          : 'bg-blue-500'
                    }`}
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>

                <ol className="mt-4 space-y-3">
                  {steps.map((step, idx) => (
                    <li key={step.id} className="flex items-start gap-2.5">
                      {renderStepIcon(step.status)}
                      <div className="min-w-0 flex-1">
                        <p
                          className={`text-xs font-medium ${
                            step.status === 'active'
                              ? 'text-blue-300'
                              : step.status === 'done'
                                ? 'text-slate-100'
                                : step.status === 'error'
                                  ? 'text-rose-300'
                                  : step.status === 'aborted'
                                    ? 'text-amber-300'
                                    : 'text-slate-500'
                          }`}
                        >
                          {idx + 1}. {step.title}
                        </p>
                        <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">
                          {step.detail}
                        </p>

                        {step.id === 'transcribe' && chunkProgress.length > 0 && (
                          <div className="mt-2 max-h-56 space-y-1.5 overflow-y-auto rounded-md border border-slate-800/80 bg-[#111827]/70 p-2">
                            {chunkProgress.map((row) => (
                              <div
                                key={row.index}
                                className="flex items-center justify-between gap-2 text-[11px]"
                              >
                                <span className="truncate font-mono tabular-nums text-slate-300">
                                  Potongan {row.index + 1} · {row.label}
                                </span>
                                <span
                                  className={`shrink-0 font-mono tabular-nums ${
                                    row.status === 'done'
                                      ? 'text-emerald-400'
                                      : row.status === 'active' ||
                                          row.status === 'retrying'
                                        ? 'text-blue-400'
                                        : row.status === 'error'
                                          ? 'text-rose-400'
                                          : 'text-slate-500'
                                  }`}
                                >
                                  {row.status === 'done'
                                    ? `Selesai (${row.cueCount} blok)`
                                    : row.status === 'retrying'
                                      ? row.note || 'Coba ulang...'
                                      : row.status === 'active'
                                        ? 'Memproses...'
                                        : row.status === 'error'
                                          ? row.note || 'Gagal'
                                          : 'Menunggu'}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>

                {hasCompletedRun && activeCues.length > 0 && (
                  <button
                    type="button"
                    onClick={onJumpToEditor}
                    className="mt-4 inline-flex min-h-[38px] w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 hover:text-white"
                  >
                    <span>Lanjut ke Pembersih &amp; Editor</span>
                    <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            {localError && !showProcessTracker && (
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

            {!showProcessTracker && (
              <p className="text-xs leading-relaxed text-slate-500">
                {shouldUseServerStreamingExtraction(
                  mediaFile,
                  mediaDurationMs,
                  hasServerFfmpeg
                )
                  ? `Mode streaming aktif untuk video panjang/besar: dikirim bertahap ke server untuk ekstraksi audio MP3 ringan (per ${CHUNK_DURATION_SECONDS / 60} menit), file video sementara otomatis dihapus segera setelah dipotong.`
                  : `Audio dibagi per potongan ${CHUNK_DURATION_SECONDS / 60} menit agar hemat memori, tahan koneksi lambat, dan bisa dilanjutkan jika terhenti.`}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
