import { useMemo, useState } from 'react';
import {
  Check,
  Pencil,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import type { MatchMode, SubtitleBlock } from '../types/srt';
import {
  parseKeywordInput,
  scanSubtitleBlocks,
  splitTextWithHighlights,
} from '../utils/srtCleaner';
import { getEffectiveTimes } from '../utils/srtParser';

interface CleanerPanelProps {
  blocks: SubtitleBlock[];
  appliedShiftMs: number;
  keywords: string[];
  matchMode: MatchMode;
  cleanerRemovedCount: number;
  onChangeKeywords: (keywords: string[]) => void;
  onResetKeywords: () => void;
  onChangeMatchMode: (mode: MatchMode) => void;
  onConfirmClean: (targetsById: Map<string, string[]>) => void;
}

export function CleanerPanel({
  blocks,
  appliedShiftMs,
  keywords,
  matchMode,
  cleanerRemovedCount,
  onChangeKeywords,
  onResetKeywords,
  onChangeMatchMode,
  onConfirmClean,
}: CleanerPanelProps) {
  const [newKeywordInput, setNewKeywordInput] = useState('');
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [excludedIds, setExcludedIds] = useState<Set<string>>(new Set());

  const activeBlockCount = useMemo(
    () => blocks.filter((b) => !b.isDeleted).length,
    [blocks]
  );

  // Live scan across active (non-deleted) subtitle blocks
  const scanMatches = useMemo(
    () => scanSubtitleBlocks(blocks, keywords, matchMode),
    [blocks, keywords, matchMode]
  );

  const blockMap = useMemo(() => {
    const map = new Map<string, SubtitleBlock>();
    for (const block of blocks) {
      map.set(block.id, block);
    }
    return map;
  }, [blocks]);

  // Only count matched blocks that are currently checked for removal
  const selectedMatches = useMemo(
    () => scanMatches.filter((m) => !excludedIds.has(m.blockId)),
    [scanMatches, excludedIds]
  );

  const handleAddKeywords = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseKeywordInput(newKeywordInput);
    if (parsed.length === 0) return;

    const existingLower = new Set(keywords.map((k) => k.toLowerCase()));
    const merged = [...keywords];

    for (const term of parsed) {
      if (!existingLower.has(term.toLowerCase())) {
        merged.push(term);
        existingLower.add(term.toLowerCase());
      }
    }

    onChangeKeywords(merged);
    setNewKeywordInput('');
  };

  const handleStartEdit = (idx: number) => {
    setEditingIndex(idx);
    setEditingValue(keywords[idx]);
  };

  const handleSaveEdit = () => {
    if (editingIndex === null) return;
    const trimmed = editingValue.trim().replace(/\s+/g, ' ');
    if (!trimmed) {
      handleCancelEdit();
      return;
    }

    const isDuplicate = keywords.some(
      (k, idx) => idx !== editingIndex && k.toLowerCase() === trimmed.toLowerCase()
    );
    if (isDuplicate) {
      handleCancelEdit();
      return;
    }

    const next = keywords.map((k, idx) => (idx === editingIndex ? trimmed : k));
    onChangeKeywords(next);
    setEditingIndex(null);
    setEditingValue('');
  };

  const handleCancelEdit = () => {
    setEditingIndex(null);
    setEditingValue('');
  };

  const handleDeleteKeyword = (idx: number) => {
    onChangeKeywords(keywords.filter((_, i) => i !== idx));
  };

  const handleToggleBlock = (blockId: string) => {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) {
        next.delete(blockId);
      } else {
        next.add(blockId);
      }
      return next;
    });
  };

  const handleSelectAll = () => {
    setExcludedIds(new Set());
  };

  const handleDeselectAll = () => {
    setExcludedIds(new Set(scanMatches.map((m) => m.blockId)));
  };

  const handleConfirm = () => {
    if (selectedMatches.length === 0) return;
    const targetsById = new Map<string, string[]>();
    for (const match of selectedMatches) {
      targetsById.set(match.blockId, match.matchedKeywords);
    }
    onConfirmClean(targetsById);
    setExcludedIds(new Set());
  };

  return (
    <section
      id="cleaner"
      aria-label="Pembersih iklan judol subtitle"
      className="rounded-xl border border-slate-800 bg-[#111827] p-5 sm:p-6"
    >
      <div className="flex flex-col gap-3 border-b border-slate-800 pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold tracking-tight text-slate-100">
            Pembersih Iklan Subtitle
          </h2>
          <p className="mt-1 text-sm text-slate-400">
            Jika salah satu kata kunci ditemukan di baris mana pun, seluruh blok subtitle
            tersebut akan dihapus tanpa mengubah timestamp blok lain.
          </p>
        </div>

        {/* Match mode segmented control */}
        <div
          role="group"
          aria-label="Mode pencocokan kata kunci"
          className="inline-flex shrink-0 items-center self-start rounded-lg border border-slate-800 bg-[#0B1120] p-1"
        >
          <button
            type="button"
            onClick={() => onChangeMatchMode('whole_word')}
            className={`min-h-[34px] cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              matchMode === 'whole_word'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Kata utuh
          </button>
          <button
            type="button"
            onClick={() => onChangeMatchMode('phrase')}
            className={`min-h-[34px] cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
              matchMode === 'phrase'
                ? 'bg-blue-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Frasa tepat
          </button>
        </div>
      </div>

      <div className="mt-5 grid gap-6 lg:grid-cols-12">
        {/* Left column: Keyword list manager */}
        <div className="lg:col-span-5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="keyword-input"
              className="text-xs font-medium text-slate-300"
            >
              Daftar kata kunci ({keywords.length})
            </label>
            <div className="flex items-center gap-3 text-xs">
              <button
                type="button"
                onClick={onResetKeywords}
                className="inline-flex cursor-pointer items-center gap-1 text-slate-400 transition-colors hover:text-blue-400"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>Default</span>
              </button>
              {keywords.length > 0 && (
                <button
                  type="button"
                  onClick={() => onChangeKeywords([])}
                  className="cursor-pointer text-slate-400 transition-colors hover:text-rose-400"
                >
                  Kosongkan
                </button>
              )}
            </div>
          </div>

          <form onSubmit={handleAddKeywords} className="mt-2 flex gap-2">
            <input
              id="keyword-input"
              type="text"
              value={newKeywordInput}
              onChange={(e) => setNewKeywordInput(e.target.value)}
              placeholder="Tambah kata/frasa (pisah koma untuk banyak)"
              className="min-h-[42px] min-w-0 flex-1 rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!newKeywordInput.trim()}
              className="inline-flex min-h-[42px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-800 px-3.5 py-2 text-sm font-medium text-slate-100 transition-colors hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Tambah</span>
            </button>
          </form>

          <p className="mt-2 text-xs text-slate-500">
            {matchMode === 'whole_word'
              ? 'Pencarian tidak membedakan huruf besar/kecil dan hanya mencocokkan kata/frasa utuh.'
              : 'Mendukung frasa lintas baris atau pemisah simbol (seperti link-alternatif) tanpa memotong bagian dalam kata.'}
          </p>

          <div className="mt-3 max-h-64 divide-y divide-slate-800/80 overflow-y-auto rounded-lg border border-slate-800 bg-[#0B1120]/70">
            {keywords.length === 0 ? (
              <p className="px-4 py-6 text-center text-xs text-slate-500">
                Belum ada kata kunci. Tambahkan kata atau klik &ldquo;Default&rdquo;.
              </p>
            ) : (
              keywords.map((keyword, idx) => (
                <div
                  key={`${keyword}-${idx}`}
                  className="flex min-h-[40px] items-center justify-between gap-2 px-3 py-1.5 hover:bg-slate-800/30"
                >
                  {editingIndex === idx ? (
                    <div className="flex flex-1 items-center gap-1.5">
                      <input
                        type="text"
                        autoFocus
                        value={editingValue}
                        onChange={(e) => setEditingValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleSaveEdit();
                          } else if (e.key === 'Escape') {
                            handleCancelEdit();
                          }
                        }}
                        aria-label={`Edit kata kunci ${keyword}`}
                        className="min-w-0 flex-1 rounded border border-blue-500 bg-[#0B1120] px-2 py-1 text-sm text-slate-100 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={handleSaveEdit}
                        aria-label="Simpan perubahan kata kunci"
                        className="cursor-pointer rounded p-1.5 text-emerald-400 hover:bg-emerald-500/10"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={handleCancelEdit}
                        aria-label="Batal edit"
                        className="cursor-pointer rounded p-1.5 text-slate-400 hover:bg-slate-800"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="truncate text-sm text-slate-200">{keyword}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleStartEdit(idx)}
                          aria-label={`Edit kata kunci ${keyword}`}
                          className="cursor-pointer rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-blue-400"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteKeyword(idx)}
                          aria-label={`Hapus kata kunci ${keyword}`}
                          className="cursor-pointer rounded p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        {/* Right column: Live detection preview before confirmation */}
        <div className="flex flex-col lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-slate-300">
              <span className="font-semibold text-slate-100">
                Preview blok yang akan dihapus
              </span>
              <span className="mx-2 text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="font-mono tabular-nums text-rose-400">
                {scanMatches.length} terdeteksi
              </span>
              <span className="mx-2 text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="font-mono tabular-nums text-slate-400">
                dari {activeBlockCount} blok aktif
              </span>
            </div>

            {scanMatches.length > 0 && (
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  className="cursor-pointer text-blue-400 hover:underline"
                >
                  Pilih semua
                </button>
                <button
                  type="button"
                  onClick={handleDeselectAll}
                  className="cursor-pointer text-slate-400 hover:text-slate-200 hover:underline"
                >
                  Batal pilih
                </button>
              </div>
            )}
          </div>

          <div className="mt-2.5 flex-1 overflow-hidden rounded-lg border border-slate-800 bg-[#0B1120]/70">
            {scanMatches.length === 0 ? (
              <div className="flex h-full min-h-[240px] flex-col items-center justify-center px-6 py-10 text-center">
                <ShieldAlert
                  className="h-8 w-8 text-slate-600"
                  aria-hidden="true"
                />
                <p className="mt-3 text-sm font-medium text-slate-300">
                  {cleanerRemovedCount > 0
                    ? 'Tidak ada iklan tambahan yang terdeteksi'
                    : 'Tidak ada blok yang cocok dengan daftar kata kunci'}
                </p>
                <p className="mt-1 max-w-sm text-xs text-slate-500">
                  {cleanerRemovedCount > 0
                    ? `${cleanerRemovedCount} blok iklan sudah dihapus sebelumnya. Anda dapat menambah kata kunci lain atau memulihkan blok dari tabel Preview.`
                    : 'Coba tambahkan kata kunci baru atau ubah mode pencocokan jika masih ada iklan yang terlewat.'}
                </p>
              </div>
            ) : (
              <div className="max-h-[310px] divide-y divide-slate-800/80 overflow-y-auto">
                {scanMatches.map((match) => {
                  const block = blockMap.get(match.blockId);
                  if (!block) return null;

                  const isChecked = !excludedIds.has(match.blockId);
                  const { startTime, endTime } = getEffectiveTimes(
                    block,
                    appliedShiftMs
                  );
                  const segments = splitTextWithHighlights(
                    block.text,
                    match.matchedKeywords,
                    matchMode
                  );

                  return (
                    <label
                      key={match.blockId}
                      className={`flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors ${
                        isChecked
                          ? 'bg-rose-950/15 hover:bg-rose-950/25'
                          : 'bg-transparent opacity-60 hover:opacity-90'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => handleToggleBlock(match.blockId)}
                        className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-blue-500"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                          <span className="font-mono font-semibold tabular-nums text-slate-200">
                            #{block.rawIndex}
                          </span>
                          <span className="text-slate-600" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono tabular-nums text-slate-400">
                            {startTime} --&gt; {endTime}
                          </span>
                          <span className="text-slate-600" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-rose-300">
                            Cocok: {match.matchedKeywords.join(', ')}
                          </span>
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-200">
                          {segments.map((seg, segIdx) =>
                            seg.isMatch ? (
                              <mark
                                key={segIdx}
                                className="rounded bg-rose-500/25 px-1 py-0.5 font-medium text-rose-200"
                              >
                                {seg.text}
                              </mark>
                            ) : (
                              <span key={segIdx}>{seg.text}</span>
                            )
                          )}
                        </p>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-slate-400">
              {selectedMatches.length > 0 ? (
                <>
                  <span className="font-mono tabular-nums text-slate-200">
                    {selectedMatches.length} blok
                  </span>{' '}
                  dipilih untuk dihapus seluruhnya.
                  {excludedIds.size > 0 && (
                    <span className="text-slate-500">
                      {' '}
                      ({scanMatches.length - selectedMatches.length} dikecualikan)
                    </span>
                  )}
                </>
              ) : cleanerRemovedCount > 0 ? (
                <span>
                  Total telah dibersihkan:{' '}
                  <span className="font-mono tabular-nums text-emerald-400">
                    {cleanerRemovedCount} blok
                  </span>
                </span>
              ) : (
                <span>Tidak ada blok yang dipilih untuk dihapus.</span>
              )}
            </p>

            <button
              type="button"
              disabled={selectedMatches.length === 0}
              onClick={handleConfirm}
              className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-rose-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-400"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
              <span>
                Konfirmasi Pembersihan ({selectedMatches.length} blok)
              </span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
