import type {
  ShiftDirection,
  ShiftValidationResult,
  SubtitleBlock,
  TimeShiftConfig,
} from '../types/srt';

export const DEFAULT_SHIFT_CONFIG: TimeShiftConfig = {
  direction: 'forward',
  hours: 0,
  minutes: 0,
  seconds: 0,
  milliseconds: 0,
};

/**
 * Converts a TimeShiftConfig into a signed millisecond offset.
 * - 'backward' (Majukan): subtitle appears earlier -> negative offset (-)
 * - 'forward' (Mundurkan): subtitle appears later -> positive offset (+)
 */
export function shiftConfigToMs(config: TimeShiftConfig): number {
  const safeHours = Math.max(0, Math.floor(Number(config.hours) || 0));
  const safeMinutes = Math.max(0, Math.floor(Number(config.minutes) || 0));
  const safeSeconds = Math.max(0, Math.floor(Number(config.seconds) || 0));
  const safeMs = Math.max(0, Math.floor(Number(config.milliseconds) || 0));

  const magnitude =
    ((safeHours * 60 + safeMinutes) * 60 + safeSeconds) * 1000 + safeMs;

  if (magnitude === 0) return 0;
  return config.direction === 'backward' ? -magnitude : magnitude;
}

/**
 * Converts a signed millisecond offset back into TimeShiftConfig fields.
 */
export function msToShiftConfig(offsetMs: number): TimeShiftConfig {
  const direction: ShiftDirection = offsetMs < 0 ? 'backward' : 'forward';
  const absMs = Math.abs(Math.round(offsetMs));

  const hours = Math.floor(absMs / 3_600_000);
  const minutes = Math.floor((absMs % 3_600_000) / 60_000);
  const seconds = Math.floor((absMs % 60_000) / 1000);
  const milliseconds = absMs % 1000;

  return {
    direction,
    hours,
    minutes,
    seconds,
    milliseconds,
  };
}

/**
 * Finds the earliest start timestamp (in ms) among all active subtitle blocks.
 */
export function findEarliestActiveBlock(
  blocks: SubtitleBlock[]
): { rawIndex: number; startMs: number } | null {
  const active = blocks.filter((b) => !b.isDeleted);
  if (active.length === 0) return null;

  let earliest = active[0];
  for (let i = 1; i < active.length; i++) {
    if (active[i].baseStartMs < earliest.baseStartMs) {
      earliest = active[i];
    }
  }

  return { rawIndex: earliest.rawIndex, startMs: earliest.baseStartMs };
}

/**
 * Validates whether a uniform shift keeps ALL active subtitle timestamps >= 0 ms.
 * Prevents negative timestamps without distorting relative spacing or durations.
 */
export function validateShift(
  blocks: SubtitleBlock[],
  offsetMs: number
): ShiftValidationResult {
  const earliest = findEarliestActiveBlock(blocks);

  if (!earliest) {
    return {
      isValid: true,
      offsetMs,
      hasNegativeTimestamp: false,
      earliestBlockRawIndex: null,
      earliestBlockStartMs: null,
      maxBackwardShiftMs: 0,
      negativeCount: 0,
    };
  }

  const maxBackwardShiftMs = Math.max(0, earliest.startMs);
  let negativeCount = 0;

  if (offsetMs < 0) {
    for (const block of blocks) {
      if (block.isDeleted) continue;
      if (block.baseStartMs + offsetMs < 0) {
        negativeCount += 1;
      }
    }
  }

  const hasNegativeTimestamp = negativeCount > 0;

  return {
    isValid: !hasNegativeTimestamp,
    offsetMs,
    hasNegativeTimestamp,
    earliestBlockRawIndex: earliest.rawIndex,
    earliestBlockStartMs: earliest.startMs,
    maxBackwardShiftMs,
    negativeCount,
  };
}

/**
 * Clamps a requested offset to the maximum safe uniform shift so no timestamp goes negative.
 */
export function clampShiftToSafeRange(
  blocks: SubtitleBlock[],
  offsetMs: number
): number {
  if (offsetMs >= 0) return offsetMs;
  const earliest = findEarliestActiveBlock(blocks);
  if (!earliest) return 0;
  return Math.max(offsetMs, -earliest.startMs);
}
