import 'dotenv/config';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Safe server-side error logger (never logs API keys or raw media payloads)
function logServerError(scope: string, err: unknown): void {
  const errObj =
    err && typeof err === 'object'
      ? (err as { name?: string; status?: number; code?: string | number; message?: string })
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
    return [];
  }

  if (!Array.isArray(parsed)) return [];

  const result: SubtitleSegment[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawStart = Number(obj.startMs);
    const rawEnd = Number(obj.endMs);
    const text = typeof obj.text === 'string' ? obj.text.trim() : '';

    if (!text || !Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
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
  const candidate =
    (err as { status?: unknown; code?: unknown }).status ??
    (err as { code?: unknown }).code;
  return typeof candidate === 'number' && Number.isFinite(candidate)
    ? candidate
    : undefined;
}

function isRetryableStatus(err: unknown): boolean {
  const status = getErrorStatus(err);
  return status === 500 || status === 503 || status === 504;
}

async function withRetry<T>(
  fn: () => Promise<T>,
  shouldAbort: () => boolean,
  attempts = 2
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
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function formatErrorForClient(err: unknown): { status: number; message: string } {
  const errObj =
    err && typeof err === 'object'
      ? (err as { status?: number; message?: string; name?: string })
      : null;
  const rawMessage = errObj?.message ?? String(err ?? '');
  const statusCode = getErrorStatus(err) ?? 500;

  if (!process.env.GEMINI_API_KEY) {
    return {
      status: 500,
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
      message:
        'Kunci API tidak valid atau tidak memiliki izin. Silakan periksa panel Settings > Secrets.',
    };
  }

  if (statusCode === 429 || rawMessage.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message:
        'Batas penggunaan transkripsi sementara tercapai. Tunggu sebentar lalu coba lagi atau periksa paket kunci API di Settings > Secrets.',
    };
  }

  if (statusCode === 404 || rawMessage.includes('NOT_FOUND')) {
    return {
      status: 502,
      message:
        'Layanan transkripsi sedang tidak tersedia untuk model ini. Silakan coba lagi nanti.',
    };
  }

  if (statusCode === 400) {
    return {
      status: 400,
      message:
        'Format atau isi audio tidak dapat diproses. Pastikan file memiliki trek audio yang valid dan jelas.',
    };
  }

  return {
    status: statusCode >= 400 && statusCode < 600 ? statusCode : 500,
    message:
      'Gagal membuat subtitle dari media. Pastikan audio terdengar jelas lalu coba lagi.',
  };
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));

app.post('/api/transcribe', async (req: Request, res: Response) => {
  let clientDisconnected = false;
  const handleClose = () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
    }
  };
  req.on('close', handleClose);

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
      typeof body.mimeType === 'string' ? body.mimeType.trim().toLowerCase() : '';
    const languageKey =
      typeof body.language === 'string' && body.language in ALLOWED_LANGUAGES
        ? body.language
        : 'auto';
    const translateToId = body.translateToId === true;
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

    // Basic base64 sanity & decoded size validation
    const base64Pattern = /^[A-Za-z0-9+/=\r\n]+$/;
    if (!base64Pattern.test(rawData)) {
      res.status(400).json({ error: 'Format data media tidak valid.' });
      return;
    }

    const approxBytes = Math.floor((rawData.length * 3) / 4);
    if (approxBytes > MAX_DECODED_BYTES) {
      res.status(413).json({
        error: 'Ukuran potongan audio melebihi batas (maksimal 16 MB per bagian).',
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

    const languageLabel = ALLOWED_LANGUAGES[languageKey];
    const isVideo = mimeType.startsWith('video/');
    const durationHint =
      chunkDurationMs > 0
        ? `This clip is approximately ${(chunkDurationMs / 1000).toFixed(1)} seconds long.`
        : '';

    const normalizedMime = mimeType === 'audio/mp3' ? 'audio/mpeg' : mimeType;

    const transcribeInstruction = [
      `Transcribe all spoken dialogue from this ${isVideo ? 'video' : 'audio'} into clean SubRip (.srt) subtitle blocks.`,
      `Spoken language: ${languageLabel}.`,
      durationHint,
      translateToId
        ? 'Translate every subtitle line naturally into clear Bahasa Indonesia.'
        : 'Keep the transcription strictly in the original spoken language.',
      'Strict rules:',
      '- Timestamps MUST be relative to the start of THIS clip (starting from 00:00:00,000) in exact HH:MM:SS,mmm --> HH:MM:SS,mmm format.',
      '- Do NOT invent dialogue during silence, music-only sections, or noise. If there is no speech, return an empty response.',
      '- Split long sentences into readable subtitle cues (ideally 1–5 seconds each, max 2 short lines per block).',
      '- Output ONLY the raw .srt blocks without markdown fences or explanations.',
    ]
      .filter(Boolean)
      .join('\n');

    let segments: SubtitleSegment[] = [];
    let rawTranscriptText = '';
    const shouldAbort = () => clientDisconnected;

    // Step 1: Use gemini-3.5-transcribe for audio inputs when not asking for direct translation
    if (!isVideo && !translateToId) {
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
        if (clientDisconnected) return;
        const status = getErrorStatus(transcribeErr);
        // Propagate auth/quota errors directly instead of masking them
        if (status === 403 || status === 429) {
          throw transcribeErr;
        }
        logServerError('transcribe-step1-fallback', transcribeErr);
      }
    }

    if (clientDisconnected) return;

    // Step 2: Structured JSON alignment/translation via gemini-helium if needed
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
        '- startMs and endMs are integer milliseconds relative to the start of THIS clip (0 <= startMs < endMs).',
        '- Never invent dialogue during silence or background music. Return [] if no speech is present.',
        '- Keep each cue concise and readable (1 to 2 lines, separated by \\n if 2 lines, ideally 1.5–5 seconds per cue).',
        '- Ensure cues are strictly chronological and do not overlap.',
      ]
        .filter(Boolean)
        .join('\n');

      const alignInteraction = await withRetry(
        () =>
          ai.interactions.create({
            model: 'gemini-helium',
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
                    startMs: {
                      type: 'integer',
                      description:
                        'Cue start timestamp in milliseconds relative to clip start.',
                    },
                    endMs: {
                      type: 'integer',
                      description:
                        'Cue end timestamp in milliseconds relative to clip start.',
                    },
                    text: {
                      type: 'string',
                      description: 'Readable subtitle text (1-2 lines).',
                    },
                  },
                  required: ['startMs', 'endMs', 'text'],
                },
              },
            },
            store: false,
          }),
        shouldAbort
      );

      const jsonText = alignInteraction.output_text?.trim() ?? '[]';
      segments = normalizeJsonSegments(jsonText, chunkDurationMs);
    }

    if (clientDisconnected || res.headersSent) return;

    // Clamp timestamps inside valid chunk bounds and apply chunk offset
    const offset = Math.round(chunkOffsetMs);
    const sanitizedSegments = segments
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

    res.json({ segments: sanitizedSegments });
  } catch (err) {
    if (clientDisconnected || res.headersSent) return;
    logServerError('transcribe', err);
    const formatted = formatErrorForClient(err);
    res.status(formatted.status).json({ error: formatted.message });
  } finally {
    req.off('close', handleClose);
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
        error: 'Ukuran data yang dikirim terlalu besar. Gunakan potongan audio lebih kecil.',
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
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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
