import {
  AlertTriangle,
  Eye,
  EyeOff,
  Hand,
  MonitorCheck,
  MonitorOff,
  Pause,
  Play,
  PowerOff,
  ShieldCheck,
  Timer,
} from 'lucide-react';
import type { DesktopSessionSnapshot, DesktopSessionState } from '../../lib/companionApi';

interface DesktopSessionBarProps {
  session: DesktopSessionSnapshot | null;
  onStart?: () => void;
  onPause: () => void;
  onResume: () => void;
  onManualTakeover: () => void;
  onEndSession: () => void;
  onIntervalChange: (seconds: number) => void;
  onToggleGeminiVision: (authorized: boolean) => void;
}

const STATE_META: Record<DesktopSessionState, { label: string; toneClass: string }> = {
  disconnected: { label: 'Disconnected', toneClass: 'text-[var(--color-text-secondary)]' },
  connecting: { label: 'Connecting', toneClass: 'text-[var(--color-accent)]' },
  permission_required: { label: 'Permission required', toneClass: 'text-[var(--color-warning)]' },
  connected: { label: 'Connected', toneClass: 'text-[var(--color-success)]' },
  screen_sharing_active: { label: 'Screen sharing active', toneClass: 'text-[var(--color-success)]' },
  processing: { label: 'Processing', toneClass: 'text-[var(--color-accent)]' },
  executing_action: { label: 'Executing action', toneClass: 'text-[var(--color-warning)]' },
  paused: { label: 'Paused', toneClass: 'text-[var(--color-warning)]' },
  stopped: { label: 'Stopped', toneClass: 'text-[var(--color-error)]' },
  error: { label: 'Error', toneClass: 'text-[var(--color-error)]' },
};

export function DesktopSessionBar({
  session,
  onStart,
  onPause,
  onResume,
  onManualTakeover,
  onEndSession,
  onIntervalChange,
  onToggleGeminiVision,
}: DesktopSessionBarProps) {
  const state: DesktopSessionState = session?.state ?? 'disconnected';
  const meta = STATE_META[state];
  const canSee = Boolean(session?.canSeeScreen);
  const canControl = Boolean(session?.canControlDesktop);
  const isPaused = state === 'paused';

  return (
    <section
      aria-label="Live Desktop Session Status"
      className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-4 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        {/* Session state + explicit See/Control transparency */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 font-semibold">
            {state === 'error' ? (
              <AlertTriangle size={14} className="text-[var(--color-error)]" aria-hidden="true" />
            ) : (
              <ShieldCheck size={14} className={meta.toneClass} aria-hidden="true" />
            )}
            <span className="text-[var(--color-text-secondary)]">Session:</span>
            <span className={meta.toneClass}>{meta.label}</span>
          </div>

          <span className="text-[var(--color-border)]" aria-hidden="true">|</span>

          <div className="inline-flex items-center gap-1.5">
            {canSee ? (
              <Eye size={13} className="text-[var(--color-success)]" aria-hidden="true" />
            ) : (
              <EyeOff size={13} className="text-[var(--color-text-secondary)]" aria-hidden="true" />
            )}
            <span className="text-[var(--color-text-secondary)]">Can see screen:</span>
            <strong className={canSee ? 'text-[var(--color-success)]' : 'text-[var(--color-text)]'}>
              {canSee ? (session?.frameFresh ? 'Yes (Fresh)' : 'Yes (Stale)') : 'No'}
            </strong>
          </div>

          <span className="text-[var(--color-border)]" aria-hidden="true">|</span>

          <div className="inline-flex items-center gap-1.5">
            {canControl ? (
              <MonitorCheck size={13} className="text-[var(--color-success)]" aria-hidden="true" />
            ) : (
              <MonitorOff size={13} className="text-[var(--color-text-secondary)]" aria-hidden="true" />
            )}
            <span className="text-[var(--color-text-secondary)]">Can control desktop:</span>
            <strong className={canControl ? 'text-[var(--color-success)]' : 'text-[var(--color-text)]'}>
              {canControl ? 'Yes (Local Agent)' : 'No (Browser-Only)'}
            </strong>
          </div>
        </div>

        {/* User control strip: Capture Interval, Gemini Privacy Gate, Pause/Resume, Manual Takeover, End Session */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1 text-[11px] text-[var(--color-text-secondary)]">
            <Timer size={12} aria-hidden="true" />
            <span>Interval:</span>
            <select
              aria-label="Screen capture interval"
              value={session?.captureIntervalSec ?? 0}
              onChange={(e) => onIntervalChange(Number(e.target.value))}
              className="rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-1.5 py-0.5 text-[11px] text-[var(--color-text)] tabular-nums"
            >
              <option value={0}>Manual</option>
              <option value={3}>3s</option>
              <option value={5}>5s</option>
              <option value={10}>10s</option>
              <option value={15}>15s</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] cursor-pointer">
            <input
              type="checkbox"
              checked={Boolean(session?.geminiVisionAuthorized)}
              disabled={!session?.screenPermissionGranted}
              onChange={(e) => onToggleGeminiVision(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--color-accent)]"
            />
            <span className="text-[var(--color-text)]">Allow Gemini Vision</span>
          </label>

          {onStart && (state === 'disconnected' || state === 'stopped' || state === 'error') && (
            <button
              type="button"
              onClick={onStart}
              aria-label="Start desktop session"
              className="inline-flex items-center gap-1 rounded border border-[var(--color-accent)]/60 bg-[var(--color-accent-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
            >
              <Play size={12} aria-hidden="true" />
              Start
            </button>
          )}

          {isPaused ? (
            <button
              type="button"
              onClick={onResume}
              className="inline-flex items-center gap-1 rounded border border-[var(--color-success)]/50 bg-[var(--color-success)]/15 px-2 py-1 text-[11px] font-medium text-[var(--color-success)] cursor-pointer"
            >
              <Play size={12} aria-hidden="true" />
              Resume
            </button>
          ) : (
            <button
              type="button"
              onClick={onPause}
              className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-accent)] cursor-pointer"
            >
              <Pause size={12} aria-hidden="true" />
              Pause
            </button>
          )}

          <button
            type="button"
            onClick={onManualTakeover}
            aria-label="Take Control (pause automation)"
            title="Take Control: pause automated actions immediately"
            className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] font-medium text-[var(--color-text)] hover:border-[var(--color-warning)] cursor-pointer"
          >
            <Hand size={12} aria-hidden="true" />
            Take Over
          </button>

          <button
            type="button"
            onClick={onEndSession}
            title="Stop session and release temporary capture memory immediately"
            className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-error)] cursor-pointer"
          >
            <PowerOff size={12} aria-hidden="true" />
            End Session
          </button>
        </div>
      </div>

      {(session?.pausedReason || session?.lastError) && (
        <div className="mt-1.5 text-[11px] text-[var(--color-warning)]">
          {session.lastError ? `Error: ${session.lastError}` : session.pausedReason}
        </div>
      )}
    </section>
  );
}
