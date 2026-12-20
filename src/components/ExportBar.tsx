import { Check, Copy, Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { formatSignedOffset } from '../utils/srtParser';

interface ExportBarProps {
  outputFilename: string;
  activeCount: number;
  deletedCount: number;
  appliedShiftMs: number;
  lineEnding: '\r\n' | '\n';
  onDownload: () => void;
  onCopySrt: () => Promise<boolean>;
}

export function ExportBar({
  outputFilename,
  activeCount,
  deletedCount,
  appliedShiftMs,
  lineEnding,
  onDownload,
  onCopySrt,
}: ExportBarProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      const ok = await onCopySrt();
      if (ok) {
        setCopied(true);
        if (copyTimerRef.current) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
      }
    } catch {
      setCopied(false);
    }
  };

  return (
    <section
      aria-label="Ekspor file subtitle"
      className="rounded-xl border border-slate-800 bg-[#111827] p-5 sm:p-6"
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight text-slate-100">
            Siap mengunduh subtitle final
          </h2>
          <p className="mt-1 truncate font-mono text-sm text-blue-400">
            {outputFilename}
          </p>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
            <span className="font-mono tabular-nums text-slate-300">
              {activeCount} blok tersisa
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {deletedCount} dihapus
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">
              {appliedShiftMs === 0
                ? 'Waktu asli'
                : `Pergeseran ${formatSignedOffset(appliedShiftMs)}`}
            </span>
            <span aria-hidden="true">·</span>
            <span>UTF-8 ({lineEnding === '\r\n' ? 'CRLF' : 'LF'})</span>
          </p>
        </div>

        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center shrink-0">
          <button
            type="button"
            disabled={activeCount === 0}
            onClick={handleCopy}
            className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg border border-slate-700 bg-slate-800/60 px-4 py-2.5 text-sm font-medium text-slate-200 transition-colors hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {copied ? (
              <>
                <Check className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                <span>Tersalin</span>
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" aria-hidden="true" />
                <span>Salin .SRT</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={activeCount === 0}
            onClick={onDownload}
            className="inline-flex min-h-[44px] cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>Unduh Subtitle Final</span>
          </button>
        </div>
      </div>
    </section>
  );
}
