import { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  RotateCcw,
} from 'lucide-react';
import type { SubtitleBlock, TimeShiftConfig } from '../types/srt';
import { formatMsToTimestamp, formatSignedOffset } from '../utils/srtParser';
import {
  msToShiftConfig,
  shiftConfigToMs,
  validateShift,
} from '../utils/srtShifter';

interface ShifterPanelProps {
  blocks: SubtitleBlock[];
  shiftConfig: TimeShiftConfig;
  appliedShiftMs: number;
  onChangeConfig: (config: TimeShiftConfig) => void;
  onApplyShift: (offsetMs: number) => void;
  onResetShift: () => void;
}

const QUICK_PRESETS = [
  { label: '-2 dtk', deltaMs: -2000 },
  { label: '-500 ms', deltaMs: -500 },
  { label: '+500 ms', deltaMs: 500 },
  { label: '+2 dtk', deltaMs: 2000 },
];

export function ShifterPanel({
  blocks,
  shiftConfig,
  appliedShiftMs,
  onChangeConfig,
  onApplyShift,
  onResetShift,
}: ShifterPanelProps) {
  const pendingOffsetMs = useMemo(
    () => shiftConfigToMs(shiftConfig),
    [shiftConfig]
  );

  const validation = useMemo(
    () => validateShift(blocks, pendingOffsetMs),
    [blocks, pendingOffsetMs]
  );

  const previewSamples = useMemo(() => {
    const active = blocks.filter((b) => !b.isDeleted);
    if (active.length <= 4) return active;
    return [active[0], active[1], active[2], active[active.length - 1]];
  }, [blocks]);

  const activeCount = useMemo(
    () => blocks.filter((b) => !b.isDeleted).length,
    [blocks]
  );

  const updateField = (
    field: 'hours' | 'minutes' | 'seconds' | 'milliseconds',
    rawValue: string,
    max: number
  ) => {
    const parsed = rawValue === '' ? 0 : Math.floor(Number(rawValue));
    const safe = Number.isNaN(parsed) ? 0 : Math.min(max, Math.max(0, parsed));
    onChangeConfig({
      ...shiftConfig,
      [field]: safe,
    });
  };

  const handlePreset = (deltaMs: number) => {
    const nextOffset = pendingOffsetMs + deltaMs;
    onChangeConfig(msToShiftConfig(nextOffset));
  };

  const handleClampSafe = () => {
    const safeOffset = -validation.maxBackwardShiftMs;
    onChangeConfig(msToShiftConfig(safeOffset));
  };

  const isSameAsApplied = pendingOffsetMs === appliedShiftMs;

  return (
    <section
      id="shifter"
      aria-label="Penggeser waktu subtitle"
      className="rounded-xl border border-slate-800 bg-[#111827] p-5 sm:p-6"
    >
      <div className="flex flex-col gap-3 border-b border-slate-800 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-slate-100">
            Penggeser Waktu (Time Shifter)
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Geser seluruh timestamp awal dan akhir secara seragam tanpa mengubah
            urutan atau durasi relatif antar dialog.
          </p>
        </div>

        <div className="shrink-0 text-xs text-slate-400">
          Status saat ini:{' '}
          <span
            className={`font-mono font-semibold tabular-nums ${
              appliedShiftMs === 0 ? 'text-slate-300' : 'text-blue-400'
            }`}
          >
            {appliedShiftMs === 0
              ? 'Tidak digeser'
              : formatSignedOffset(appliedShiftMs)}
          </span>
        </div>
      </div>

      <div className="mt-5 grid gap-6 lg:grid-cols-12">
        {/* Left column: Shift Controls */}
        <div className="lg:col-span-6">
          <div>
            <span className="text-xs font-medium text-slate-300">
              Arah pergeseran
            </span>
            <div
              role="group"
              aria-label="Arah pergeseran waktu"
              className="mt-2 grid grid-cols-2 gap-2 rounded-lg border border-slate-800 bg-[#0B1120] p-1"
            >
              <button
                type="button"
                onClick={() =>
                  onChangeConfig({ ...shiftConfig, direction: 'backward' })
                }
                className={`min-h-[42px] cursor-pointer rounded-md px-3 py-2 text-center transition-colors ${
                  shiftConfig.direction === 'backward'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className="block text-sm font-semibold">Majukan (-)</span>
                <span
                  className={`block text-[11px] ${
                    shiftConfig.direction === 'backward'
                      ? 'text-blue-100'
                      : 'text-slate-500'
                  }`}
                >
                  Muncul lebih awal
                </span>
              </button>
              <button
                type="button"
                onClick={() =>
                  onChangeConfig({ ...shiftConfig, direction: 'forward' })
                }
                className={`min-h-[42px] cursor-pointer rounded-md px-3 py-2 text-center transition-colors ${
                  shiftConfig.direction === 'forward'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span className="block text-sm font-semibold">Mundurkan (+)</span>
                <span
                  className={`block text-[11px] ${
                    shiftConfig.direction === 'forward'
                      ? 'text-blue-100'
                      : 'text-slate-500'
                  }`}
                >
                  Muncul lebih lambat
                </span>
              </button>
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div>
              <label
                htmlFor="shift-hours"
                className="block text-xs font-medium text-slate-400"
              >
                Jam
              </label>
              <input
                id="shift-hours"
                type="number"
                min={0}
                max={99}
                inputMode="numeric"
                value={shiftConfig.hours}
                onChange={(e) => updateField('hours', e.target.value, 99)}
                className="mt-1.5 min-h-[44px] w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-center font-mono text-base tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="shift-minutes"
                className="block text-xs font-medium text-slate-400"
              >
                Menit
              </label>
              <input
                id="shift-minutes"
                type="number"
                min={0}
                max={59}
                inputMode="numeric"
                value={shiftConfig.minutes}
                onChange={(e) => updateField('minutes', e.target.value, 59)}
                className="mt-1.5 min-h-[44px] w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-center font-mono text-base tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="shift-seconds"
                className="block text-xs font-medium text-slate-400"
              >
                Detik
              </label>
              <input
                id="shift-seconds"
                type="number"
                min={0}
                max={59}
                inputMode="numeric"
                value={shiftConfig.seconds}
                onChange={(e) => updateField('seconds', e.target.value, 59)}
                className="mt-1.5 min-h-[44px] w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-center font-mono text-base tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="shift-ms"
                className="block text-xs font-medium text-slate-400"
              >
                Milidetik
              </label>
              <input
                id="shift-ms"
                type="number"
                min={0}
                max={999}
                inputMode="numeric"
                value={shiftConfig.milliseconds}
                onChange={(e) => updateField('milliseconds', e.target.value, 999)}
                className="mt-1.5 min-h-[44px] w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-center font-mono text-base tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">Penyesuaian cepat:</span>
            {QUICK_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => handlePreset(preset.deltaMs)}
                className="min-h-[34px] cursor-pointer rounded-md border border-slate-700/80 bg-slate-800/50 px-2.5 py-1 font-mono text-xs tabular-nums text-slate-300 transition-colors hover:border-blue-500/50 hover:text-blue-300"
              >
                {preset.label}
              </button>
            ))}
          </div>

          {validation.hasNegativeTimestamp && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-3 rounded-lg border border-amber-500/35 bg-amber-950/25 p-3.5 text-xs text-amber-200"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-amber-400"
                aria-hidden="true"
              />
              <div className="flex-1">
                <p className="font-semibold">
                  Pergeseran menghasilkan timestamp negatif
                </p>
                <p className="mt-1 leading-relaxed text-amber-200/85">
                  {validation.negativeCount} blok (termasuk blok{' '}
                  <span className="font-mono">
                    #{validation.earliestBlockRawIndex}
                  </span>
                  ) akan turun di bawah <span className="font-mono">00:00:00,000</span>.
                  Batas aman maksimum memajukan adalah{' '}
                  <span className="font-mono font-semibold">
                    -{formatMsToTimestamp(validation.maxBackwardShiftMs)}
                  </span>
                  .
                </p>
                <button
                  type="button"
                  onClick={handleClampSafe}
                  className="mt-2 cursor-pointer font-semibold text-amber-300 underline underline-offset-2 hover:text-amber-100"
                >
                  Sesuaikan ke batas aman
                </button>
              </div>
            </div>
          )}

          <div className="mt-5 flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <button
              type="button"
              disabled={
                activeCount === 0 ||
                validation.hasNegativeTimestamp ||
                isSameAsApplied
              }
              onClick={() => onApplyShift(pendingOffsetMs)}
              className="inline-flex min-h-[44px] flex-1 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
            >
              <Clock className="h-4 w-4" aria-hidden="true" />
              <span>
                {isSameAsApplied && appliedShiftMs !== 0
                  ? 'Pergeseran Sudah Aktif'
                  : pendingOffsetMs === 0
                    ? 'Terapkan (00:00:00,000)'
                    : `Terapkan Pergeseran (${formatSignedOffset(pendingOffsetMs)})`}
              </span>
            </button>

            <button
              type="button"
              disabled={pendingOffsetMs === 0 && appliedShiftMs === 0}
              onClick={onResetShift}
              className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/50 px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>Reset ke 0</span>
            </button>
          </div>
        </div>

        {/* Right column: Before / After Timestamp Preview */}
        <div className="flex flex-col lg:col-span-6">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-100">
              Preview sebelum dan sesudah
            </span>
            <span className="font-mono text-xs tabular-nums text-blue-400">
              Delta: {formatSignedOffset(pendingOffsetMs)}
            </span>
          </div>

          <div className="mt-2.5 flex-1 overflow-hidden rounded-lg border border-slate-800 bg-[#0B1120]/70">
            {previewSamples.length === 0 ? (
              <div className="flex h-full min-h-[220px] items-center justify-center px-6 py-10 text-center text-xs text-slate-500">
                Tidak ada blok aktif untuk ditampilkan pada preview.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80">
                {previewSamples.map((block, index) => {
                  const newStartMs = block.baseStartMs + pendingOffsetMs;
                  const newEndMs = block.baseEndMs + pendingOffsetMs;
                  const isNegative = newStartMs < 0;
                  const showDividerHint =
                    blocks.filter((b) => !b.isDeleted).length > 4 && index === 3;

                  return (
                    <div key={block.id} className="px-4 py-3">
                      {showDividerHint && (
                        <p className="mb-2 text-[11px] text-slate-500">
                          Blok terakhir dalam file aktif
                        </p>
                      )}
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-mono text-xs font-semibold tabular-nums text-slate-300">
                          #{block.rawIndex}
                        </span>
                        <span className="truncate text-xs text-slate-500">
                          {block.text.split('\n')[0]}
                        </span>
                      </div>

                      <div className="mt-1.5 flex flex-col gap-1 font-mono text-xs tabular-nums sm:flex-row sm:items-center sm:gap-2">
                        <span className="text-slate-400">
                          {formatMsToTimestamp(block.baseStartMs)} --&gt;{' '}
                          {formatMsToTimestamp(block.baseEndMs)}
                        </span>
                        <ArrowRight
                          className="hidden h-3 w-3 shrink-0 text-slate-600 sm:inline"
                          aria-hidden="true"
                        />
                        <span
                          className={
                            isNegative
                              ? 'font-semibold text-amber-400'
                              : pendingOffsetMs !== 0
                                ? 'font-semibold text-blue-400'
                                : 'text-slate-300'
                          }
                        >
                          {isNegative
                            ? `Negatif (${formatSignedOffset(newStartMs)})`
                            : `${formatMsToTimestamp(newStartMs)} --> ${formatMsToTimestamp(newEndMs)}`}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <p className="mt-2.5 text-xs text-slate-500">
            Nilai default adalah 00:00:00,000. Timestamp asli tidak akan berubah hingga
            Anda menekan tombol &ldquo;Terapkan Pergeseran&rdquo;.
          </p>
        </div>
      </div>
    </section>
  );
}
