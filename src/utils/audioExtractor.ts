export interface AudioChunkPayload {
  index: number;
  totalChunks: number;
  offsetMs: number;
  durationMs: number;
  mimeType: string;
  base64Data: string;
}

export interface ExtractedAudioResult {
  totalDurationMs: number;
  chunks: AudioChunkPayload[];
  method: 'wav_chunked' | 'direct_fallback';
}

export const SUPPORTED_MEDIA_EXTENSIONS = [
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.ogg',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
];

const TARGET_SAMPLE_RATE = 16_000;
const CHUNK_DURATION_SECONDS = 90; // ~2.88 MB WAV (~3.84 MB base64) per chunk
const MAX_DIRECT_FALLBACK_BYTES = 14 * 1024 * 1024; // 14 MB
const MAX_FILE_SIZE_BYTES = 300 * 1024 * 1024; // 300 MB client-side guard for decoding

/**
 * Validates an uploaded video or audio file before extraction.
 */
export function validateMediaFile(file: File): string | null {
  if (!file) return 'Tidak ada file media yang dipilih.';

  const lowerName = file.name.toLowerCase();
  const hasAllowedExt = SUPPORTED_MEDIA_EXTENSIONS.some((ext) =>
    lowerName.endsWith(ext)
  );
  const hasAllowedMime =
    file.type.startsWith('video/') || file.type.startsWith('audio/');

  if (!hasAllowedExt && !hasAllowedMime) {
    return 'Format file tidak didukung. Gunakan video (.mp4, .webm, .mov, .m4v) atau audio (.mp3, .wav, .m4a, .ogg, .flac).';
  }

  if (file.size === 0) {
    return 'File media kosong (0 byte).';
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return 'Ukuran file terlalu besar untuk diproses di browser (maksimal 300 MB).';
  }

  return null;
}

/**
 * Guesses a standard allowed MIME type for a media file.
 */
export function resolveMediaMimeType(file: File): string {
  const lowerType = (file.type || '').toLowerCase();
  const lowerName = file.name.toLowerCase();

  if (lowerType === 'video/mp4' || lowerName.endsWith('.mp4') || lowerName.endsWith('.m4v')) {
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
  if (lowerType === 'audio/wav' || lowerType === 'audio/x-wav' || lowerName.endsWith('.wav')) {
    return 'audio/wav';
  }
  if (lowerType === 'audio/mpeg' || lowerType === 'audio/mp3' || lowerName.endsWith('.mp3')) {
    return 'audio/mpeg';
  }
  if (lowerType === 'audio/mp4' || lowerType === 'audio/x-m4a' || lowerName.endsWith('.m4a')) {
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
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono channel
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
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
 * Reads an entire File as base64 string (used only as fallback for small files
 * whose container cannot be decoded by Web Audio API).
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

  // Use OfflineAudioContext for clean high-quality downsampling when available
  if (typeof OfflineAudioContext !== 'undefined') {
    const offline = new OfflineAudioContext(1, targetLength, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0);
  }

  // Manual linear downsampling fallback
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
      const val = data[idx] * (1 - frac) + data[nextIdx] * frac;
      sum += val;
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
      /\.(mp4|webm|mov|m4v|ogg)$/i.test(file.name);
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
 * Extracts audio from a video/audio file directly in the browser, downsamples to
 * 16 kHz mono WAV, and splits into manageable chunks for accurate transcription.
 */
export async function extractAudioChunksFromMedia(
  file: File
): Promise<ExtractedAudioResult> {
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
      // Pass a detached-safe copy to decodeAudioData
      const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));

      if (!decoded || decoded.duration <= 0) {
        throw new Error('Track audio kosong atau tidak ditemukan.');
      }

      const monoSamples = await resampleToMono16k(decoded);
      const totalDurationMs = Math.round(decoded.duration * 1000);
      const samplesPerChunk = CHUNK_DURATION_SECONDS * TARGET_SAMPLE_RATE;
      const totalChunks = Math.max(1, Math.ceil(monoSamples.length / samplesPerChunk));

      const chunks: AudioChunkPayload[] = [];
      for (let i = 0; i < totalChunks; i++) {
        const startSample = i * samplesPerChunk;
        const endSample = Math.min(monoSamples.length, startSample + samplesPerChunk);
        const slice = monoSamples.subarray(startSample, endSample);

        const wavBytes = encodeWavMono16Bit(slice, TARGET_SAMPLE_RATE);
        const offsetMs = Math.round((startSample / TARGET_SAMPLE_RATE) * 1000);
        const durationMs = Math.round((slice.length / TARGET_SAMPLE_RATE) * 1000);

        chunks.push({
          index: i,
          totalChunks,
          offsetMs,
          durationMs,
          mimeType: 'audio/wav',
          base64Data: uint8ToBase64(wavBytes),
        });
      }

      return {
        totalDurationMs,
        chunks,
        method: 'wav_chunked',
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
      `Browser tidak dapat mengekstrak audio dari file ini (${
        decodeFailureReason || 'format tidak didukung'
      }). Coba konversi ke .mp4 (AAC) atau unggah file audio (.mp3/.wav/.m4a) maksimal 14 MB.`
    );
  }

  const [base64Data, durationMs] = await Promise.all([
    readFileAsBase64(file),
    readMediaDurationMs(file),
  ]);

  return {
    totalDurationMs: durationMs,
    chunks: [
      {
        index: 0,
        totalChunks: 1,
        offsetMs: 0,
        durationMs,
        mimeType: resolveMediaMimeType(file),
        base64Data,
      },
    ],
    method: 'direct_fallback',
  };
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
