import type { CleanerScanMatch, MatchMode, SubtitleBlock } from '../types/srt';

export const DEFAULT_KEYWORDS: string[] = [
  'judi online',
  'judol',
  'slot gacor',
  'situs slot',
  'jackpot',
  'togel',
  'deposit',
  'withdraw',
  'RTP',
  'link alternatif',
  'maxwin',
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a Unicode-aware regex for either whole-word or exact-phrase matching.
 * Never performs sloppy mid-word substring matching.
 */
export function buildKeywordRegex(keyword: string, mode: MatchMode): RegExp | null {
  const cleaned = keyword.trim();
  if (!cleaned) return null;

  const words = cleaned.split(/\s+/).filter(Boolean).map(escapeRegex);
  if (words.length === 0) return null;

  if (mode === 'whole_word') {
    // Strict Unicode letter/digit boundaries at start and end.
    // Multi-word keywords match flexible whitespace or line breaks between words.
    const body = words.join('\\s+');
    return new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, 'giu');
  }

  // Exact phrase mode: matches exact phrase tokens separated by whitespace or common separators
  // (e.g. "link-alternatif", "slot\ngacor", "situs / slot") while preserving word boundaries
  // so short terms like "RTP" never match inside unrelated words like "kartap" or "partai".
  const separator = '[\\s\\-_/.,|·]+';
  const body = words.join(separator);
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'giu');
}

/**
 * Normalizes and deduplicates keyword input (supports comma or newline separated entries).
 */
export function parseKeywordInput(input: string): string[] {
  return input
    .split(/[\n,;]+/)
    .map((item) => item.trim().replace(/\s+/g, ' '))
    .filter((item) => item.length > 0);
}

/**
 * Finds all matching keywords and 1-based line numbers inside a single subtitle block.
 */
export function findMatchesInBlock(
  text: string,
  keywords: string[],
  mode: MatchMode
): { matchedKeywords: string[]; matchedLines: number[] } {
  if (!text || keywords.length === 0) {
    return { matchedKeywords: [], matchedLines: [] };
  }

  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const matchedKeywordSet = new Set<string>();
  const matchedLineSet = new Set<number>();

  for (const keyword of keywords) {
    const trimmed = keyword.trim();
    if (!trimmed) continue;
    const regex = buildKeywordRegex(trimmed, mode);
    if (!regex) continue;

    // First check across the full block (handles multi-line wrapped phrases)
    regex.lastIndex = 0;
    if (regex.test(text)) {
      matchedKeywordSet.add(trimmed);

      // Determine which individual lines contain the keyword for clear preview feedback
      let foundSingleLine = false;
      lines.forEach((line, idx) => {
        regex.lastIndex = 0;
        if (regex.test(line)) {
          matchedLineSet.add(idx + 1);
          foundSingleLine = true;
        }
      });

      // If matched across a line boundary, mark all lines containing any word of the phrase
      if (!foundSingleLine) {
        const lineCount = lines.length;
        for (let i = 1; i <= lineCount; i++) {
          matchedLineSet.add(i);
        }
      }
    }
  }

  return {
    matchedKeywords: Array.from(matchedKeywordSet),
    matchedLines: Array.from(matchedLineSet).sort((a, b) => a - b),
  };
}

/**
 * Scans all active (non-deleted) subtitle blocks for advertisement keywords.
 */
export function scanSubtitleBlocks(
  blocks: SubtitleBlock[],
  keywords: string[],
  mode: MatchMode
): CleanerScanMatch[] {
  const cleanKeywords = keywords.map((k) => k.trim()).filter(Boolean);
  if (cleanKeywords.length === 0) return [];

  const matches: CleanerScanMatch[] = [];

  for (const block of blocks) {
    if (block.isDeleted) continue;

    const { matchedKeywords, matchedLines } = findMatchesInBlock(
      block.text,
      cleanKeywords,
      mode
    );

    if (matchedKeywords.length > 0) {
      matches.push({
        blockId: block.id,
        matchedKeywords,
        matchedLines,
      });
    }
  }

  return matches;
}

/**
 * Removes ENTIRE subtitle blocks whose IDs are in the confirmed target map.
 * Never mutates remaining blocks or their timestamps.
 */
export function applyCleanerRemoval(
  blocks: SubtitleBlock[],
  targetsById: Map<string, string[]>
): { updatedBlocks: SubtitleBlock[]; removedCount: number } {
  let removedCount = 0;

  const updatedBlocks = blocks.map((block) => {
    const matchedKeywords = targetsById.get(block.id);
    if (!matchedKeywords || block.isDeleted) {
      return block;
    }
    removedCount += 1;
    return {
      ...block,
      isDeleted: true,
      deleteReason: 'cleaner' as const,
      matchedKeywords,
    };
  });

  return { updatedBlocks, removedCount };
}

export interface TextSegment {
  text: string;
  isMatch: boolean;
}

/**
 * Splits subtitle text into plain and highlighted segments for safe React rendering
 * (no dangerouslySetInnerHTML).
 */
export function splitTextWithHighlights(
  text: string,
  keywords: string[],
  mode: MatchMode
): TextSegment[] {
  if (!text || keywords.length === 0) {
    return [{ text, isMatch: false }];
  }

  const ranges: Array<[number, number]> = [];

  for (const keyword of keywords) {
    const regex = buildKeywordRegex(keyword, mode);
    if (!regex) continue;

    let match: RegExpExecArray | null;
    regex.lastIndex = 0;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      ranges.push([match.index, match.index + match[0].length]);
    }
  }

  if (ranges.length === 0) {
    return [{ text, isMatch: false }];
  }

  // Sort and merge overlapping match ranges
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const current = ranges[i];
    const last = merged[merged.length - 1];
    if (current[0] <= last[1]) {
      last[1] = Math.max(last[1], current[1]);
    } else {
      merged.push(current);
    }
  }

  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), isMatch: false });
    }
    segments.push({ text: text.slice(start, end), isMatch: true });
    cursor = end;
  }

  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), isMatch: false });
  }

  return segments;
}
