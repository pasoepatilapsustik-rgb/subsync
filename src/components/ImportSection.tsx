import { useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  FileText,
  FolderOpen,
  Loader2,
  ShieldCheck,
  Upload,
} from 'lucide-react';

interface ImportSectionProps {
  filename: string | null;
  blockCount: number;
  hadBom: boolean;
  lineEnding: '\r\n' | '\n';
  warnings: string[];
  error: string | null;
  isLoading: boolean;
  onFileSelect: (file: File) => void;
  onLoadSample: () => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
}

export function ImportSection({
  filename,
  blockCount,
  hadBom,
  lineEnding,
  warnings,
  error,
  isLoading,
  onFileSelect,
  onLoadSample,
  fileInputRef,
}: ImportSectionProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [showWarnings, setShowWarnings] = useState(false);
  const dragDepthRef = useRef(0);

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      setIsDragging(true);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current -= 1;
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);

    const droppedFiles = e.dataTransfer.files;
    if (droppedFiles && droppedFiles.length > 0) {
      onFileSelect(droppedFiles[0]);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files?.[0];
    if (selected) {
      onFileSelect(selected);
    }
    // Reset input value so selecting the same file again still triggers onChange
    e.target.value = '';
  };

  const openPicker = () => {
    fileInputRef.current?.click();
  };

  return (
    <section id="import" aria-label="Impor file subtitle SRT">
      <input
        ref={fileInputRef}
        type="file"
        accept=".srt,text/plain,application/x-subrip"
        onChange={handleInputChange}
        className="sr-only"
      />

      {!filename ? (
        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`rounded-2xl border border-dashed p-8 text-center transition-colors sm:p-12 ${
            isDragging
              ? 'border-blue-400 bg-blue-500/10'
              : 'border-slate-700 bg-[#111827]/70 hover:border-slate-600'
          }`}
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-slate-700 bg-slate-800/80 text-blue-400">
            {isLoading ? (
              <Loader2 className="h-6 w-6 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="h-6 w-6" aria-hidden="true" />
            )}
          </div>

          <h2 className="mt-5 text-lg font-semibold tracking-tight text-slate-100 sm:text-xl">
            {isDragging ? 'Lepaskan file .srt di sini' : 'Unggah file subtitle .srt'}
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-slate-400">
            Seret dan lepas file ke area ini atau pilih langsung dari perangkat Anda.
            Mendukung teks multi-baris, UTF-8, dan BOM.
          </p>

          <div className="mt-6 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <button
              type="button"
              disabled={isLoading}
              onClick={openPicker}
              className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
            >
              <FolderOpen className="h-4 w-4" aria-hidden="true" />
              <span>{isLoading ? 'Membaca file...' : 'Pilih File .SRT'}</span>
            </button>
            <button
              type="button"
              disabled={isLoading}
              onClick={onLoadSample}
              className="min-h-[44px] cursor-pointer whitespace-nowrap rounded-lg px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-800/70 hover:text-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
            >
              Coba dengan file contoh
            </button>
          </div>

          <div className="mt-7 flex items-center justify-center gap-2 text-xs text-slate-400">
            <ShieldCheck className="h-4 w-4 shrink-0 text-blue-400" aria-hidden="true" />
            <span>
              Semua file diproses lokal di browser. Tidak ada upload ke server atau API eksternal.
            </span>
          </div>

          {error && (
            <div
              role="alert"
              className="mx-auto mt-6 flex max-w-lg items-start gap-3 rounded-xl border border-rose-500/35 bg-rose-950/30 p-4 text-left"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
                aria-hidden="true"
              />
              <div>
                <p className="text-sm font-semibold text-rose-200">
                  Gagal mengimpor file subtitle
                </p>
                <p className="mt-1 text-xs leading-relaxed text-rose-200/80">{error}</p>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`rounded-xl border p-4 transition-colors sm:px-5 sm:py-4 ${
            isDragging
              ? 'border-blue-400 bg-blue-500/10'
              : 'border-slate-800 bg-[#111827]'
          }`}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3 sm:items-center">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-700/80 bg-slate-800/70 text-blue-400">
                <FileText className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-100 sm:text-base">
                  {filename}
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                  <span className="font-mono tabular-nums text-slate-300">
                    {blockCount.toLocaleString('id-ID')} blok
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{hadBom ? 'UTF-8 (BOM dihapus bersih)' : 'UTF-8'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{lineEnding === '\r\n' ? 'CRLF' : 'LF'}</span>
                  {warnings.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setShowWarnings((prev) => !prev)}
                        className="inline-flex cursor-pointer items-center gap-1 text-amber-400 hover:underline"
                      >
                        <span>{warnings.length} catatan parsing</span>
                        {showWarnings ? (
                          <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={isLoading}
                onClick={openPicker}
                className="inline-flex min-h-[40px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-slate-600 hover:bg-slate-800 hover:text-white disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Ganti File</span>
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-3 flex items-start gap-2.5 rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2.5 text-xs text-rose-200"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
                aria-hidden="true"
              />
              <span>{error}</span>
            </div>
          )}

          {showWarnings && warnings.length > 0 && (
            <div className="mt-3 border-t border-slate-800 pt-3">
              <p className="text-xs font-medium text-amber-300">
                Catatan saat membaca struktur file:
              </p>
              <ul className="mt-1.5 max-h-36 space-y-1 overflow-y-auto text-xs text-slate-400">
                {warnings.slice(0, 30).map((warning, idx) => (
                  <li key={idx} className="font-mono leading-relaxed">
                    • {warning}
                  </li>
                ))}
                {warnings.length > 30 && (
                  <li className="text-slate-500">
                    Dan {warnings.length - 30} catatan lainnya...
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
