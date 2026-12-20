import 'dotenv/config';
import { execFile } from 'child_process';
import crypto from 'crypto';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { GoogleGenAI } from '@google/genai';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Safe server-side error logger (never logs API keys or raw media payloads)
function logServerError(scope: string, err: unknown): void {
  const errObj =
    err && typeof err === 'object'
      ? (err as {
          name?: string;
          status?: number;
          code?: string | number;
          message?: string;
        })
      : null;

  const summary = {
    scope,
    name: errObj?.name ?? typeof err,
    status: errObj?.status ?? errObj?.code ?? undefined,
    message:
      errObj?.message?.slice(0, 300) ??
      (typeof err === 'string' ? err.slice(0, 300) : 'Unknown error'),
  };

  console.error(`[SUBSYNC:${scope}]`, JSON.stringify(summary));
}

// Process-level safeguards to prevent silent unhandled rejections or crashes
process.on('unhandledRejection', (reason) => {
  logServerError('unhandledRejection', reason);
});

process.on('uncaughtException', (err) => {
  logServerError('uncaughtException', err);
});

// Lazily initialized Gemini clients so missing env vars never crash module boot
let sharedClient: GoogleGenAI | null = null;
let audioClient: GoogleGenAI | null = null;

function getSharedAi(): GoogleGenAI {
  if (!process.env.GEMINI_API_KEY) {
    throw Object.assign(new Error('GEMINI_API_KEY is not configured'), {
      status: 500,
    });
  }
  if (!sharedClient) {
    sharedClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return sharedClient;
}

function getAudioAi(): GoogleGenAI {
  if (!process.env.GEMINI_API_KEY) {
    throw Object.assign(new Error('GEMINI_API_KEY is not configured'), {
      status: 500,
    });
  }
  if (!audioClient) {
    // Audio transcription requires v1beta (SDK 3.0+ defaults to v1)
    audioClient = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      apiVersion: 'v1beta',
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return audioClient;
}

// Media job & server ffmpeg configuration
const MEDIA_JOBS_ROOT = path.resolve(os.tmpdir(), 'subsync-jobs');
const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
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
]);

const MAX_SERVER_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB max for long videos
const UPLOAD_SLICE_BYTES = 8 * 1024 * 1024; // 8 MB per HTTP request (well under proxy limit)
const SERVER_CHUNK_SECONDS = 240; // 4 minutes per MP3 chunk (10 chunks for 40 min)
const MAX_SERVER_CHUNKS = 80; // Up to 5+ hours
const JOB_TTL_MS = 45 * 60 * 1000; // 45 minutes inactivity timeout

// Track models that hit a daily quota so subsequent chunks fail over instantly
const dailyQuotaBlockedUntil = new Map<string, number>();
const DAILY_QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

interface ChunkMeta {
  index: number;
  filename: string;
  offsetMs: number;
  durationMs: number;
  cachedSegments: SubtitleSegment[] | null;
  inFlight: Promise<SubtitleSegment[]> | null;
}

interface MediaJobMeta {
  jobId: string;
  jobDir: string;
  inputPath: string;
  expectedSize: number;
  receivedBytes: number;
  nextChunkIndex: number;
  createdAt: number;
  lastActivityAt: number;
  prepared: boolean;
  preparing: boolean;
  totalDurationMs: number;
  chunks: Map<number, ChunkMeta>;
}

const mediaJobs = new Map<string, MediaJobMeta>();
let hasFfmpeg = false;
let hasFfprobe = false;

async function detectMediaTools(): Promise<void> {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    hasFfmpeg = true;
  } catch {
    hasFfmpeg = false;
  }
  try {
    await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
    hasFfprobe = true;
  } catch {
    hasFfprobe = false;
  }
  console.log(
    `[SUBSYNC:media] ffmpeg=${hasFfmpeg ? 'available' : 'missing'} ffprobe=${hasFfprobe ? 'available' : 'missing'}`
  );
}

function resolveSafeJobDir(jobId: string): string | null {
  if (!UUID_V4_REGEX.test(jobId)) return null;
  const resolved = path.resolve(MEDIA_JOBS_ROOT, jobId);
  if (!resolved.startsWith(MEDIA_JOBS_ROOT + path.sep)) return null;
  return resolved;
}

function resolveSafeFileInJob(jobDir: string, filename: string): string | null {
  if (!filename || path.basename(filename) !== filename) return null;
  const resolved = path.resolve(jobDir, filename);
  if (!resolved.startsWith(jobDir + path.sep)) return null;
  return resolved;
}

async function cleanupJobDir(jobId: string): Promise<void> {
  const job = mediaJobs.get(jobId);
  mediaJobs.delete(jobId);
  const safeDir = job?.jobDir ?? resolveSafeJobDir(jobId);
  if (!safeDir) return;
  try {
    await fs.promises.rm(safeDir, { recursive: true, force: true });
  } catch (err) {
    logServerError('job-cleanup', err);
  }
}

async function sweepExpiredJobs(): Promise<void> {
  const now = Date.now();
  const expiredIds: string[] = [];
  for (const [id, meta] of mediaJobs.entries()) {
    if (now - meta.lastActivityAt > JOB_TTL_MS) {
      expiredIds.push(id);
    }
  }
  for (const id of expiredIds) {
    await cleanupJobDir(id);
  }
}

async function resetMediaJobsRoot(): Promise<void> {
  try {
    await fs.promises.rm(MEDIA_JOBS_ROOT, { recursive: true, force: true });
    await fs.promises.mkdir(MEDIA_JOBS_ROOT, { recursive: true });
  } catch (err) {
    logServerError('jobs-root-init', err);
  }
}

async function probeMediaDurationMs(filePath: string): Promise<number> {
  if (!hasFfprobe) return 0;
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeout: 15_000 }
    );
    const seconds = Number(stdout.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000);
    }
    return 0;
  } catch {
    return 0;
  }
}

const ALLOWED_MIME_TYPES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp3',
  'audio/mpeg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/ogg',
  'audio/flac',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
]);

const ALLOWED_LANGUAGES: Record<string, string> = {
  auto: 'auto-detect (transcribe in the exact spoken language)',
  id: 'Indonesian (Bahasa Indonesia)',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Mandarin Chinese',
  ms: 'Malay (Bahasa Melayu)',
  ar: 'Arabic',
  es: 'Spanish',
};

const MAX_DECODED_BYTES = 16 * 1024 * 1024; // 16 MB per chunk
const MAX_CHUNK_DURATION_MS = 10 * 60 * 1000; // 10 minutes per chunk

interface SubtitleSegment {
  startMs: number;
  endMs: number;
  text: string;
}

const TIMESTAMP_LINE_REGEX =
  /^(\d{1,3}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,3}:\d{2}:\d{2}[,.]\d{1,3})(?:\s+.*)?$/;

const BRACKET_TIMESTAMP_REGEX =
  /^\[?(\d{1,2}:\d{2}(?::\d{2})?(?:[,.]\d{1,3})?)\]?\s*(?:[-–—:]\s*|\s+)(.+)$/;

function parseFlexibleTimeToMs(raw: string): number | null {
  const cleaned = raw.trim().replace('.', ',');
  const [hmsPart, msPart = '0'] = cleaned.split(',');
  const parts = hmsPart.split(':').map((p) => Number(p));

  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;

  let hours = 0;
  let minutes = 0;
  let seconds = 0;

  if (parts.length === 3) {
    [hours, minutes, seconds] = parts;
  } else if (parts.length === 2) {
    [minutes, seconds] = parts;
  } else {
    return null;
  }

  const ms = Number(msPart.padEnd(3, '0').slice(0, 3));
  if (Number.isNaN(ms) || minutes > 59 || seconds > 59 || ms > 999) {
    return null;
  }

  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

function parseSrtSegmentsFromText(text: string): SubtitleSegment[] {
  const cleaned = text
    .replace(/^```(?:srt|plaintext|text)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!cleaned) return [];

  const blocks = cleaned.split(/\n[ \t]*\n+/);
  const segments: SubtitleSegment[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(
        (l, idx, arr) =>
          !(idx === 0 && l.trim() === '') &&
          !(idx === arr.length - 1 && l.trim() === '')
      );

    if (lines.length === 0) continue;

    const timeIdx = lines.findIndex((line) =>
      TIMESTAMP_LINE_REGEX.test(line.trim())
    );
    if (timeIdx === -1) continue;

    const match = TIMESTAMP_LINE_REGEX.exec(lines[timeIdx].trim());
    if (!match) continue;

    const startMs = parseFlexibleTimeToMs(match[1]);
    const endMs = parseFlexibleTimeToMs(match[2]);
    if (startMs === null || endMs === null || endMs <= startMs) continue;

    const cueText = lines
      .slice(timeIdx + 1)
      .join('\n')
      .trim();
    if (!cueText) continue;

    segments.push({ startMs, endMs, text: cueText });
  }

  if (segments.length > 0) {
    return segments;
  }

  // Secondary parser for "[MM:SS] dialogue" lines if model omitted arrow format
  const lineEntries: Array<{ startMs: number; text: string }> = [];
  for (const line of cleaned.split('\n')) {
    const m = BRACKET_TIMESTAMP_REGEX.exec(line.trim());
    if (!m) continue;
    const ms = parseFlexibleTimeToMs(m[1]);
    const content = m[2]?.trim();
    if (ms !== null && content) {
      lineEntries.push({ startMs: ms, text: content });
    }
  }

  if (lineEntries.length > 0) {
    return lineEntries.map((entry, idx) => {
      const next = lineEntries[idx + 1];
      const estimatedEnd = next
        ? Math.max(
            entry.startMs + 800,
            Math.min(next.startMs - 50, entry.startMs + 6000)
          )
        : entry.startMs + 3500;
      return {
        startMs: entry.startMs,
        endMs: estimatedEnd,
        text: entry.text,
      };
    });
  }

  return [];
}

function parseTimestampField(value: unknown): number | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.includes(':')) {
      return parseFlexibleTimeToMs(trimmed);
    }
    const asNum = Number(trimmed);
    return Number.isFinite(asNum) && asNum >= 0 ? Math.round(asNum) : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return null;
}

function normalizeJsonSegments(
  rawJson: string,
  maxDurationMs: number
): SubtitleSegment[] {
  const cleaned = rawJson
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Salvage complete subtitle objects if a long chunk's JSON array was truncated
    const recovered: Array<Record<string, unknown>> = [];
    const clockObjRegex =
      /\{\s*"start"\s*:\s*"([^"]+)"\s*,\s*"end"\s*:\s*"([^"]+)"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
    let match: RegExpExecArray | null;
    while ((match = clockObjRegex.exec(cleaned)) !== null) {
      let decodedText = match[3];
      try {
        decodedText = JSON.parse(`"${match[3]}"`);
      } catch {
        // Keep raw match
      }
      recovered.push({ start: match[1], end: match[2], text: decodedText });
    }
    if (recovered.length === 0) {
      const msObjRegex =
        /\{\s*"startMs"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"endMs"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/g;
      while ((match = msObjRegex.exec(cleaned)) !== null) {
        let decodedText = match[3];
        try {
          decodedText = JSON.parse(`"${match[3]}"`);
        } catch {
          // Keep raw match
        }
        recovered.push({
          startMs: Number(match[1]),
          endMs: Number(match[2]),
          text: decodedText,
        });
      }
    }
    if (recovered.length === 0) return [];
    parsed = recovered;
  }

  if (!Array.isArray(parsed)) return [];

  const result: SubtitleSegment[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawStart = parseTimestampField(obj.start ?? obj.startMs);
    const rawEnd = parseTimestampField(obj.end ?? obj.endMs);
    const text = typeof obj.text === 'string' ? obj.text.trim() : '';

    if (!text || rawStart === null || rawEnd === null) {
      continue;
    }

    const startMs = Math.max(0, Math.round(rawStart));
    // Discard hallucinated cues starting beyond clip length
    if (maxDurationMs > 0 && startMs >= maxDurationMs + 500) {
      continue;
    }

    const endMs = Math.max(
      startMs + 250,
      Math.min(
        maxDurationMs > 0 ? maxDurationMs + 500 : rawEnd,
        Math.round(rawEnd)
      )
    );

    result.push({ startMs, endMs, text });
  }

  return result;
}

function getErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as { status?: unknown; code?: unknown; message?: unknown };
  for (const candidate of [obj.status, obj.code]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return candidate;
    }
    if (typeof candidate === 'string' && /^\d{3}$/.test(candidate.trim())) {
      return Number(candidate.trim());
    }
  }
  const msg = typeof obj.message === 'string' ? obj.message : '';
  if (msg.includes('RESOURCE_EXHAUSTED') || /\b429\b/.test(msg)) return 429;
  if (msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID')) return 403;
  if (msg.includes('NOT_FOUND')) return 404;
  if (msg.includes('DEADLINE_EXCEEDED')) return 504;
  if (msg.includes('UNAVAILABLE')) return 503;
  return undefined;
}

function isDailyQuotaError(err: unknown): boolean {
  const msg =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message ?? '')
      : String(err ?? '');
  return /requests?\s+per\s+day|perday|daily\s+quota|retry\s+in\s+\d+h/i.test(msg);
}

function isRetryableStatus(err: unknown): boolean {
  if (isDailyQuotaError(err)) return false;
  const status = getErrorStatus(err);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message ?? '')
      : String(err ?? '');
  return /ECONNRESET|ETIMEDOUT|fetch failed|overloaded|UNAVAILABLE|DEADLINE_EXCEEDED/i.test(
    msg
  );
}

function getRetryDelayMs(err: unknown, attempt: number): number {
  const errObj =
    err && typeof err === 'object'
      ? (err as {
          headers?: Record<string, string | undefined>;
          response?: { headers?: { get?: (k: string) => string | null } };
          message?: string;
        })
      : null;
  const retryAfterRaw =
    errObj?.headers?.['retry-after'] ??
    errObj?.response?.headers?.get?.('retry-after');
  if (retryAfterRaw) {
    const parsed = Number(retryAfterRaw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(20_000, Math.round(parsed * 1000));
    }
  }
  const msg = typeof errObj?.message === 'string' ? errObj.message : '';
  const secMatch = /retry\s+in\s+(\d+(?:\.\d+)?)s/i.exec(msg);
  if (secMatch) {
    const sec = Number(secMatch[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(20_000, Math.round(sec * 1000) + 500);
    }
  }
  const status = getErrorStatus(err);
  const base = status === 429 ? 3000 : 1200;
  return Math.min(18_000, base * Math.pow(2, attempt) + Math.floor(Math.random() * 500));
}

async function withRetry<T>(
  fn: () => Promise<T>,
  shouldAbort: () => boolean,
  attempts = 3
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    if (shouldAbort()) {
      throw Object.assign(new Error('Client disconnected'), {
        name: 'AbortError',
        status: 499,
      });
    }
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (i < attempts - 1 && isRetryableStatus(err) && !shouldAbort()) {
        const delayMs = getRetryDelayMs(err, i);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function formatErrorForClient(err: unknown): {
  status: number;
  message: string;
  retryable: boolean;
  code?: string;
} {
  const errObj =
    err && typeof err === 'object'
      ? (err as { status?: number; message?: string; name?: string })
      : null;
  const rawMessage = errObj?.message ?? String(err ?? '');
  const statusCode = getErrorStatus(err) ?? 500;

  if (!process.env.GEMINI_API_KEY) {
    return {
      status: 500,
      retryable: false,
      code: 'NO_API_KEY',
      message:
        'Kunci API server belum dikonfigurasi. Silakan periksa panel Settings > Secrets.',
    };
  }

  if (
    statusCode === 403 ||
    rawMessage.includes('PERMISSION_DENIED') ||
    rawMessage.includes('API_KEY_INVALID')
  ) {
    return {
      status: 403,
      retryable: false,
      code: 'AUTH_ERROR',
      message:
        'Kunci API tidak valid atau tidak memiliki izin. Silakan periksa panel Settings > Secrets.',
    };
  }

  if (isDailyQuotaError(err)) {
    return {
      status: 429,
      retryable: false,
      code: 'DAILY_QUOTA',
      message:
        'Batas kuota harian API untuk transkripsi sudah tercapai. Hasil potongan sebelumnya tetap tersimpan — gunakan tombol "Gunakan Hasil Sementara" atau lanjutkan lagi setelah kuota diperbarui.',
    };
  }

  if (statusCode === 429 || rawMessage.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      retryable: true,
      code: 'RATE_LIMIT',
      message:
        'Batas permintaan per menit sementara tercapai. Tunggu beberapa saat lalu tekan Lanjutkan dari potongan terakhir.',
    };
  }

  if (statusCode === 404 || rawMessage.includes('NOT_FOUND')) {
    return {
      status: 502,
      retryable: false,
      code: 'MODEL_UNAVAILABLE',
      message:
        'Layanan transkripsi sedang tidak tersedia untuk model ini. Silakan coba lagi nanti.',
    };
  }

  if (statusCode === 400) {
    return {
      status: 400,
      retryable: false,
      code: 'INVALID_MEDIA',
      message:
        'Format atau isi audio tidak dapat diproses. Pastikan file memiliki trek audio yang valid dan jelas.',
    };
  }

  return {
    status: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
    retryable: statusCode >= 500,
    code: 'SERVER_ERROR',
    message:
      'Gagal membuat subtitle dari potongan audio ini. Pastikan koneksi stabil lalu coba lanjutkan lagi.',
  };
}

interface TranscribeOptions {
  rawData: string;
  mimeType: string;
  languageKey: string;
  translateToId: boolean;
  chunkOffsetMs: number;
  chunkDurationMs: number;
  fastMode: boolean;
  shouldAbort: () => boolean;
}

async function transcribeBase64Media(
  opts: TranscribeOptions
): Promise<SubtitleSegment[]> {
  const {
    rawData,
    mimeType,
    languageKey,
    translateToId,
    chunkOffsetMs,
    chunkDurationMs,
    fastMode,
    shouldAbort,
  } = opts;

  const languageLabel = ALLOWED_LANGUAGES[languageKey] ?? ALLOWED_LANGUAGES.auto;
  const isVideo = mimeType.startsWith('video/');
  const durationHint =
    chunkDurationMs > 0
      ? `This clip is approximately ${(chunkDurationMs / 1000).toFixed(1)} seconds long.`
      : '';
  const normalizedMime = mimeType === 'audio/mp3' ? 'audio/mpeg' : mimeType;

  let segments: SubtitleSegment[] = [];
  let rawTranscriptText = '';

  // For short single-clip audio without translation, try gemini-3.5-transcribe first.
  // For multi-chunk / long videos (fastMode), call gemini-helium directly to cut API calls in half.
  if (!fastMode && !isVideo && !translateToId) {
    const transcribeInstruction = [
      'Transcribe all spoken dialogue from this audio into clean SubRip (.srt) subtitle blocks.',
      `Spoken language: ${languageLabel}.`,
      durationHint,
      'Keep the transcription strictly in the original spoken language.',
      'Strict rules:',
      '- Timestamps MUST be relative to the start of THIS clip (starting from 00:00:00,000) in exact HH:MM:SS,mmm --> HH:MM:SS,mmm format.',
      '- Do NOT invent dialogue during silence, music-only sections, or noise. If there is no speech, return an empty response.',
      '- Split long sentences into readable subtitle cues (ideally 1–5 seconds each, max 2 short lines per block).',
      '- Output ONLY the raw .srt blocks without markdown fences or explanations.',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const audioAi = getAudioAi();
      const transcribeInteraction = await withRetry(
        () =>
          audioAi.interactions.create({
            model: 'gemini-3.5-transcribe',
            input: [
              {
                type: 'audio',
                mime_type: normalizedMime,
                data: rawData,
              },
              {
                type: 'text',
                text: transcribeInstruction,
              },
            ],
            store: false,
          }),
        shouldAbort
      );

      rawTranscriptText = transcribeInteraction.output_text?.trim() ?? '';
      if (rawTranscriptText) {
        segments = parseSrtSegmentsFromText(rawTranscriptText);
      }
    } catch (transcribeErr) {
      if (shouldAbort()) {
        throw Object.assign(new Error('Client disconnected'), {
          name: 'AbortError',
          status: 499,
        });
      }
      const status = getErrorStatus(transcribeErr);
      if (status === 403 || status === 429) {
        throw transcribeErr;
      }
      console.warn(
        '[SUBSYNC:transcribe-step1-fallback]',
        transcribeErr instanceof Error ? transcribeErr.message.slice(0, 160) : 'fallback'
      );
    }
  }

  if (shouldAbort()) {
    throw Object.assign(new Error('Client disconnected'), {
      name: 'AbortError',
      status: 499,
    });
  }

  // Structured JSON timestamped transcription/translation.
  // Primary: gemini-3.5-flash-lite (high free-tier quota & fast accurate ms timestamps).
  // Fallback: gemini-helium (only if primary hits quota/429/503/404).
  if (segments.length === 0) {
    const ai = getSharedAi();
    const promptParts = [
      `Listen carefully to this ${isVideo ? 'video' : 'audio'} and create accurate, tightly synchronized subtitle segments.`,
      `Spoken language: ${languageLabel}.`,
      durationHint,
      translateToId
        ? 'Translate all spoken dialogue naturally into Bahasa Indonesia.'
        : 'Transcribe all spoken dialogue verbatim in the original spoken language.',
      rawTranscriptText
        ? `Reference transcript of the spoken words (align these words accurately to the audio timings):\n${rawTranscriptText}`
        : '',
      'Rules:',
      '- Use exact MM:SS.mmm clock strings for start and end (e.g. "00:01.240", "03:12.500") relative to the start of THIS clip.',
      '- Skip silent gaps and music-only sections. Never invent dialogue. Return [] if no speech is present.',
      '- Keep each cue concise and readable (1 to 2 lines, separated by \\n if 2 lines, ideally 1.5–5 seconds per cue).',
      '- Ensure cues are strictly chronological and do not overlap.',
      '- Never emit timestamps beyond the end of this clip.',
    ]
      .filter(Boolean)
      .join('\n');

    const candidateModels = ['gemini-3.5-flash-lite', 'gemini-helium'] as const;
    const now = Date.now();
    const activeModels = candidateModels.filter(
      (model) => (dailyQuotaBlockedUntil.get(model) ?? 0) <= now
    );
    const modelsToTry =
      activeModels.length > 0 ? activeModels : [...candidateModels];

    let lastModelError: unknown;
    let succeeded = false;

    for (const modelName of modelsToTry) {
      if (shouldAbort()) {
        throw Object.assign(new Error('Client disconnected'), {
          name: 'AbortError',
          status: 499,
        });
      }

      try {
        const alignInteraction = await withRetry(
          () =>
            ai.interactions.create(
              {
                model: modelName,
                input: [
                  {
                    type: isVideo ? 'video' : 'audio',
                    mime_type: normalizedMime,
                    data: rawData,
                  },
                  {
                    type: 'text',
                    text: promptParts,
                  },
                ],
                generation_config: {
                  thinking_level: 'low',
                },
                response_format: {
                  type: 'text',
                  mime_type: 'application/json',
                  schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        start: {
                          type: 'string',
                          description:
                            'Cue start timestamp in exact MM:SS.mmm format relative to clip start (e.g. "03:00.250").',
                        },
                        end: {
                          type: 'string',
                          description:
                            'Cue end timestamp in exact MM:SS.mmm format relative to clip start (e.g. "03:03.400").',
                        },
                        text: {
                          type: 'string',
                          description: 'Readable subtitle text (1-2 lines).',
                        },
                      },
                      required: ['start', 'end', 'text'],
                    },
                  },
                },
                store: false,
              },
              { retries: { strategy: 'none' } } as never
            ),
          shouldAbort,
          2
        );

        const jsonText = alignInteraction.output_text?.trim() ?? '[]';
        segments = normalizeJsonSegments(jsonText, chunkDurationMs);
        succeeded = true;
        break;
      } catch (modelErr) {
        lastModelError = modelErr;
        if (shouldAbort()) {
          throw modelErr;
        }
        if (isDailyQuotaError(modelErr)) {
          dailyQuotaBlockedUntil.set(
            modelName,
            Date.now() + DAILY_QUOTA_COOLDOWN_MS
          );
          console.warn(
            `[SUBSYNC:quota] ${modelName} daily quota reached; falling over if available.`
          );
          continue;
        }
        const status = getErrorStatus(modelErr);
        // Do not mask invalid API keys or invalid audio payloads
        if (status === 403 || status === 400) {
          throw modelErr;
        }
        console.warn(
          `[SUBSYNC:model-fallback:${modelName}]`,
          modelErr instanceof Error ? modelErr.message.slice(0, 160) : 'fallback'
        );
      }
    }

    if (!succeeded) {
      throw lastModelError ?? new Error('All transcription models failed');
    }
  }

  // Clamp timestamps inside valid chunk bounds and apply cumulative offset
  const offset = Math.round(chunkOffsetMs);
  return segments
    .filter((seg) => {
      if (!seg.text.trim() || seg.endMs <= seg.startMs) return false;
      if (chunkDurationMs > 0 && seg.startMs >= chunkDurationMs + 500) {
        return false;
      }
      return true;
    })
    .map((seg) => {
      const localStart = Math.max(0, Math.round(seg.startMs));
      const localEnd =
        chunkDurationMs > 0
          ? Math.min(Math.round(chunkDurationMs) + 500, Math.round(seg.endMs))
          : Math.round(seg.endMs);
      const finalStart = localStart + offset;
      const finalEnd = Math.max(localStart + 250, localEnd) + offset;

      return {
        startMs: finalStart,
        endMs: finalEnd,
        text: seg.text.trim(),
      };
    })
    .sort((a, b) => a.startMs - b.startMs);
}

const app = express();
app.disable('x-powered-by');

// Raw binary streaming upload route for large/long video slices (mounted before json parser)
app.post(
  '/api/media/chunk',
  express.raw({ type: 'application/octet-stream', limit: '12mb' }),
  async (req: Request, res: Response) => {
    try {
      const jobId = String(req.headers['x-job-id'] ?? '').trim();
      const chunkIndexRaw = Number(req.headers['x-chunk-index']);

      const safeDir = resolveSafeJobDir(jobId);
      const job = safeDir ? mediaJobs.get(jobId) : undefined;
      if (!job) {
        res.status(404).json({
          error: 'Sesi unggah video tidak ditemukan atau sudah kedaluwarsa.',
        });
        return;
      }

      if (job.prepared || job.preparing) {
        res.status(409).json({
          error: 'Sesi unggah sudah selesai diproses dan tidak dapat diubah.',
        });
        return;
      }

      if (
        !Number.isInteger(chunkIndexRaw) ||
        chunkIndexRaw !== job.nextChunkIndex
      ) {
        res.status(400).json({
          error: 'Urutan potongan unggah tidak sesuai. Silakan ulangi proses.',
        });
        return;
      }

      const payload = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (payload.length === 0) {
        res.status(400).json({ error: 'Potongan file kosong.' });
        return;
      }

      if (job.receivedBytes + payload.length > job.expectedSize) {
        res.status(400).json({
          error: 'Ukuran unggah melebihi ukuran file yang diumumkan.',
        });
        return;
      }

      await fs.promises.appendFile(job.inputPath, payload);
      job.receivedBytes += payload.length;
      job.nextChunkIndex += 1;
      job.lastActivityAt = Date.now();

      res.json({
        receivedBytes: job.receivedBytes,
        nextChunkIndex: job.nextChunkIndex,
      });
    } catch (err) {
      logServerError('media-chunk', err);
      res.status(500).json({
        error: 'Gagal menyimpan potongan video sementara di server.',
      });
    }
  }
);

app.use(express.json({ limit: '25mb' }));

// Report server extraction capabilities
app.get('/api/capabilities', (_req: Request, res: Response) => {
  res.json({
    hasFfmpeg: hasFfmpeg && hasFfprobe,
    maxUploadBytes: MAX_SERVER_UPLOAD_BYTES,
    uploadSliceBytes: UPLOAD_SLICE_BYTES,
    chunkDurationSeconds: SERVER_CHUNK_SECONDS,
  });
});

// Initialize a temporary streaming media job for long/large videos
app.post('/api/media/init', async (req: Request, res: Response) => {
  try {
    if (!hasFfmpeg || !hasFfprobe) {
      res.status(503).json({
        error: 'Ekstraksi streaming server tidak tersedia saat ini.',
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {};
    const fileName =
      typeof body.fileName === 'string' ? path.basename(body.fileName.trim()) : '';
    const totalSize = Number(body.totalSize);

    const ext = path.extname(fileName).toLowerCase();
    if (!ext || !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      res.status(400).json({
        error: 'Ekstensi file video atau audio tidak didukung.',
      });
      return;
    }

    if (
      !Number.isFinite(totalSize) ||
      totalSize <= 0 ||
      totalSize > MAX_SERVER_UPLOAD_BYTES
    ) {
      res.status(400).json({
        error: 'Ukuran file harus lebih dari 0 byte dan maksimal 2 GB.',
      });
      return;
    }

    const jobId = crypto.randomUUID();
    const jobDir = resolveSafeJobDir(jobId);
    if (!jobDir) {
      res.status(500).json({ error: 'Gagal menyiapkan folder kerja sementara.' });
      return;
    }

    await fs.promises.mkdir(jobDir, { recursive: true });
    const inputPath = resolveSafeFileInJob(jobDir, `input${ext}`);
    if (!inputPath) {
      await fs.promises.rm(jobDir, { recursive: true, force: true });
      res.status(400).json({ error: 'Nama file tidak valid.' });
      return;
    }

    // Create empty target file
    await fs.promises.writeFile(inputPath, Buffer.alloc(0));

    const now = Date.now();
    mediaJobs.set(jobId, {
      jobId,
      jobDir,
      inputPath,
      expectedSize: totalSize,
      receivedBytes: 0,
      nextChunkIndex: 0,
      createdAt: now,
      lastActivityAt: now,
      prepared: false,
      preparing: false,
      totalDurationMs: 0,
      chunks: new Map(),
    });

    res.json({
      jobId,
      uploadSliceBytes: UPLOAD_SLICE_BYTES,
      chunkDurationSeconds: SERVER_CHUNK_SECONDS,
    });
  } catch (err) {
    logServerError('media-init', err);
    res.status(500).json({
      error: 'Gagal memulai sesi pemrosesan video panjang.',
    });
  }
});

// Extract mono 16kHz 32kbps MP3 chunks on server via ffmpeg & delete raw video immediately
app.post('/api/media/prepare', async (req: Request, res: Response) => {
  const body =
    req.body && typeof req.body === 'object'
      ? (req.body as Record<string, unknown>)
      : {};
  const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
  const safeDir = resolveSafeJobDir(jobId);
  const job = safeDir ? mediaJobs.get(jobId) : undefined;

  if (!job) {
    res.status(404).json({
      error: 'Sesi pemrosesan video tidak ditemukan atau sudah kedaluwarsa.',
    });
    return;
  }

  if (job.receivedBytes !== job.expectedSize) {
    res.status(400).json({
      error: 'Unggahan video belum lengkap. Silakan coba unggah ulang.',
    });
    return;
  }

  if (job.preparing) {
    res.status(409).json({ error: 'Video sedang diekstrak oleh server.' });
    return;
  }

  if (job.prepared) {
    const chunks = Array.from(job.chunks.values())
      .sort((a, b) => a.index - b.index)
      .map((c) => ({
        index: c.index,
        offsetMs: c.offsetMs,
        durationMs: c.durationMs,
      }));
    res.json({ totalDurationMs: job.totalDurationMs, chunks });
    return;
  }

  job.preparing = true;
  job.lastActivityAt = Date.now();

  try {
    const outputPattern = resolveSafeFileInJob(job.jobDir, 'part_%03d.mp3');
    if (!outputPattern) {
      throw new Error('Invalid output path');
    }

    await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        job.inputPath,
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '32k',
        '-f',
        'segment',
        '-segment_time',
        String(SERVER_CHUNK_SECONDS),
        '-reset_timestamps',
        '1',
        outputPattern,
      ],
      { timeout: 10 * 60 * 1000, maxBuffer: 2 * 1024 * 1024 }
    );

    // Immediately free disk space by deleting the raw uploaded video
    await fs.promises.rm(job.inputPath, { force: true }).catch(() => {});

    const dirEntries = await fs.promises.readdir(job.jobDir);
    const partFiles = dirEntries
      .filter((name) => /^part_\d{3}\.mp3$/.test(name))
      .sort();

    if (partFiles.length === 0) {
      await cleanupJobDir(jobId);
      res.status(400).json({
        error: 'Tidak ditemukan trek audio pada file video ini.',
      });
      return;
    }

    if (partFiles.length > MAX_SERVER_CHUNKS) {
      await cleanupJobDir(jobId);
      res.status(400).json({
        error: 'Durasi media melebihi batas maksimal 4 jam.',
      });
      return;
    }

    let cumulativeOffsetMs = 0;
    const responseChunks: Array<{
      index: number;
      offsetMs: number;
      durationMs: number;
    }> = [];

    for (let i = 0; i < partFiles.length; i++) {
      const filename = partFiles[i];
      const partPath = resolveSafeFileInJob(job.jobDir, filename);
      if (!partPath) continue;

      const probedMs = await probeMediaDurationMs(partPath);
      const durationMs =
        probedMs > 0 ? probedMs : SERVER_CHUNK_SECONDS * 1000;

      const meta: ChunkMeta = {
        index: i,
        filename,
        offsetMs: cumulativeOffsetMs,
        durationMs,
        cachedSegments: null,
        inFlight: null,
      };
      job.chunks.set(i, meta);
      responseChunks.push({
        index: i,
        offsetMs: cumulativeOffsetMs,
        durationMs,
      });
      cumulativeOffsetMs += durationMs;
    }

    job.totalDurationMs = cumulativeOffsetMs;
    job.prepared = true;
    job.preparing = false;
    job.lastActivityAt = Date.now();

    res.json({
      totalDurationMs: cumulativeOffsetMs,
      chunks: responseChunks,
    });
  } catch (err) {
    job.preparing = false;
    const msg = err instanceof Error ? err.message : String(err);
    logServerError('media-prepare', err);
    await cleanupJobDir(jobId);

    if (
      msg.toLowerCase().includes('stream map') ||
      msg.toLowerCase().includes('does not contain any stream')
    ) {
      res.status(400).json({
        error: 'File video ini tidak memiliki trek audio untuk ditranskripsi.',
      });
      return;
    }

    res.status(500).json({
      error:
        'Gagal mengekstrak audio dari video di server. Pastikan file video tidak rusak dan memiliki trek audio.',
    });
  }
});

// Transcribe one extracted MP3 chunk directly from server disk (zero base64 round-trip to browser)
app.post('/api/media/transcribe-chunk', async (req: Request, res: Response) => {
  let clientDisconnected = false;
  const handleClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
    }
  };
  res.on('close', handleClose);

  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({
        error:
          'Kunci API server belum dikonfigurasi. Silakan periksa panel Settings > Secrets.',
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {};
    const jobId = typeof body.jobId === 'string' ? body.jobId.trim() : '';
    const chunkIndex = Number(body.chunkIndex);
    const languageKey =
      typeof body.language === 'string' && body.language in ALLOWED_LANGUAGES
        ? body.language
        : 'auto';
    const translateToId = body.translateToId === true;

    const safeDir = resolveSafeJobDir(jobId);
    const job = safeDir ? mediaJobs.get(jobId) : undefined;
    if (!job || !job.prepared) {
      res.status(404).json({
        error:
          'Sesi potongan audio tidak ditemukan atau sudah kedaluwarsa. Silakan ulangi proses dari awal.',
      });
      return;
    }

    if (!Number.isInteger(chunkIndex) || !job.chunks.has(chunkIndex)) {
      res.status(400).json({ error: 'Indeks potongan audio tidak valid.' });
      return;
    }

    const chunk = job.chunks.get(chunkIndex)!;

    // Return cached result immediately if this chunk already succeeded (idempotent retry)
    if (chunk.cachedSegments !== null) {
      job.lastActivityAt = Date.now();
      res.json({ segments: chunk.cachedSegments });
      return;
    }

    const chunkPath = resolveSafeFileInJob(job.jobDir, chunk.filename);
    if (!chunkPath || !fs.existsSync(chunkPath)) {
      res.status(404).json({
        error:
          'Sesi potongan audio sudah tidak tersedia di server. Gunakan Hasil Sementara yang sudah selesai atau mulai ulang proses.',
        retryable: false,
        code: 'CHUNK_MISSING',
      });
      return;
    }

    job.lastActivityAt = Date.now();

    // Reuse an already in-flight transcription promise for this chunk if client retried after a dropped socket
    let workPromise = chunk.inFlight;
    if (!workPromise) {
      workPromise = (async () => {
        const audioBuffer = await fs.promises.readFile(chunkPath);
        const rawData = audioBuffer.toString('base64');
        const result = await transcribeBase64Media({
          rawData,
          mimeType: 'audio/mpeg',
          languageKey,
          translateToId,
          chunkOffsetMs: chunk.offsetMs,
          chunkDurationMs: chunk.durationMs,
          fastMode: true,
          // Keep the transcription running cleanly even if the HTTP socket drops so a retry gets cached results
          shouldAbort: () => false,
        });
        chunk.cachedSegments = result;
        job.lastActivityAt = Date.now();
        return result;
      })().finally(() => {
        chunk.inFlight = null;
      });
      chunk.inFlight = workPromise;
    }

    const segments = await workPromise;
    if (clientDisconnected || res.headersSent) return;

    res.json({ segments });
  } catch (err) {
    if (clientDisconnected || res.headersSent) return;
    if (!isDailyQuotaError(err)) {
      logServerError('media-transcribe-chunk', err);
    }
    const formatted = formatErrorForClient(err);
    res.status(formatted.status).json({
      error: formatted.message,
      retryable: formatted.retryable,
      code: formatted.code,
    });
  } finally {
    res.off('close', handleClose);
  }
});

// Immediately clean up temporary media job files when finished or canceled
app.delete('/api/media/:jobId', async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId ?? '').trim();
  const safeDir = resolveSafeJobDir(jobId);
  if (!safeDir) {
    res.status(400).json({ error: 'ID sesi tidak valid.' });
    return;
  }
  await cleanupJobDir(jobId);
  res.json({ ok: true });
});

app.post('/api/transcribe', async (req: Request, res: Response) => {
  let clientDisconnected = false;
  const handleClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
    }
  };
  // Use res.on('close') in Node.js >= 16; req.on('close') fires as soon as the POST body finishes reading
  res.on('close', handleClose);

  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({
        error:
          'Kunci API server belum dikonfigurasi. Silakan periksa panel Settings > Secrets.',
      });
      return;
    }

    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {};
    const rawData = typeof body.data === 'string' ? body.data.trim() : '';
    const mimeType =
      typeof body.mimeType === 'string'
        ? body.mimeType.trim().toLowerCase()
        : '';
    const languageKey =
      typeof body.language === 'string' && body.language in ALLOWED_LANGUAGES
        ? body.language
        : 'auto';
    const translateToId = body.translateToId === true;
    const fastMode = body.fastMode === true;
    const chunkOffsetMs = Number(body.chunkOffsetMs ?? 0);
    const chunkDurationMs = Number(body.chunkDurationMs ?? 0);

    if (!rawData) {
      res.status(400).json({ error: 'Data audio/video tidak boleh kosong.' });
      return;
    }

    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      res.status(400).json({
        error: 'Format media tidak didukung untuk pembuatan subtitle otomatis.',
      });
      return;
    }

    const base64Pattern = /^[A-Za-z0-9+/=\r\n]+$/;
    if (!base64Pattern.test(rawData)) {
      res.status(400).json({ error: 'Format data media tidak valid.' });
      return;
    }

    const approxBytes = Math.floor((rawData.length * 3) / 4);
    if (approxBytes > MAX_DECODED_BYTES) {
      res.status(413).json({
        error:
          'Ukuran potongan audio melebihi batas (maksimal 16 MB per bagian).',
      });
      return;
    }

    if (!Number.isFinite(chunkOffsetMs) || chunkOffsetMs < 0) {
      res.status(400).json({ error: 'Offset waktu potongan tidak valid.' });
      return;
    }

    if (
      !Number.isFinite(chunkDurationMs) ||
      chunkDurationMs < 0 ||
      chunkDurationMs > MAX_CHUNK_DURATION_MS
    ) {
      res.status(400).json({ error: 'Durasi potongan audio tidak valid.' });
      return;
    }

    const sanitizedSegments = await transcribeBase64Media({
      rawData,
      mimeType,
      languageKey,
      translateToId,
      chunkOffsetMs,
      chunkDurationMs,
      fastMode,
      shouldAbort: () => clientDisconnected,
    });

    if (clientDisconnected || res.headersSent) return;
    res.json({ segments: sanitizedSegments });
  } catch (err) {
    if (clientDisconnected || res.headersSent) return;
    if (!isDailyQuotaError(err)) {
      logServerError('transcribe', err);
    }
    const formatted = formatErrorForClient(err);
    res.status(formatted.status).json({
      error: formatted.message,
      retryable: formatted.retryable,
      code: formatted.code,
    });
  } finally {
    res.off('close', handleClose);
  }
});

// Return clean JSON 404 for unknown API routes
app.all('/api/*', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
});

// Global Express error handler (prevents HTML stack traces on malformed JSON or oversized body)
app.use(
  (
    err: Error & { type?: string; status?: number; statusCode?: number },
    req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      res.status(400).json({ error: 'Format permintaan JSON tidak valid.' });
      return;
    }

    if (err?.type === 'entity.too.large' || err?.status === 413) {
      res.status(413).json({
        error:
          'Ukuran data yang dikirim terlalu besar. Gunakan potongan audio lebih kecil.',
      });
      return;
    }

    logServerError(`http:${req.method}:${req.path}`, err);
    const status =
      typeof err?.status === 'number' && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    res.status(status).json({ error: 'Terjadi kesalahan pada server.' });
  }
);

async function startServer() {
  await resetMediaJobsRoot();
  await detectMediaTools();

  const cleanupInterval = setInterval(() => {
    sweepExpiredJobs().catch((err) => logServerError('job-sweep', err));
  }, 5 * 60 * 1000);
  cleanupInterval.unref?.();

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      plugins: [
        {
          name: 'subsync-disable-hmr-websocket',
          enforce: 'post',
          transform(code, id) {
            if (
              id.includes('/vite/dist/client/client.mjs') ||
              id.includes('@vite/client')
            ) {
              const updated = code
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* HMR WebSocket disabled in middleware mode */'
                )
                .replace(
                  'ws.send(JSON.stringify(data));',
                  'if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));'
                );
              if (updated !== code) {
                return { code: updated, map: null };
              }
            }
            return null;
          },
        },
      ],
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`SUBSYNC server running on http://localhost:${PORT}`);
  });

  server.on('error', (err) => {
    logServerError('listen', err);
    process.exit(1);
  });
}

startServer().catch((err) => {
  logServerError('startup', err);
  process.exit(1);
});
