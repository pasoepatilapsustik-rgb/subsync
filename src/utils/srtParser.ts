import type { ParseResult, SubtitleBlock } from '../types/srt';

const TIMESTAMP_LINE_REGEX =
  /^(\d{1,3}:\d{2}:\d{2}[,.]\d{1,3})\s*-->\s*(\d{1,3}:\d{2}:\d{2}[,.]\d{1,3})(?:\s+.*)?$/;

const TIMESTAMP_PARTS_REGEX = /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/;

/**
 * Parses an SRT timestamp (HH:MM:SS,mmm) into total milliseconds.
 * Returns null if format or component bounds are invalid.
 */
export function parseTimestampToMs(timestamp: string): number | null {
  const trimmed = timestamp.trim();
  const match = TIMESTAMP_PARTS_REGEX.exec(trimmed);
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const msRaw = match[4].padEnd(3, '0').slice(0, 3);
  const ms = Number(msRaw);

  if (
    Number.isNaN(hours) ||
    Number.isNaN(minutes) ||
    Number.isNaN(seconds) ||
    Number.isNaN(ms)
  ) {
    return null;
  }

  if (minutes > 59 || seconds > 59 || ms > 999 || hours < 0) {
    return null;
  }

  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + ms;
}

/**
 * Formats milliseconds into standard SRT timestamp format HH:MM:SS,mmm.
 */
export function formatMsToTimestamp(totalMs: number): string {
  const safeMs = Math.max(0, Math.round(totalMs));
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1000);
  const ms = safeMs % 1000;

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(
    seconds
  ).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Formats a signed millisecond offset into a concise Indonesian label, e.g. "+00:00:02,500".
 */
export function formatSignedOffset(offsetMs: number): string {
  if (offsetMs === 0) return '00:00:00,000';
  const sign = offsetMs > 0 ? '+' : '-';
  return `${sign}${formatMsToTimestamp(Math.abs(offsetMs))}`;
}

/**
 * Formats a duration in milliseconds into human-readable seconds/minutes.
 */
export function formatDurationShort(durationMs: number): string {
  const safe = Math.max(0, durationMs);
  if (safe < 1000) return `${safe} ms`;
  return `${(safe / 1000).toFixed(safe % 1000 === 0 ? 1 : 2).replace('.', ',')} dtk`;
}

/**
 * Validates file object before reading contents.
 */
export function validateSrtFile(file: File): string | null {
  if (!file) return 'Tidak ada file yang dipilih.';

  const lowerName = file.name.toLowerCase();
  if (!lowerName.endsWith('.srt')) {
    return 'Format file tidak didukung. Harap pilih file dengan ekstensi .srt.';
  }

  if (file.size === 0) {
    return 'File .srt kosong (0 byte). Pastikan file memiliki isi subtitle.';
  }

  // Reasonable safety limit for browser editing (25 MB)
  if (file.size > 25 * 1024 * 1024) {
    return 'Ukuran file terlalu besar (maksimal 25 MB).';
  }

  return null;
}

/**
 * Reads a File as UTF-8 text using FileReader / File API.
 */
export function readFileAsUtf8(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Gagal membaca isi file sebagai teks UTF-8.'));
      }
    };
    reader.onerror = () => {
      reject(new Error('Terjadi kesalahan saat membaca file di browser.'));
    };
    reader.readAsText(file, 'UTF-8');
  });
}

/**
 * Parses raw SRT file content into structured SubtitleBlock entries without
 * mutating original timestamps or multi-line subtitle text.
 */
export function parseSrt(rawContent: string): ParseResult {
  if (!rawContent || rawContent.trim().length === 0) {
    return {
      success: false,
      blocks: [],
      hadBom: false,
      lineEnding: '\r\n',
      warningCount: 0,
      warnings: [],
      error: 'Isi file .srt kosong atau hanya berisi spasi.',
    };
  }

  // Detect and reject likely binary data
  if (rawContent.includes('\u0000')) {
    return {
      success: false,
      blocks: [],
      hadBom: false,
      lineEnding: '\r\n',
      warningCount: 0,
      warnings: [],
      error: 'File tampak rusak atau bukan teks UTF-8 yang valid.',
    };
  }

  const hadBom = rawContent.startsWith('\uFEFF');
  const contentWithoutBom = hadBom ? rawContent.slice(1) : rawContent;
  const lineEnding: '\r\n' | '\n' = contentWithoutBom.includes('\r\n') ? '\r\n' : '\n';

  // Normalize line endings internally for splitting while preserving multi-line text with \n
  const normalized = contentWithoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Split by blank lines (one or more empty/whitespace-only lines)
  const rawChunks = normalized.split(/\n[ \t]*\n+/);

  const blocks: SubtitleBlock[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < rawChunks.length; i++) {
    const chunk = rawChunks[i];
    if (chunk.trim().length === 0) continue;

    // Trim only leading/trailing empty lines from the chunk, keep internal line content intact
    const lines = chunk.split('\n');
    while (lines.length > 0 && lines[0].trim() === '') {
      lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    if (lines.length === 0) continue;

    // Locate the timestamp line (usually index 1, or index 0 if sequence number was omitted)
    let timeLineIdx = -1;
    let parsedIndex: number | null = null;

    if (lines.length >= 2 && TIMESTAMP_LINE_REGEX.test(lines[1].trim())) {
      const possibleNum = lines[0].trim();
      if (/^\d+$/.test(possibleNum)) {
        parsedIndex = Number(possibleNum);
      } else {
        warnings.push(
          `Blok ke-${blocks.length + 1}: nomor urut tidak valid ("${possibleNum}").`
        );
      }
      timeLineIdx = 1;
    } else if (TIMESTAMP_LINE_REGEX.test(lines[0].trim())) {
      timeLineIdx = 0;
      warnings.push(
        `Blok ke-${blocks.length + 1}: nomor urut tidak ditemukan sebelum timestamp.`
      );
    } else {
      // Try finding a timestamp line inside the chunk in case of extra header lines
      const foundIdx = lines.findIndex((line) => TIMESTAMP_LINE_REGEX.test(line.trim()));
      if (foundIdx === -1) {
        warnings.push(
          `Bagian dilewati (format tidak dikenali): "${lines[0].trim().slice(0, 40)}"`
        );
        continue;
      }
      timeLineIdx = foundIdx;
      const possibleNum = foundIdx > 0 ? lines[foundIdx - 1].trim() : '';
      if (/^\d+$/.test(possibleNum)) {
        parsedIndex = Number(possibleNum);
      }
    }

    const timeMatch = TIMESTAMP_LINE_REGEX.exec(lines[timeLineIdx].trim());
    if (!timeMatch) {
      warnings.push(`Blok ke-${blocks.length + 1}: timestamp tidak dapat dibaca.`);
      continue;
    }

    const rawStartTime = timeMatch[1];
    const rawEndTime = timeMatch[2];
    const rawStartMs = parseTimestampToMs(rawStartTime);
    const rawEndMs = parseTimestampToMs(rawEndTime);

    if (rawStartMs === null || rawEndMs === null) {
      warnings.push(
        `Blok ke-${blocks.length + 1}: nilai timestamp di luar batas (${rawStartTime} --> ${rawEndTime}).`
      );
      continue;
    }

    if (rawEndMs < rawStartMs) {
      warnings.push(
        `Blok #${parsedIndex ?? blocks.length + 1}: waktu selesai lebih awal dari waktu mulai.`
      );
    }

    // Preserve exact multi-line subtitle text without modifying characters
    const textLines = lines.slice(timeLineIdx + 1);
    const rawText = textLines.join('\n');
    const finalIndex = parsedIndex ?? blocks.length + 1;

    blocks.push({
      id: `cue-${blocks.length + 1}-${finalIndex}-${rawStartMs}`,
      rawIndex: finalIndex,
      rawStartTime,
      rawEndTime,
      rawStartMs,
      rawEndMs,
      rawText,
      baseStartMs: rawStartMs,
      baseEndMs: rawEndMs,
      text: rawText,
      isDeleted: false,
      deleteReason: null,
      matchedKeywords: [],
      isEdited: false,
    });
  }

  if (blocks.length === 0) {
    return {
      success: false,
      blocks: [],
      hadBom,
      lineEnding,
      warningCount: warnings.length,
      warnings,
      error:
        'Tidak ditemukan blok subtitle .srt yang valid. Pastikan file memiliki format nomor, timestamp (HH:MM:SS,mmm --> HH:MM:SS,mmm), dan teks.',
    };
  }

  return {
    success: true,
    blocks,
    hadBom,
    lineEnding,
    warningCount: warnings.length,
    warnings,
  };
}

/**
 * Computes the effective start and end timestamps for a block given the active uniform shift.
 */
export function getEffectiveTimes(
  block: SubtitleBlock,
  appliedShiftMs: number
): { startMs: number; endMs: number; startTime: string; endTime: string; isShifted: boolean } {
  const startMs = block.baseStartMs + appliedShiftMs;
  const endMs = block.baseEndMs + appliedShiftMs;
  const isShifted = appliedShiftMs !== 0;

  // Preserve original raw timestamp strings verbatim if neither edited nor shifted
  const startTime =
    !isShifted && !block.isEdited && block.baseStartMs === block.rawStartMs
      ? block.rawStartTime
      : formatMsToTimestamp(startMs);
  const endTime =
    !isShifted && !block.isEdited && block.baseEndMs === block.rawEndMs
      ? block.rawEndTime
      : formatMsToTimestamp(endMs);

  return { startMs, endMs, startTime, endTime, isShifted };
}

/**
 * Serializes active subtitle blocks back into a valid UTF-8 .srt string,
 * renumbering sequentially starting from 1 and preserving original timestamps
 * for untouched blocks.
 */
export function serializeSrt(
  blocks: SubtitleBlock[],
  appliedShiftMs: number,
  lineEnding: '\r\n' | '\n' = '\r\n'
): string {
  const activeBlocks = blocks.filter((block) => !block.isDeleted);

  const formattedBlocks = activeBlocks.map((block, idx) => {
    const sequenceNumber = idx + 1;
    const { startTime, endTime } = getEffectiveTimes(block, appliedShiftMs);
    const normalizedText = block.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const textWithEnding =
      lineEnding === '\r\n' ? normalizedText.replace(/\n/g, '\r\n') : normalizedText;

    return `${sequenceNumber}${lineEnding}${startTime} --> ${endTime}${lineEnding}${textWithEnding}`;
  });

  return formattedBlocks.join(`${lineEnding}${lineEnding}`) + lineEnding;
}

/**
 * Serializes active subtitle blocks into WebVTT format for native HTML5 <track> playback.
 */
export function serializeVtt(
  blocks: SubtitleBlock[],
  appliedShiftMs: number
): string {
  const activeBlocks = blocks
    .filter((block) => !block.isDeleted)
    .map((block) => {
      const { startMs, endMs } = getEffectiveTimes(block, appliedShiftMs);
      const safeStartMs = Math.max(0, Math.round(startMs));
      const safeEndMs = Math.max(safeStartMs + 250, Math.round(endMs));
      return {
        startMs: safeStartMs,
        endMs: safeEndMs,
        text: block.text,
      };
    })
    .sort((a, b) => a.startMs - b.startMs);

  const cues = activeBlocks
    .map((cue) => {
      const vttStart = formatMsToTimestamp(cue.startMs).replace(',', '.');
      const vttEnd = formatMsToTimestamp(cue.endMs).replace(',', '.');
      const cleanText = cue.text
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/-->/g, '→')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join('\n');
      if (!cleanText) return null;
      return `${vttStart} --> ${vttEnd}\n${cleanText}`;
    })
    .filter((item): item is string => item !== null);

  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

/**
 * Builds the output filename according to SUBSYNC suffix rules:
 * - cleaned only -> _cleaned.srt
 * - synced only -> _synced.srt
 * - both -> _cleaned_synced.srt
 * - manual edit only -> _edited.srt
 * - neither -> _subsync.srt
 */
export function buildExportFilename(
  originalFilename: string,
  options: {
    hasCleaned: boolean;
    hasSynced: boolean;
    hasManualEdit?: boolean;
  }
): string {
  const stripped = originalFilename.trim().replace(/\.srt$/i, '');
  const baseName = stripped.length > 0 ? stripped : 'subtitle';

  if (options.hasCleaned && options.hasSynced) {
    return `${baseName}_cleaned_synced.srt`;
  }
  if (options.hasCleaned) {
    return `${baseName}_cleaned.srt`;
  }
  if (options.hasSynced) {
    return `${baseName}_synced.srt`;
  }
  if (options.hasManualEdit) {
    return `${baseName}_edited.srt`;
  }
  return `${baseName}.srt`;
}

/**
 * Triggers a local browser file download using Blob and URL.createObjectURL.
 */
export function downloadSrtFile(content: string, filename: string): void {
  const blob = new Blob([content], { type: 'text/srt;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();

  setTimeout(() => {
    if (link.parentNode) {
      link.parentNode.removeChild(link);
    }
    URL.revokeObjectURL(objectUrl);
  }, 250);
}
