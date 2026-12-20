import { Download, Upload } from 'lucide-react';
import type { AppSection } from '../types/srt';

interface HeaderProps {
  hasFile: boolean;
  activeCount: number;
  activeSection: AppSection;
  onNavigate: (section: AppSection) => void;
  onPickFile: () => void;
  onDownload: () => void;
}

const NAV_ITEMS: Array<{ id: AppSection; label: string }> = [
  { id: 'import', label: 'Impor' },
  { id: 'merge', label: 'Gabung' },
  { id: 'generate', label: 'Dari Video' },
  { id: 'cleaner', label: 'Pembersih' },
  { id: 'preview', label: 'Preview' },
];

export function Header({
  hasFile,
  activeCount,
  activeSection,
  onNavigate,
  onPickFile,
  onDownload,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-30 h-16 border-b border-slate-800/80 bg-[#0B1120]/90 backdrop-blur-md">
      <div className="mx-auto flex h-full max-w-6xl items-center justify-between gap-8 px-4 sm:px-6 lg:px-8">
        {/* Zone 1: Brand wordmark only */}
        <button
          type="button"
          onClick={() => onNavigate('import')}
          className="cursor-pointer whitespace-nowrap shrink-0 text-lg font-bold tracking-tight text-slate-50 transition-colors hover:text-blue-400 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-500"
        >
          SUBSYNC
        </button>

        {/* Zone 2: Concise single-line navigation links */}
        <nav
          aria-label="Navigasi utama"
          className="hidden md:flex items-center gap-6"
        >
          {NAV_ITEMS.map((item) => {
            const isDisabled =
              !hasFile &&
              item.id !== 'import' &&
              item.id !== 'merge' &&
              item.id !== 'generate';
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={isDisabled}
                onClick={() => onNavigate(item.id)}
                className={`relative whitespace-nowrap shrink-0 py-1 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-blue-500 ${
                  isDisabled
                    ? 'cursor-not-allowed text-slate-600'
                    : isActive
                      ? 'cursor-pointer text-blue-400'
                      : 'cursor-pointer text-slate-300 hover:text-slate-50'
                }`}
              >
                {item.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 -bottom-[19px] h-[2px] bg-blue-500"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="flex items-center shrink-0">
          {hasFile ? (
            <button
              type="button"
              disabled={activeCount === 0}
              onClick={onDownload}
              className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              <span>Unduh .SRT</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onPickFile}
              className="inline-flex cursor-pointer items-center gap-2 whitespace-nowrap shrink-0 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              <span>Pilih File</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
