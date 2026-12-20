import type { MergeFileItem, MergeMode, SubtitleBlock } from '../types/srt';
import { formatMsToTimestamp } from './srtParser';

export interface MergeOptions {
  mode: MergeMode;
  /** Gap inserted between consecutive files in automatic sequential mode (ms) */
  gapMs: number;
  /** When true in sequential mode, use each file's manualOffsetMs instead of auto-appending */
  useManualOffsets: boolean;
  /** When true in overlay mode, combine blocks whose timestamps overlap into multi-line blocks */
  combineOverlapping: boolean;
  /** Minimum overlap ratio/tolerance (ms) to consider two cues overlapping in overlay mode */
  overlapToleranceMs: number;
}

export interface ComputedFilePlacement {
  fileId: string;
  appliedOffsetMs: number;
  resultStartMs: number;
  resultEndMs: number;
}

export interface MergeResult {
  blocks: SubtitleBlock[];
  placements: ComputedFilePlacement[];
  inputBlockCount: number;
  outputBlockCount: number;
  combinedOverlapCount: number;
  totalStartMs: number;
  totalEndMs: number;
}

/**
 * Computes start/end bounds of a parsed subtitle block list.
 */
export function getBlockBounds(blocks: SubtitleBlock[]): {
  firstStartMs: number;
  lastEndMs: number;
} {
  if (blocks.length === 0) {
    return { firstStartMs: 0, lastEndMs: 0 };
  }
  let firstStartMs = blocks[0].baseStartMs;
  let lastEndMs = blocks[0].baseEndMs;

  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i].baseStartMs < firstStartMs) {
      firstStartMs = blocks[i].baseStartMs;
    }
    if (blocks[i].baseEndMs > lastEndMs) {
      lastEndMs = blocks[i].baseEndMs;
    }
  }

  return {
    firstStartMs: Math.max(0, firstStartMs),
    lastEndMs: Math.max(0, lastEndMs),
  };
}

/**
 * Calculates how each file will be placed on the merged timeline.
 */
export function computeFilePlacements(
  files: MergeFileItem[],
  options: Pick<MergeOptions, 'mode' | 'gapMs' | 'useManualOffsets'>
): ComputedFilePlacement[] {
  const safeGapMs = Math.max(0, Math.round(options.gapMs || 0));
  const placements: ComputedFilePlacement[] = [];
  let cursorEndMs = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file.blocks.length === 0) {
      placements.push({
        fileId: file.id,
        appliedOffsetMs: 0,
        resultStartMs: cursorEndMs,
        resultEndMs: cursorEndMs,
      });
      continue;
    }

    let appliedOffsetMs = 0;

    if (options.mode === 'sequential') {
      if (options.useManualOffsets) {
        // Prevent any block in this file from going negative
        appliedOffsetMs = Math.max(-file.firstStartMs, Math.round(file.manualOffsetMs || 0));
      } else if (i === 0) {
        appliedOffsetMs = 0;
      } else {
        // Place this file cleanly right after the previous file's end + gap.
        // We shift relative to 0 if the file's own timestamps start close to 0,
        // or preserve its internal spacing by aligning its first block to cursorEndMs + gap.
        const desiredStartMs = cursorEndMs + safeGapMs;
        appliedOffsetMs = desiredStartMs - file.firstStartMs;
      }
    } else {
      // Overlay / bilingual mode: keep original timestamps (plus optional manual offset)
      appliedOffsetMs = Math.max(-file.firstStartMs, Math.round(file.manualOffsetMs || 0));
    }

    const resultStartMs = Math.max(0, file.firstStartMs + appliedOffsetMs);
    const resultEndMs = Math.max(resultStartMs, file.lastEndMs + appliedOffsetMs);

    placements.push({
      fileId: file.id,
      appliedOffsetMs,
      resultStartMs,
      resultEndMs,
    });

    if (resultEndMs > cursorEndMs) {
      cursorEndMs = resultEndMs;
    }
  }

  return placements;
}

/**
 * Merges multiple parsed SRT files either sequentially (Part 1 + Part 2 + ...)
 * or overlaid on the same timeline (bilingual / dual-track subtitles).
 * Preserves multi-line text, UTF-8 characters, and relative durations.
 */
export function mergeSrtFiles(
  files: MergeFileItem[],
  options: MergeOptions
): MergeResult {
  const activeFiles = files.filter((f) => f.blocks.length > 0);
  if (activeFiles.length === 0) {
    return {
      blocks: [],
      placements: [],
      inputBlockCount: 0,
      outputBlockCount: 0,
      combinedOverlapCount: 0,
      totalStartMs: 0,
      totalEndMs: 0,
    };
  }

  const placements = computeFilePlacements(activeFiles, options);
  const placementMap = new Map(placements.map((p) => [p.fileId, p]));

  interface TaggedCue {
    fileOrder: number;
    cueOrder: number;
    startMs: number;
    endMs: number;
    text: string;
  }

  const taggedCues: TaggedCue[] = [];
  let inputBlockCount = 0;

  activeFiles.forEach((file, fileIdx) => {
    const placement = placementMap.get(file.id);
    const offsetMs = placement?.appliedOffsetMs ?? 0;

    file.blocks.forEach((block, cueIdx) => {
      if (block.isDeleted) return;
      inputBlockCount += 1;

      const startMs = Math.max(0, Math.round(block.baseStartMs + offsetMs));
      const durationMs = Math.max(0, block.baseEndMs - block.baseStartMs);
      const endMs = Math.max(startMs, Math.round(startMs + durationMs));

      taggedCues.push({
        fileOrder: fileIdx,
        cueOrder: cueIdx,
        startMs,
        endMs,
        text: block.text,
      });
    });
  });

  // Always sort chronologically; tie-break by file order then original cue order
  taggedCues.sort(
    (a, b) =>
      a.startMs - b.startMs ||
      a.endMs - b.endMs ||
      a.fileOrder - b.fileOrder ||
      a.cueOrder - b.cueOrder
  );

  let finalCues: Array<{ startMs: number; endMs: number; text: string }> = [];
  let combinedOverlapCount = 0;

  if (options.mode === 'overlay' && options.combineOverlapping) {
    const toleranceMs = Math.max(0, Math.round(options.overlapToleranceMs || 0));

    for (const cue of taggedCues) {
      const previous = finalCues[finalCues.length - 1];
      if (!previous) {
        finalCues.push({
          startMs: cue.startMs,
          endMs: cue.endMs,
          text: cue.text,
        });
        continue;
      }

      const startsClose = Math.abs(cue.startMs - previous.startMs) <= toleranceMs;
      const overlapsSignificantly =
        cue.startMs < previous.endMs &&
        Math.min(cue.endMs, previous.endMs) - cue.startMs >= Math.min(250, toleranceMs);

      if (startsClose || overlapsSignificantly) {
        previous.startMs = Math.min(previous.startMs, cue.startMs);
        previous.endMs = Math.max(previous.endMs, cue.endMs);
        // Avoid duplicating identical lines if the exact same text appeared in both tracks
        if (previous.text.trim() !== cue.text.trim()) {
          previous.text = `${previous.text}\n${cue.text}`;
        }
        combinedOverlapCount += 1;
      } else {
        finalCues.push({
          startMs: cue.startMs,
          endMs: cue.endMs,
          text: cue.text,
        });
      }
    }
  } else {
    finalCues = taggedCues.map((cue) => ({
      startMs: cue.startMs,
      endMs: cue.endMs,
      text: cue.text,
    }));
  }

  const mergedBlocks: SubtitleBlock[] = finalCues.map((cue, idx) => {
    const startTime = formatMsToTimestamp(cue.startMs);
    const endTime = formatMsToTimestamp(cue.endMs);
    return {
      id: `merged-${idx + 1}-${cue.startMs}-${cue.endMs}`,
      rawIndex: idx + 1,
      rawStartTime: startTime,
      rawEndTime: endTime,
      rawStartMs: cue.startMs,
      rawEndMs: cue.endMs,
      rawText: cue.text,
      baseStartMs: cue.startMs,
      baseEndMs: cue.endMs,
      text: cue.text,
      isDeleted: false,
      deleteReason: null,
      matchedKeywords: [],
      isEdited: false,
    };
  });

  const totalStartMs = mergedBlocks.length > 0 ? mergedBlocks[0].baseStartMs : 0;
  let totalEndMs = 0;
  for (const b of mergedBlocks) {
    if (b.baseEndMs > totalEndMs) totalEndMs = b.baseEndMs;
  }

  return {
    blocks: mergedBlocks,
    placements,
    inputBlockCount,
    outputBlockCount: mergedBlocks.length,
    combinedOverlapCount,
    totalStartMs,
    totalEndMs,
  };
}

/**
 * Generates a clean default output filename for merged subtitles.
 */
export function buildMergedFilename(files: MergeFileItem[]): string {
  if (files.length === 0) return 'subtitle_merged.srt';
  const base = files[0].filename.trim().replace(/\.srt$/i, '') || 'subtitle';
  return `${base}_merged.srt`;
}
