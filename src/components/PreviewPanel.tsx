import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { FilterTab, SubtitleBlock } from '../types/srt';
import {
  formatDurationShort,
  formatMsToTimestamp,
  formatSignedOffset,
  getEffectiveTimes,
  parseTimestampToMs,
} from '../utils/srtParser';

interface PreviewPanelProps {
  blocks: SubtitleBlock[];
  appliedShiftMs: number;
  canUndo: boolean;
  hasAnyChanges: boolean;
  onUndo: () => void;
  onResetAll: () => void;
  onReprocess: () => void;
  onDeleteBlock: (id: string) => void;
  onRestoreBlock: (id: string) => void;
  onEditBlock: (
    id: string,
    payload: { startMs: number; endMs: number; text: string }
  ) => void;
}

const PAGE_SIZE = 50;

interface EditDraft {
  id: string;
  startTime: string;
  endTime: string;
  text: string;
  error: string | null;
}

export function PreviewPanel({
  blocks,
  appliedShiftMs,
  canUndo,
  hasAnyChanges,
  onUndo,
  onResetAll,
  onReprocess,
  onDeleteBlock,
  onRestoreBlock,
  onEditBlock,
}: PreviewPanelProps) {
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const stats = useMemo(() => {
    const initial = blocks.length;
    const deleted = blocks.filter((b) => b.isDeleted).length;
    const active = initial - deleted;
    const edited = blocks.filter((b) => b.isEdited).length;
    const shifted = appliedShiftMs !== 0 ? active : 0;
    return { initial, deleted, active, edited, shifted };
  }, [blocks, appliedShiftMs]);

  // Compute sequential export numbers (1..N) for active blocks
  const renumberedMap = useMemo(() => {
    const map = new Map<string, number>();
    let seq = 1;
    for (const block of blocks) {
      if (!block.isDeleted) {
        map.set(block.id, seq);
        seq += 1;
      }
    }
    return map;
  }, [blocks]);

  const filteredBlocks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    return blocks.filter((block) => {
      if (filterTab === 'active' && block.isDeleted) return false;
      if (filterTab === 'deleted' && !block.isDeleted) return false;
      if (filterTab === 'shifted' && (block.isDeleted || appliedShiftMs === 0)) {
        return false;
      }
      if (filterTab === 'edited' && !block.isEdited) return false;

      if (!q) return true;
      const { startTime, endTime } = getEffectiveTimes(block, appliedShiftMs);
      return (
        block.text.toLowerCase().includes(q) ||
        startTime.toLowerCase().includes(q) ||
        endTime.toLowerCase().includes(q) ||
        String(block.rawIndex).includes(q) ||
        block.matchedKeywords.some((k) => k.toLowerCase().includes(q))
      );
    });
  }, [blocks, filterTab, searchQuery, appliedShiftMs]);

  const totalPages = Math.max(1, Math.ceil(filteredBlocks.length / PAGE_SIZE));

  // Keep current page within bounds when filters change
  useEffect(() => {
    setCurrentPage((prev) => Math.min(prev, totalPages));
  }, [totalPages]);

  const paginatedBlocks = useMemo(() => {
    const startIdx = (currentPage - 1) * PAGE_SIZE;
    return filteredBlocks.slice(startIdx, startIdx + PAGE_SIZE);
  }, [filteredBlocks, currentPage]);

  const startEdit = (block: SubtitleBlock) => {
    const { startTime, endTime } = getEffectiveTimes(block, appliedShiftMs);
    setEditDraft({
      id: block.id,
      startTime,
      endTime,
      text: block.text,
      error: null,
    });
  };

  const handleSaveEdit = () => {
    if (!editDraft) return;
    const startMs = parseTimestampToMs(editDraft.startTime);
    const endMs = parseTimestampToMs(editDraft.endTime);

    if (startMs === null || endMs === null) {
      setEditDraft({
        ...editDraft,
        error: 'Gunakan format timestamp yang benar: HH:MM:SS,mmm',
      });
      return;
    }

    if (endMs < startMs) {
      setEditDraft({
        ...editDraft,
        error: 'Waktu selesai tidak boleh lebih awal dari waktu mulai.',
      });
      return;
    }

    if (!editDraft.text.trim()) {
      setEditDraft({
        ...editDraft,
        error: 'Teks subtitle tidak boleh kosong. Gunakan tombol Hapus untuk membuang blok.',
      });
      return;
    }

    onEditBlock(editDraft.id, {
      startMs,
      endMs,
      text: editDraft.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
    });
    setEditDraft(null);
  };

  const renderStatusLabel = (block: SubtitleBlock) => {
    if (block.isDeleted) {
      return (
        <div>
          <span className="font-medium text-rose-400">Dihapus</span>
          {block.deleteReason === 'cleaner' && block.matchedKeywords.length > 0 && (
            <p className="mt-0.5 text-[11px] text-rose-300/75">
              {block.matchedKeywords.slice(0, 2).join(', ')}
              {block.matchedKeywords.length > 2
                ? ` +${block.matchedKeywords.length - 2}`
                : ''}
            </p>
          )}
          {block.deleteReason === 'manual' && (
            <p className="mt-0.5 text-[11px] text-slate-500">Manual</p>
          )}
        </div>
      );
    }

    const tags: string[] = [];
    if (appliedShiftMs !== 0) tags.push('Digeser');
    if (block.isEdited) tags.push('Diedit');

    if (tags.length === 0) {
      return <span className="text-slate-400">Asli</span>;
    }

    return (
      <span className={appliedShiftMs !== 0 ? 'font-medium text-blue-400' : 'font-medium text-amber-300'}>
        {tags.join(' · ')}
      </span>
    );
  };

  const filterOptions: Array<{ id: FilterTab; label: string; count: number }> = [
    { id: 'all', label: 'Semua', count: stats.initial },
    { id: 'active', label: 'Tersisa', count: stats.active },
    { id: 'deleted', label: 'Dihapus', count: stats.deleted },
    { id: 'shifted', label: 'Digeser', count: stats.shifted },
  ];

  if (stats.edited > 0) {
    filterOptions.push({ id: 'edited', label: 'Diedit', count: stats.edited });
  }

  return (
    <section
      id="preview"
      aria-label="Preview dan edit daftar subtitle"
      className="rounded-xl border border-slate-800 bg-[#111827] overflow-hidden"
    >
      {/* Header & Summary Statistics */}
      <div className="border-b border-slate-800 p-5 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-slate-100">
              Preview &amp; Edit Subtitle
            </h2>
            <p className="mt-1 text-sm text-slate-400">
              Periksa perbedaan sebelum dan sesudah pembersihan atau pergeseran waktu.
              Nomor urut akan disusun ulang mulai dari 1 saat diunduh.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={!canUndo}
              onClick={onUndo}
              className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Batalkan</span>
            </button>

            <button
              type="button"
              disabled={!hasAnyChanges}
              onClick={onReprocess}
              className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Proses Ulang</span>
            </button>

            {confirmReset ? (
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2 py-1">
                <span className="text-xs text-rose-200">Reset semua?</span>
                <button
                  type="button"
                  onClick={() => {
                    onResetAll();
                    setConfirmReset(false);
                    setEditDraft(null);
                  }}
                  className="cursor-pointer rounded bg-rose-600 px-2 py-1 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  Ya
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="cursor-pointer rounded px-2 py-1 text-xs text-slate-300 hover:bg-slate-800"
                >
                  Batal
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={!hasAnyChanges}
                onClick={() => setConfirmReset(true)}
                className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-rose-500/40 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Kembalikan Awal</span>
              </button>
            )}
          </div>
        </div>

        {/* Clean 4-column summary strip (no nested boxes) */}
        <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-slate-800 pt-5 sm:grid-cols-4">
          <div>
            <dt className="text-xs text-slate-400">Blok awal</dt>
            <dd className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-100">
              {stats.initial.toLocaleString('id-ID')}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-slate-400">Blok dihapus</dt>
            <dd
              className={`mt-1 font-mono text-2xl font-semibold tabular-nums ${
                stats.deleted > 0 ? 'text-rose-400' : 'text-slate-100'
              }`}
            >
              {stats.deleted.toLocaleString('id-ID')}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-slate-400">Blok tersisa</dt>
            <dd className="mt-1 font-mono text-2xl font-semibold tabular-nums text-emerald-400">
              {stats.active.toLocaleString('id-ID')}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-slate-400">Pergeseran waktu</dt>
            <dd
              className={`mt-1 font-mono text-lg font-semibold tabular-nums sm:text-xl ${
                appliedShiftMs !== 0 ? 'text-blue-400' : 'text-slate-400'
              }`}
            >
              {appliedShiftMs === 0
                ? '00:00:00,000'
                : formatSignedOffset(appliedShiftMs)}
            </dd>
          </div>
        </dl>

        {/* Filter tabs & search */}
        <div className="mt-5 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div
            role="tablist"
            aria-label="Filter status subtitle"
            className="flex items-center gap-1 overflow-x-auto rounded-lg border border-slate-800 bg-[#0B1120] p-1"
          >
            {filterOptions.map((opt) => {
              const isSelected = filterTab === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => {
                    setFilterTab(opt.id);
                    setCurrentPage(1);
                  }}
                  className={`min-h-[34px] cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    isSelected
                      ? 'bg-blue-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}{' '}
                  <span
                    className={`ml-1 font-mono tabular-nums ${
                      isSelected ? 'text-blue-100' : 'text-slate-500'
                    }`}
                  >
                    {opt.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="relative w-full md:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-500"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCurrentPage(1);
              }}
              placeholder="Cari teks, waktu, atau nomor..."
              aria-label="Cari subtitle"
              className="min-h-[40px] w-full rounded-lg border border-slate-700 bg-[#0B1120] py-2 pr-3 pl-9 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>
      </div>

      {/* Desktop Table */}
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-slate-800 bg-[#0B1120]/60 text-xs font-medium text-slate-400">
              <th className="w-20 px-4 py-3 text-right">No.</th>
              <th className="w-36 px-4 py-3">Waktu Mulai</th>
              <th className="w-36 px-4 py-3">Waktu Selesai</th>
              <th className="px-4 py-3">Isi Subtitle</th>
              <th className="w-32 px-4 py-3">Status</th>
              <th className="w-28 px-4 py-3 text-right">Aksi</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {paginatedBlocks.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-6 py-12 text-center text-sm text-slate-500"
                >
                  Tidak ada blok subtitle yang cocok dengan filter atau pencarian saat
                  ini.
                </td>
              </tr>
            ) : (
              paginatedBlocks.map((block) => {
                const isEditingThis = editDraft?.id === block.id;
                const { startMs, endMs, startTime, endTime } = getEffectiveTimes(
                  block,
                  appliedShiftMs
                );
                const newSeq = renumberedMap.get(block.id);
                const showRawDiff =
                  appliedShiftMs !== 0 || block.baseStartMs !== block.rawStartMs;
                const showRawEndDiff =
                  appliedShiftMs !== 0 || block.baseEndMs !== block.rawEndMs;

                if (isEditingThis && editDraft) {
                  return (
                    <tr key={block.id} className="bg-blue-950/15">
                      <td className="px-4 py-3 text-right align-top font-mono text-xs tabular-nums text-slate-300">
                        #{block.rawIndex}
                      </td>
                      <td className="px-4 py-3 align-top">
                        <input
                          type="text"
                          value={editDraft.startTime}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              startTime: e.target.value,
                              error: null,
                            })
                          }
                          aria-label="Edit waktu mulai"
                          className="w-full rounded border border-slate-600 bg-[#0B1120] px-2 py-1.5 font-mono text-xs tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
                        />
                      </td>
                      <td className="px-4 py-3 align-top">
                        <input
                          type="text"
                          value={editDraft.endTime}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              endTime: e.target.value,
                              error: null,
                            })
                          }
                          aria-label="Edit waktu selesai"
                          className="w-full rounded border border-slate-600 bg-[#0B1120] px-2 py-1.5 font-mono text-xs tabular-nums text-slate-100 focus:border-blue-500 focus:outline-none"
                        />
                      </td>
                      <td className="px-4 py-3 align-top" colSpan={2}>
                        <textarea
                          rows={3}
                          value={editDraft.text}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              text: e.target.value,
                              error: null,
                            })
                          }
                          aria-label="Edit isi subtitle"
                          className="w-full resize-y rounded border border-slate-600 bg-[#0B1120] px-2.5 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                        />
                        {editDraft.error && (
                          <p className="mt-1 text-xs text-rose-400">
                            {editDraft.error}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right align-top">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={handleSaveEdit}
                            aria-label="Simpan edit blok"
                            className="cursor-pointer rounded-md bg-blue-600 p-2 text-white hover:bg-blue-500"
                          >
                            <Check className="h-4 w-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditDraft(null)}
                            aria-label="Batal edit blok"
                            className="cursor-pointer rounded-md border border-slate-700 p-2 text-slate-300 hover:bg-slate-800"
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                }

                return (
                  <tr
                    key={block.id}
                    className={`transition-colors ${
                      block.isDeleted
                        ? 'bg-rose-950/12 text-slate-500'
                        : 'hover:bg-slate-800/30'
                    }`}
                  >
                    <td className="px-4 py-3 text-right align-top font-mono text-xs tabular-nums">
                      {block.isDeleted ? (
                        <span className="text-slate-500 line-through">
                          {block.rawIndex}
                        </span>
                      ) : (
                        <>
                          <span className="font-semibold text-slate-200">
                            {newSeq}
                          </span>
                          {newSeq !== block.rawIndex && (
                            <span className="block text-[11px] text-slate-500">
                              asal #{block.rawIndex}
                            </span>
                          )}
                        </>
                      )}
                    </td>

                    <td className="px-4 py-3 align-top font-mono text-xs tabular-nums">
                      <span
                        className={
                          block.isDeleted
                            ? 'text-slate-500 line-through'
                            : appliedShiftMs !== 0
                              ? 'font-medium text-blue-300'
                              : 'text-slate-200'
                        }
                      >
                        {startTime}
                      </span>
                      {showRawDiff && !block.isDeleted && (
                        <span className="mt-0.5 block text-[11px] text-slate-500 line-through">
                          {formatMsToTimestamp(block.rawStartMs)}
                        </span>
                      )}
                    </td>

                    <td className="px-4 py-3 align-top font-mono text-xs tabular-nums">
                      <span
                        className={
                          block.isDeleted
                            ? 'text-slate-500 line-through'
                            : appliedShiftMs !== 0
                              ? 'font-medium text-blue-300'
                              : 'text-slate-200'
                        }
                      >
                        {endTime}
                      </span>
                      {showRawEndDiff && !block.isDeleted && (
                        <span className="mt-0.5 block text-[11px] text-slate-500 line-through">
                          {formatMsToTimestamp(block.rawEndMs)}
                        </span>
                      )}
                    </td>

                    <td className="px-4 py-3 align-top">
                      <p
                        className={`whitespace-pre-wrap break-words leading-relaxed ${
                          block.isDeleted
                            ? 'text-slate-500 line-through'
                            : 'text-slate-100'
                        }`}
                      >
                        {block.text}
                      </p>
                      {!block.isDeleted && (
                        <p className="mt-1 font-mono text-[11px] tabular-nums text-slate-500">
                          Durasi {formatDurationShort(endMs - startMs)}
                        </p>
                      )}
                    </td>

                    <td className="px-4 py-3 align-top text-xs">
                      {renderStatusLabel(block)}
                    </td>

                    <td className="px-4 py-3 text-right align-top">
                      <div className="inline-flex items-center justify-end gap-1">
                        {block.isDeleted ? (
                          <button
                            type="button"
                            onClick={() => onRestoreBlock(block.id)}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-blue-400 transition-colors hover:bg-blue-500/10"
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Pulihkan</span>
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => startEdit(block)}
                              aria-label={`Edit blok #${block.rawIndex}`}
                              className="cursor-pointer rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-blue-400"
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteBlock(block.id)}
                              aria-label={`Hapus blok #${block.rawIndex}`}
                              className="cursor-pointer rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-800 hover:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Mobile Stacked Cards (Android-friendly touch targets) */}
      <div className="divide-y divide-slate-800/80 md:hidden">
        {paginatedBlocks.length === 0 ? (
          <p className="px-4 py-10 text-center text-sm text-slate-500">
            Tidak ada blok subtitle yang cocok dengan filter atau pencarian saat ini.
          </p>
        ) : (
          paginatedBlocks.map((block) => {
            const isEditingThis = editDraft?.id === block.id;
            const { startTime, endTime } = getEffectiveTimes(block, appliedShiftMs);
            const newSeq = renumberedMap.get(block.id);

            if (isEditingThis && editDraft) {
              return (
                <div key={block.id} className="space-y-3 bg-blue-950/15 p-4">
                  <div className="flex items-center justify-between text-xs text-slate-300">
                    <span className="font-mono font-semibold">
                      Edit Blok #{block.rawIndex}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[11px] text-slate-400">
                        Waktu Mulai
                      </label>
                      <input
                        type="text"
                        value={editDraft.startTime}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            startTime: e.target.value,
                            error: null,
                          })
                        }
                        className="mt-1 min-h-[40px] w-full rounded border border-slate-600 bg-[#0B1120] px-2.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-slate-400">
                        Waktu Selesai
                      </label>
                      <input
                        type="text"
                        value={editDraft.endTime}
                        onChange={(e) =>
                          setEditDraft({
                            ...editDraft,
                            endTime: e.target.value,
                            error: null,
                          })
                        }
                        className="mt-1 min-h-[40px] w-full rounded border border-slate-600 bg-[#0B1120] px-2.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-400">
                      Isi Subtitle
                    </label>
                    <textarea
                      rows={3}
                      value={editDraft.text}
                      onChange={(e) =>
                        setEditDraft({
                          ...editDraft,
                          text: e.target.value,
                          error: null,
                        })
                      }
                      className="mt-1 w-full rounded border border-slate-600 bg-[#0B1120] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                  {editDraft.error && (
                    <p className="text-xs text-rose-400">{editDraft.error}</p>
                  )}
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={handleSaveEdit}
                      className="inline-flex min-h-[42px] flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-3 text-sm font-semibold text-white"
                    >
                      <Check className="h-4 w-4" aria-hidden="true" />
                      <span>Simpan</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditDraft(null)}
                      className="inline-flex min-h-[42px] cursor-pointer items-center justify-center rounded-lg border border-slate-700 px-4 text-sm text-slate-300"
                    >
                      Batal
                    </button>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={block.id}
                className={`p-4 ${block.isDeleted ? 'bg-rose-950/12' : ''}`}
              >
                <div className="flex items-start justify-between gap-2 text-xs">
                  <div className="font-mono tabular-nums">
                    <span
                      className={
                        block.isDeleted
                          ? 'text-slate-500 line-through'
                          : 'font-semibold text-slate-200'
                      }
                    >
                      {block.isDeleted ? `#${block.rawIndex}` : `#${newSeq}`}
                    </span>
                    {!block.isDeleted && newSeq !== block.rawIndex && (
                      <span className="ml-1.5 text-slate-500">
                        (asal #{block.rawIndex})
                      </span>
                    )}
                  </div>
                  {renderStatusLabel(block)}
                </div>

                <p
                  className={`mt-1.5 font-mono text-xs tabular-nums ${
                    block.isDeleted
                      ? 'text-slate-500 line-through'
                      : appliedShiftMs !== 0
                        ? 'text-blue-300'
                        : 'text-slate-400'
                  }`}
                >
                  {startTime} --&gt; {endTime}
                </p>

                <p
                  className={`mt-2 whitespace-pre-wrap break-words text-sm leading-relaxed ${
                    block.isDeleted
                      ? 'text-slate-500 line-through'
                      : 'text-slate-100'
                  }`}
                >
                  {block.text}
                </p>

                <div className="mt-3 flex items-center justify-end gap-2">
                  {block.isDeleted ? (
                    <button
                      type="button"
                      onClick={() => onRestoreBlock(block.id)}
                      className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-1.5 text-xs font-medium text-blue-300"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Pulihkan</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => startEdit(block)}
                        className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/50 px-3 py-1.5 text-xs font-medium text-slate-200"
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Edit</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteBlock(block.id)}
                        className="inline-flex min-h-[38px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/50 px-3 py-1.5 text-xs font-medium text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Hapus</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex flex-col items-center justify-between gap-3 border-t border-slate-800 px-5 py-3.5 text-xs text-slate-400 sm:flex-row">
          <p className="font-mono tabular-nums">
            Menampilkan {(currentPage - 1) * PAGE_SIZE + 1}–
            {Math.min(currentPage * PAGE_SIZE, filteredBlocks.length)} dari{' '}
            {filteredBlocks.length} blok
          </p>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Sebelumnya</span>
            </button>
            <span className="px-2 font-mono tabular-nums text-slate-300">
              {currentPage} / {totalPages}
            </span>
            <button
              type="button"
              disabled={currentPage >= totalPages}
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex min-h-[36px] cursor-pointer items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/60 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>Berikutnya</span>
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
