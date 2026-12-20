export interface AudioChunkDescriptor {
  index: number;
  totalChunks: number;
  offsetMs: number;
  durationMs: number;
  mimeType: string;
}

export interface LazyExtractedAudioResult {
  totalDurationMs: number;
  chunks: AudioChunkDescriptor[];
  method: 'wav_chunked_lazy' | 'direct_fallback';
  /** Encodes only the requested chunk into base64 on demand to avoid keeping all chunks in RAM. */
  encodeChunk: (index: number) => Promise<string>;
  /** Releases retained PCM samples so GC can reclaim memory immediately. */
  dispose: () => void;
}

export interface ServerPreparedMediaResult {
  jobId: string;
  totalDurationMs: number;
  chunks: AudioChunkDescriptor[];
}

export const SUPPORTED_MEDIA_EXTENSIONS = [
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.mkv',
  '.avi',
  '.ogg',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
];

const TARGET_SAMPLE_RATE = 16_000;
export const CHUNK_DURATION_SECONDS = 240; // 4 minutes per chunk (10 chunks for 40 min)
export const MAX_LOCAL_EXTRACT_BYTES = 120 * 1024 * 1024; // 120 MB safe browser decode ceiling
export const LONG_MEDIA_DURATION_MS = 15 * 60 * 1000; // 15 minutes → prefer streaming server extraction
export const MAX_SERVER_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB max streaming upload
const MAX_DIRECT_FALLBACK_BYTES = 14 * 1024 * 1024; // 14 MB
const DEFAULT_UPLOAD_SLICE_BYTES = 8 * 1024 * 1024; // 8 MB per HTTP slice

/**
 * Checks whether a file needs server-side streaming extraction to prevent browser OOM or codec failure.
 */
export function shouldUseServerStreamingExtraction(
  file: File,
  durationMs: number,
  hasFfmpeg: boolean
): boolean {
  if (!hasFfmpeg) return false;
  const lowerName = file.name.toLowerCase();
  const isUnsupportedBrowserContainer =
    lowerName.endsWith('.mkv') || lowerName.endsWith('.avi');

  return (
    isUnsupportedBrowserContainer ||
    file.size > MAX_LOCAL_EXTRACT_BYTES ||
    durationMs > LONG_MEDIA_DURATION_MS
  );
}

/**
 * Validates an uploaded video or audio file before extraction.
 */
export function validateMediaFile(
  file: File,
  supportsServerExtract = false
): string | null {
  if (!file) return 'Tidak ada file media yang dipilih.';

  const lowerName = file.name.toLowerCase();
  const hasAllowedExt = SUPPORTED_MEDIA_EXTENSIONS.some((ext) =>
    lowerName.endsWith(ext)
  );
  const hasAllowedMime =
    file.type.startsWith('video/') || file.type.startsWith('audio/');

  if (!hasAllowedExt && !hasAllowedMime) {
    return 'Format file tidak didukung. Gunakan video (.mp4, .webm, .mov, .mkv, .avi, .m4v) atau audio (.mp3, .wav, .m4a, .ogg, .flac).';
  }

  if (file.size === 0) {
    return 'File media kosong (0 byte).';
  }

  const maxBytes = supportsServerExtract
    ? MAX_SERVER_UPLOAD_BYTES
    : MAX_LOCAL_EXTRACT_BYTES;

  if (file.size > maxBytes) {
    return supportsServerExtract
      ? 'Ukuran file terlalu besar (maksimal 2 GB).'
      : 'Ukuran file terlalu besar untuk diproses lokal di browser (maksimal 120 MB).';
  }

  return null;
}

/**
 * Guesses a standard allowed MIME type for a media file.
 */
export function resolveMediaMimeType(file: File): string {
  const lowerType = (file.type || '').toLowerCase();
  const lowerName = file.name.toLowerCase();

  if (
    lowerType === 'video/mp4' ||
    lowerName.endsWith('.mp4') ||
    lowerName.endsWith('.m4v')
  ) {
    return 'video/mp4';
  }
  if (lowerType === 'video/webm' || lowerName.endsWith('.webm')) {
    return 'video/webm';
  }
  if (lowerType === 'video/quicktime' || lowerName.endsWith('.mov')) {
    return 'video/quicktime';
  }
  if (lowerType === 'video/ogg') {
    return 'video/ogg';
  }
  if (
    lowerType === 'audio/wav' ||
    lowerType === 'audio/x-wav' ||
    lowerName.endsWith('.wav')
  ) {
    return 'audio/wav';
  }
  if (
    lowerType === 'audio/mpeg' ||
    lowerType === 'audio/mp3' ||
    lowerName.endsWith('.mp3')
  ) {
    return 'audio/mpeg';
  }
  if (
    lowerType === 'audio/mp4' ||
    lowerType === 'audio/x-m4a' ||
    lowerName.endsWith('.m4a')
  ) {
    return 'audio/mp4';
  }
  if (lowerType === 'audio/aac' || lowerName.endsWith('.aac')) {
    return 'audio/aac';
  }
  if (lowerType === 'audio/ogg' || lowerName.endsWith('.ogg')) {
    return 'audio/ogg';
  }
  if (lowerType === 'audio/flac' || lowerName.endsWith('.flac')) {
    return 'audio/flac';
  }
  if (lowerType === 'audio/webm') {
    return 'audio/webm';
  }
  return lowerType || 'video/mp4';
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encodes Float32 mono PCM samples into a complete 16-bit WAV Uint8Array.
 */
function encodeWavMono16Bit(samples: Float32Array, sampleRate: number): Uint8Array {
  const byteLength = 44 + samples.length * 2;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(
      offset,
      clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff),
      true
    );
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/**
 * Converts a Uint8Array into a base64 string without overflowing the call stack.
 */
function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

/**
 * Reads an entire File as base64 string (used only as fallback for small files).
 */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('Gagal mengonversi file media ke base64.'));
        return;
      }
      resolve(result.slice(commaIdx + 1));
    };
    reader.onerror = () => reject(new Error('Gagal membaca file media.'));
    reader.readAsDataURL(file);
  });
}

/**
 * Mixes multi-channel AudioBuffer to mono and resamples down to TARGET_SAMPLE_RATE.
 */
async function resampleToMono16k(decoded: AudioBuffer): Promise<Float32Array> {
  const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));

  if (typeof OfflineAudioContext !== 'undefined') {
    const offline = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    // Copy out the Float32Array so the AudioBuffer wrapper can be released
    return new Float32Array(rendered.getChannelData(0));
  }

  const channels = decoded.numberOfChannels;
  const inputLength = decoded.length;
  const ratio = decoded.sampleRate / TARGET_SAMPLE_RATE;
  const output = new Float32Array(targetLength);

  const channelData: Float32Array[] = [];
  for (let c = 0; c < channels; c++) {
    channelData.push(decoded.getChannelData(c));
  }

  for (let i = 0; i < targetLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const nextIdx = Math.min(inputLength - 1, idx + 1);

    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const data = channelData[c];
      sum += data[idx] * (1 - frac) + data[nextIdx] * frac;
    }
    output[i] = sum / channels;
  }

  return output;
}

/**
 * Reads media duration in milliseconds via HTMLMediaElement metadata.
 */
export function readMediaDurationMs(file: File): Promise<number> {
  return new Promise((resolve) => {
    const isVideo =
      file.type.startsWith('video/') ||
      /\.(mp4|webm|mov|m4v|mkv|avi|ogg)$/i.test(file.name);
    const element = document.createElement(isVideo ? 'video' : 'audio');
    const url = URL.createObjectURL(file);

    let settled = false;
    const finish = (durationMs: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      element.onloadedmetadata = null;
      element.onerror = null;
      element.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(durationMs);
    };

    const timer = setTimeout(() => {
      finish(0);
    }, 5000);

    element.preload = 'metadata';
    element.onloadedmetadata = () => {
      const durationMs =
        Number.isFinite(element.duration) && element.duration > 0
          ? Math.round(element.duration * 1000)
          : 0;
      finish(durationMs);
    };
    element.onerror = () => {
      finish(0);
    };
    element.src = url;
  });
}

/**
 * Extracts audio locally in the browser with minimal memory footprint:
 * - No redundant ArrayBuffer.slice(0) copy
 * - 180s chunks (reduces API calls and RAM churn)
 * - Lazy per-chunk WAV/base64 encoding so only one chunk exists as base64 at a time
 */
export async function extractAudioChunksLocally(
  file: File
): Promise<LazyExtractedAudioResult> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;

  let decodeFailureReason: string | null = null;

  if (AudioCtx) {
    let audioCtx: AudioContext | null = null;
    try {
      const arrayBuffer = await file.arrayBuffer();
      audioCtx = new AudioCtx();
      // Pass buffer directly without doubling RAM via slice(0)
      const decoded = await audioCtx.decodeAudioData(arrayBuffer);

      if (!decoded || decoded.duration <= 0) {
        throw new Error('Track audio kosong atau tidak ditemukan.');
      }

      const totalDurationMs = Math.round(decoded.duration * 1000);
      let monoSamples: Float32Array | null = await resampleToMono16k(decoded);

      const samplesPerChunk = CHUNK_DURATION_SECONDS * TARGET_SAMPLE_RATE;
      const totalChunks = Math.max(
        1,
        Math.ceil(monoSamples.length / samplesPerChunk)
      );

      const chunks: AudioChunkDescriptor[] = [];
      for (let i = 0; i < totalChunks; i++) {
        const startSample = i * samplesPerChunk;
        const endSample = Math.min(monoSamples.length, startSample + samplesPerChunk);
        chunks.push({
          index: i,
          totalChunks,
          offsetMs: Math.round((startSample / TARGET_SAMPLE_RATE) * 1000),
          durationMs: Math.round(((endSample - startSample) / TARGET_SAMPLE_RATE) * 1000),
          mimeType: 'audio/wav',
        });
      }

      return {
        totalDurationMs,
        chunks,
        method: 'wav_chunked_lazy',
        encodeChunk: async (index: number) => {
          if (!monoSamples) {
            throw new Error('Buffer audio sudah dilepas dari memori.');
          }
          const startSample = index * samplesPerChunk;
          const endSample = Math.min(
            monoSamples.length,
            startSample + samplesPerChunk
          );
          const slice = monoSamples.subarray(startSample, endSample);
          const wavBytes = encodeWavMono16Bit(slice, TARGET_SAMPLE_RATE);
          return uint8ToBase64(wavBytes);
        },
        dispose: () => {
          monoSamples = null;
        },
      };
    } catch (err) {
      decodeFailureReason =
        err instanceof Error ? err.message : 'Gagal mendekode trek audio.';
      console.warn('[SUBSYNC:audioExtract]', decodeFailureReason);
    } finally {
      if (audioCtx && audioCtx.state !== 'closed') {
        audioCtx.close().catch(() => {});
      }
    }
  }

  if (file.size > MAX_DIRECT_FALLBACK_BYTES) {
    throw new Error(
      `Browser kehabisan memori atau tidak mendukung codec file ini (${
        decodeFailureReason || 'format tidak didukung'
      }).`
    );
  }

  const durationMs = await readMediaDurationMs(file);
  const mimeType = resolveMediaMimeType(file);

  return {
    totalDurationMs: durationMs,
    chunks: [
      {
        index: 0,
        totalChunks: 1,
        offsetMs: 0,
        durationMs,
        mimeType,
      },
    ],
    method: 'direct_fallback',
    encodeChunk: async () => readFileAsBase64(file),
    dispose: () => {},
  };
}

/**
 * Streams a large/long video file in sequential 8 MB binary slices to the server,
 * where ffmpeg extracts lightweight 16 kHz mono 32 kbps MP3 chunks (180s each).
 */
export async function uploadAndPrepareMediaOnServer(
  file: File,
  signal: AbortSignal,
  onUploadProgress: (uploadedBytes: number, totalBytes: number) => void,
  onPreparing: () => void
): Promise<ServerPreparedMediaResult> {
  const initRes = await fetch('/api/media/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      totalSize: file.size,
    }),
    signal,
  });

  const initPayload = (await initRes.json().catch(() => ({}))) as {
    jobId?: string;
    uploadSliceBytes?: number;
    error?: string;
  };

  if (!initRes.ok || !initPayload.jobId) {
    throw new Error(
      initPayload.error || 'Gagal memulai sesi pemrosesan video panjang.'
    );
  }

  const jobId = initPayload.jobId;
  const sliceSize = initPayload.uploadSliceBytes || DEFAULT_UPLOAD_SLICE_BYTES;

  try {
    let offset = 0;
    let sliceIndex = 0;

    while (offset < file.size) {
      if (signal.aborted) {
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }

      const end = Math.min(file.size, offset + sliceSize);
      const sliceBlob = file.slice(offset, end);

      let uploaded = false;
      let lastErr: Error | null = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal.aborted) {
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        }
        try {
          const chunkRes = await fetch('/api/media/chunk', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'x-job-id': jobId,
              'x-chunk-index': String(sliceIndex),
            },
            body: sliceBlob,
            signal,
          });

          if (!chunkRes.ok) {
            const errBody = (await chunkRes.json().catch(() => ({}))) as {
              error?: string;
            };
            const err = new Error(
              errBody.error || 'Gagal mengirim potongan video ke server.'
            );
            if (chunkRes.status >= 400 && chunkRes.status < 500) {
              throw err;
            }
            lastErr = err;
            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
            continue;
          }

          uploaded = true;
          break;
        } catch (err) {
          if (
            signal.aborted ||
            (err instanceof Error && err.name === 'AbortError')
          ) {
            throw err;
          }
          lastErr =
            err instanceof Error
              ? err
              : new Error('Koneksi terputus saat mengunggah potongan video.');
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
          }
        }
      }

      if (!uploaded) {
        throw lastErr || new Error('Gagal mengunggah potongan video ke server.');
      }

      offset = end;
      sliceIndex += 1;
      onUploadProgress(offset, file.size);
    }

    onPreparing();

    const prepareRes = await fetch('/api/media/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId }),
      signal,
    });

    const preparePayload = (await prepareRes.json().catch(() => ({}))) as {
      totalDurationMs?: number;
      chunks?: Array<{ index: number; offsetMs: number; durationMs: number }>;
      error?: string;
    };

    if (!prepareRes.ok || !Array.isArray(preparePayload.chunks)) {
      throw new Error(
        preparePayload.error || 'Gagal mengekstrak trek audio dari video.'
      );
    }

    const totalChunks = preparePayload.chunks.length;
    return {
      jobId,
      totalDurationMs: preparePayload.totalDurationMs ?? 0,
      chunks: preparePayload.chunks.map((c) => ({
        index: c.index,
        totalChunks,
        offsetMs: c.offsetMs,
        durationMs: c.durationMs,
        mimeType: 'audio/mpeg',
      })),
    };
  } catch (err) {
    // Clean up failed/aborted upload session immediately
    fetch(`/api/media/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
    }).catch(() => {});
    throw err;
  }
}

/**
 * Fires a best-effort cleanup request for a finished or canceled server media job.
 */
export function deleteServerMediaJob(jobId: string | null): void {
  if (!jobId) return;
  fetch(`/api/media/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    keepalive: true,
  }).catch(() => {});
}

/**
 * Formats milliseconds into MM:SS or HH:MM:SS for progress labels.
 */
export function formatShortClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(
      2,
      '0'
    )}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}
