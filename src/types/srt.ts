export type MatchMode = 'whole_word' | 'phrase';

export type ShiftDirection = 'backward' | 'forward';

export type DeleteReason = 'cleaner' | 'manual' | null;

export type FilterTab = 'all' | 'active' | 'deleted' | 'shifted' | 'edited';

export type AppSection =
  | 'import'
  | 'merge'
  | 'generate'
  | 'cleaner'
  | 'shifter'
  | 'preview';

export type InputMode = 'srt' | 'merge' | 'video';

export type MergeMode = 'sequential' | 'overlay';

export interface MergeFileItem {
  id: string;
  filename: string;
  blocks: SubtitleBlock[];
  hadBom: boolean;
  lineEnding: '\r\n' | '\n';
  /** Start of first block in ms */
  firstStartMs: number;
  /** End of last block in ms */
  lastEndMs: number;
  /** Manual shift offset in ms (used in manual sequential or overlay mode) */
  manualOffsetMs: number;
}

export type SubtitleLanguage =
  | 'auto'
  | 'id'
  | 'en'
  | 'ja'
  | 'ko'
  | 'zh'
  | 'ms'
  | 'ar'
  | 'es';

export interface GeneratedSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export interface SubtitleBlock {
  /** Unique internal identifier (stable across renumbering/editing) */
  id: string;
  /** Original sequence number from the imported .srt file */
  rawIndex: number;
  /** Original timestamp string exactly as parsed from the .srt file */
  rawStartTime: string;
  rawEndTime: string;
  /** Original start/end in milliseconds */
  rawStartMs: number;
  rawEndMs: number;
  /** Original multi-line subtitle text exactly as imported */
  rawText: string;

  /** Editable base start/end in milliseconds (equals raw* until manually edited) */
  baseStartMs: number;
  baseEndMs: number;
  /** Current editable multi-line subtitle text */
  text: string;

  /** Whether this block is excluded from the final export */
  isDeleted: boolean;
  /** Why this block was deleted */
  deleteReason: DeleteReason;
  /** Keywords that triggered deletion when deleted by cleaner */
  matchedKeywords: string[];
  /** Whether the user manually edited text or timestamp */
  isEdited: boolean;
}

export interface TimeShiftConfig {
  direction: ShiftDirection;
  hours: number;
  minutes: number;
  seconds: number;
  milliseconds: number;
}

export interface CleanerScanMatch {
  blockId: string;
  matchedKeywords: string[];
  matchedLines: number[];
}

export interface ParseResult {
  success: boolean;
  blocks: SubtitleBlock[];
  hadBom: boolean;
  lineEnding: '\r\n' | '\n';
  warningCount: number;
  warnings: string[];
  error?: string;
}

export interface HistorySnapshot {
  blocks: SubtitleBlock[];
  appliedShiftMs: number;
  cleanerApplied: boolean;
  cleanerRemovedCount: number;
  label: string;
}

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface ToastMessage {
  id: string;
  type: ToastType;
  title: string;
  description?: string;
}

export interface ShiftValidationResult {
  isValid: boolean;
  offsetMs: number;
  hasNegativeTimestamp: boolean;
  earliestBlockRawIndex: number | null;
  earliestBlockStartMs: number | null;
  maxBackwardShiftMs: number;
  negativeCount: number;
}
