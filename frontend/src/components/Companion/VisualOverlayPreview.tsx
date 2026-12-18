import { useRef } from 'react';
import { Camera, Eye, EyeOff, Monitor, RefreshCw, ScanSearch, ShieldAlert } from 'lucide-react';
import type { DesktopSessionSnapshot, ScreenAnalysisResult, ScreenControlHighlight } from '../../lib/companionApi';
import { clampOverlayPercent, type OverlayPosition } from '../../lib/accessibility';

interface VisualOverlayPreviewProps {
  streamActive: boolean;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  capturedFrame: string | null;
  frameChanged: boolean;
  analyzing: boolean;
  analysis: ScreenAnalysisResult | null;
  session: DesktopSessionSnapshot | null;
  captureMode: 'full' | 'window';
  onCaptureModeChange: (mode: 'full' | 'window') => void;
  overlayEnabled: boolean;
  overlayPosition: OverlayPosition;
  activeStepLabel: string | null;
  progressPercent: number | null;
  localAgentConnected: boolean;
  onStartBrowserShare: () => void;
  onStopBrowserShare: () => void;
  onCaptureAndAnalyze: () => void;
  onCaptureViaLocalAgent: () => void;
  onClearFrame: () => void;
  onSelectControl?: (control: ScreenControlHighlight) => void;
}

const CORNER_CLASS: Record<OverlayPosition, string> = {
  'top-left': 'top-2.5 left-2.5',
  'top-right': 'top-2.5 right-2.5',
  'bottom-left': 'bottom-2.5 left-2.5',
  'bottom-right': 'bottom-2.5 right-2.5',
};

export function VisualOverlayPreview({
  streamActive,
  videoRef,
  capturedFrame,
  frameChanged,
  analyzing,
  analysis,
  session,
  captureMode,
  onCaptureModeChange,
  overlayEnabled,
  overlayPosition,
  activeStepLabel,
  progressPercent,
  localAgentConnected,
  onStartBrowserShare,
  onStopBrowserShare,
  onCaptureAndAnalyze,
  onCaptureViaLocalAgent,
  onClearFrame,
  onSelectControl,
}: VisualOverlayPreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hasVisual = streamActive || Boolean(capturedFrame);

  return (
    <section
      aria-label="Live Screen Awareness and Visual Assistance Overlay"
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--color-border)]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Monitor size={16} className="text-[var(--color-accent)] shrink-0" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-[var(--color-text)] truncate">
            Live Screen Awareness
          </h2>
          {streamActive && (
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--color-success)]">
              <span className="w-2 h-2 rounded-full bg-[var(--color-success)]" aria-hidden="true" />
              Authorized stream active
            </span>
          )}
          {!streamActive && capturedFrame && (
            <span className="text-xs text-[var(--color-text-secondary)] tabular-nums">
              Ephemeral frame ({frameChanged ? 'changed' : 'unchanged'} · {session?.skippedIdenticalFrames ?? 0} deduped)
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label="Screen capture scope"
            value={captureMode}
            onChange={(e) => onCaptureModeChange(e.target.value as 'full' | 'window')}
            className="rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2 py-1 text-xs text-[var(--color-text)]"
          >
            <option value="full">Full Screen</option>
            <option value="window">Selected Window</option>
          </select>

          {!streamActive ? (
            <button
              type="button"
              onClick={onStartBrowserShare}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium bg-[var(--color-accent)] text-[var(--color-on-accent)] hover:opacity-90 transition-opacity cursor-pointer"
            >
              <Eye size={14} aria-hidden="true" />
              Share Window / Screen
            </button>
          ) : (
            <button
              type="button"
              onClick={onStopBrowserShare}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium border border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] cursor-pointer"
            >
              <EyeOff size={14} aria-hidden="true" />
              Stop Sharing
            </button>
          )}

          {localAgentConnected && (
            <button
              type="button"
              onClick={onCaptureViaLocalAgent}
              disabled={analyzing}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium border border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] disabled:opacity-50 cursor-pointer"
            >
              <Camera size={14} aria-hidden="true" />
              GNOME Capture
            </button>
          )}

          <button
            type="button"
            onClick={onCaptureAndAnalyze}
            disabled={!hasVisual || analyzing}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium border border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] disabled:opacity-45 cursor-pointer"
          >
            {analyzing ? (
              <RefreshCw size={14} className="animate-spin" aria-hidden="true" />
            ) : (
              <ScanSearch size={14} aria-hidden="true" />
            )}
            {analyzing ? 'Analyzing...' : 'Explain Screen'}
          </button>

          {capturedFrame && (
            <button
              type="button"
              onClick={onClearFrame}
              className="px-2 py-1.5 rounded-md text-xs text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-bg-secondary)] cursor-pointer"
            >
              Clear Frame
            </button>
          )}
        </div>
      </div>

      {/* Preview canvas + non-obstructive visual assistance overlay */}
      <div
        ref={containerRef}
        className="relative mt-3 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] overflow-hidden min-h-[168px] flex items-center justify-center"
      >
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className={streamActive ? 'w-full max-h-[260px] object-contain bg-black' : 'hidden'}
        />

        {!streamActive && capturedFrame && (
          <img
            src={capturedFrame}
            alt="User-authorized ephemeral screen capture preview"
            className="w-full max-h-[260px] object-contain bg-black"
          />
        )}

        {!hasVisual && (
          <div className="p-5 text-center max-w-md space-y-1.5">
            <p className="text-xs font-medium text-[var(--color-text)]">
              No screen shared yet — Ultron cannot see your screen
            </p>
            <p className="text-xs text-[var(--color-text-secondary)]">
              Click <strong>Share Window / Screen</strong> for authorized browser preview, or run <code className="font-mono">python3 local_agent/ultron_linux_agent.py</code> and pair in <strong>Linux Bridge</strong> for GNOME/Wayland portal capture, Tesseract OCR, and AT-SPI inspection.
            </p>
          </div>
        )}

        {/* Non-obstructive Visual Assistance Overlay (in-app preview guidance) */}
        {overlayEnabled && hasVisual && (
          <div
            aria-label="In-app visual guidance overlay"
            className="pointer-events-none absolute inset-0"
          >
            {(activeStepLabel || analysis?.visibleApp) && (
              <div
                className={`absolute ${CORNER_CLASS[overlayPosition]} max-w-[260px] rounded-md border border-[var(--color-accent)] bg-black/80 px-2.5 py-1.5 text-[11px] text-white`}
              >
                <div className="font-semibold truncate">
                  {activeStepLabel || `Visible: ${analysis?.visibleApp}`}
                </div>
                {progressPercent !== null && (
                  <div className="mt-1 h-1.5 w-full rounded bg-white/20 overflow-hidden">
                    <div
                      className="h-full bg-[var(--color-accent)] transition-all"
                      style={{ width: `${Math.max(4, Math.min(100, progressPercent))}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            {(analysis?.controls ?? []).map((ctrl, idx) => {
              if (ctrl.x === undefined || ctrl.y === undefined) return null;
              const leftPct = clampOverlayPercent(ctrl.x);
              const topPct = clampOverlayPercent(ctrl.y);
              return (
                <div
                  key={`${ctrl.label}-${idx}`}
                  className="absolute -translate-x-1/2 -translate-y-1/2"
                  style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                >
                  <div className="flex items-center gap-1 rounded border-2 border-[var(--color-accent)] bg-black/85 px-1.5 py-0.5 text-[10px] font-semibold text-white whitespace-nowrap tabular-nums">
                    <span className="inline-flex h-4 w-4 items-center justify-center rounded-sm bg-[var(--color-accent)] text-[var(--color-on-accent)]">
                      {idx + 1}
                    </span>
                    <span>{ctrl.label}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Structured Vision Summary & Error Detection */}
      {analysis && (
        <div className="mt-3 space-y-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-[var(--color-text)]">
              Detected App: <span className="font-semibold">{analysis.visibleApp}</span>
            </span>
            <span className="text-[11px] text-[var(--color-text-secondary)]">
              In-app preview guidance only (does not draw over host Wayland desktop)
            </span>
          </div>

          <p className="text-[var(--color-text-secondary)] leading-relaxed">
            {analysis.summary}
          </p>

          {analysis.errorsDetected.length > 0 && (
            <div className="rounded-md border border-[var(--color-error)]/40 bg-[var(--color-error)]/10 p-2">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--color-error)]">
                <ShieldAlert size={14} aria-hidden="true" />
                Visible Errors Detected
              </div>
              <ul className="mt-1 list-disc pl-4 space-y-0.5 text-[var(--color-text)]">
                {analysis.errorsDetected.map((err, idx) => (
                  <li key={idx}>{err}</li>
                ))}
              </ul>
            </div>
          )}

          {analysis.controls.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {analysis.controls.map((ctrl, idx) => (
                <button
                  key={`${ctrl.label}-${idx}`}
                  type="button"
                  onClick={() => onSelectControl?.(ctrl)}
                  className="inline-flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-[11px] text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer tabular-nums"
                  title={ctrl.description}
                >
                  <span className="font-mono text-[var(--color-accent)]">#{idx + 1}</span>
                  <span>{ctrl.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
