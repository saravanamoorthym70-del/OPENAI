import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Crosshair,
  Play,
  Search,
  ShieldAlert,
  Square,
  Workflow,
} from 'lucide-react';
import type {
  DesktopSessionSnapshot,
  LiveTaskSnapshot,
  SemanticTargetMatch,
  TaskState,
} from '../../lib/companionApi';

interface TaskExecutionPanelProps {
  task: LiveTaskSnapshot | null;
  session: DesktopSessionSnapshot | null;
  busy: boolean;
  onRunTask: (request: string) => Promise<void>;
  onCancelTask: () => Promise<void>;
  onFindElement: (query: string) => Promise<void>;
}

const STATE_FLOW: TaskState[] = [
  'IDLE',
  'UNDERSTANDING',
  'PLANNING',
  'AWAITING_APPROVAL',
  'EXECUTING',
  'VERIFYING',
  'COMPLETED',
];

const LIVE_ASSISTANCE_PROMPTS = [
  'What is on my screen?',
  'Read this page.',
  'Explain this error.',
  'Where should I click?',
  'Find the save button.',
  'Open the browser and search for my project documentation.',
  'Summarize the document.',
  'Help me complete this form.',
];

const TIER_LABELS: Record<SemanticTargetMatch['tier'], string> = {
  accessibility_tree: '1. Accessibility Tree (AT-SPI)',
  app_semantic: '2. App Semantic Info',
  ocr_visual: '3. OCR & Visual Recognition',
  coordinate_fallback: '4. Coordinate Fallback (Low Confidence)',
  none: 'Not Found',
};

export function TaskExecutionPanel({
  task,
  session,
  busy,
  onRunTask,
  onCancelTask,
  onFindElement,
}: TaskExecutionPanelProps) {
  const [elementQuery, setElementQuery] = useState('');
  const currentState: TaskState = task?.state ?? 'IDLE';
  const currentStep =
    task && task.currentStepIndex >= 0 ? task.steps[task.currentStepIndex] : null;
  const target = task?.activeTarget ?? null;

  return (
    <section
      aria-label="Live Task Execution and Semantic Targeting"
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5 space-y-3"
    >
      {/* Header + State Machine Badge */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--color-border)]">
        <div className="flex items-center gap-2">
          <Workflow size={16} className="text-[var(--color-accent)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-[var(--color-text)]">
            Live Task Execution
          </h2>
          <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--color-text)]">
            {currentState}
          </span>
        </div>

        {currentState !== 'IDLE' && currentState !== 'COMPLETED' && currentState !== 'CANCELLED' && (
          <button
            type="button"
            onClick={() => void onCancelTask()}
            className="inline-flex items-center gap-1 rounded border border-[var(--color-error)]/50 bg-[var(--color-error)]/10 px-2.5 py-1 text-xs font-medium text-[var(--color-error)] cursor-pointer"
          >
            <Square size={12} aria-hidden="true" />
            Cancel Task
          </button>
        )}
      </div>

      {/* State Machine Progression Strip */}
      <div className="flex flex-wrap items-center gap-1 text-[10px] font-mono">
        {STATE_FLOW.map((st, idx) => {
          const isCurrent = currentState === st;
          return (
            <span key={st} className="inline-flex items-center gap-1">
              <span
                className={`rounded px-1.5 py-0.5 border ${
                  isCurrent
                    ? 'border-[var(--color-accent)] bg-[var(--color-accent-subtle)] text-[var(--color-text)] font-bold'
                    : 'border-[var(--color-border)] bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]'
                }`}
              >
                {st}
              </span>
              {idx < STATE_FLOW.length - 1 && (
                <span className="text-[var(--color-text-tertiary)]" aria-hidden="true">→</span>
              )}
            </span>
          );
        })}
        {(currentState === 'FAILED' || currentState === 'CANCELLED') && (
          <span className="rounded px-1.5 py-0.5 border border-[var(--color-error)] bg-[var(--color-error)]/15 text-[var(--color-error)] font-bold">
            {currentState}
          </span>
        )}
      </div>

      {/* Task Details Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
        <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5">
          <div className="text-[10px] uppercase font-semibold text-[var(--color-text-secondary)]">
            Current Task & Step
          </div>
          <div className="mt-1 font-medium text-[var(--color-text)]">
            {task?.request || 'Idle — choose a live screen request or enter a goal below.'}
          </div>
          {currentStep && (
            <div className="mt-1 text-[11px] text-[var(--color-text-secondary)]">
              Step {(task?.currentStepIndex ?? 0) + 1}/{task?.steps.length}:{' '}
              <span className="text-[var(--color-text)]">{currentStep.title}</span> ({currentStep.tool})
            </div>
          )}
        </div>

        <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5">
          <div className="text-[10px] uppercase font-semibold text-[var(--color-text-secondary)]">
            Verification & Screen Freshness
          </div>
          <div className="mt-1 flex items-center gap-1.5 text-[var(--color-text)]">
            <CheckCircle2 size={13} className="text-[var(--color-accent)] shrink-0" aria-hidden="true" />
            <span>{task?.verificationStatus || 'Ready'}</span>
          </div>
          <div className="mt-1 text-[11px] text-[var(--color-text-secondary)] tabular-nums">
            {session?.canSeeScreen
              ? session.frameFresh
                ? `Fresh frame (${Math.round((session.frameAgeMs ?? 0) / 1000)}s old · ${session.skippedIdenticalFrames} unchanged skipped)`
                : 'Screen frame is stale — will recheck before visual clicks'
              : 'No live screen context attached (in-app guidance only)'}
          </div>
        </div>
      </div>

      {/* Semantic Target Lookup & 4-Tier Confidence Display */}
      <div className="rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-2.5 space-y-2">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!elementQuery.trim()) return;
            void onFindElement(elementQuery.trim());
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <Crosshair size={14} className="text-[var(--color-accent)] shrink-0" aria-hidden="true" />
          <input
            type="text"
            value={elementQuery}
            onChange={(e) => setElementQuery(e.target.value)}
            placeholder="Find UI element semantically (e.g. Save button, Settings icon)..."
            aria-label="Find visible UI element"
            className="flex-1 min-w-[160px] rounded border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1 text-xs text-[var(--color-text)]"
          />
          <button
            type="submit"
            disabled={!elementQuery.trim() || busy}
            className="inline-flex items-center gap-1 rounded bg-[var(--color-accent)] px-2.5 py-1 text-xs font-medium text-[var(--color-on-accent)] disabled:opacity-45 cursor-pointer"
          >
            <Search size={12} aria-hidden="true" />
            Locate Target
          </button>
        </form>

        {target && (
          <div className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-xs space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-[var(--color-text)]">
                Target: {target.description}
              </span>
              <span className="font-mono text-[11px] tabular-nums text-[var(--color-accent)]">
                {Math.round(target.confidence * 100)}% confidence
              </span>
            </div>
            <div className="flex flex-wrap gap-3 text-[11px] text-[var(--color-text-secondary)]">
              <span>Method: <strong className="text-[var(--color-text)]">{TIER_LABELS[target.tier]}</strong></span>
              <span>Action: <strong className="text-[var(--color-text)]">{target.intendedAction}</strong></span>
              <span>Safe: <strong className="text-[var(--color-text)]">{target.safe ? 'Yes' : 'Caution'}</strong></span>
              <span>Approval: <strong className="text-[var(--color-text)]">{target.requiresApproval ? 'Required' : 'Not required'}</strong></span>
            </div>
            {target.needsClarification && target.clarificationPrompt && (
              <div className="mt-1 flex items-start gap-1.5 rounded border border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10 p-2 text-[11px] text-[var(--color-text)]">
                <ShieldAlert size={14} className="text-[var(--color-warning)] shrink-0 mt-0.5" aria-hidden="true" />
                <span>{target.clarificationPrompt}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Errors & Recovery Suggestions */}
      {(task?.error || task?.recoverySuggestion) && (
        <div className="rounded border border-[var(--color-error)]/40 bg-[var(--color-error)]/10 p-2.5 text-xs space-y-1">
          {task.error && (
            <div className="flex items-start gap-1.5 font-medium text-[var(--color-error)]">
              <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
              <span>{task.error}</span>
            </div>
          )}
          {task.recoverySuggestion && (
            <p className="text-[11px] text-[var(--color-text)]">
              <strong>Recovery:</strong> {task.recoverySuggestion}
            </p>
          )}
        </div>
      )}

      {/* Natural Live Screen Assistance Quick Actions */}
      <div>
        <div className="text-[10px] uppercase font-semibold text-[var(--color-text-secondary)] mb-1.5">
          Live Screen & Task Workflows
        </div>
        <div className="flex flex-wrap gap-1.5">
          {LIVE_ASSISTANCE_PROMPTS.map((req) => (
            <button
              key={req}
              type="button"
              disabled={busy}
              onClick={() => void onRunTask(req)}
              className="inline-flex items-center gap-1 rounded border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1 text-[11px] text-[var(--color-text)] hover:border-[var(--color-accent)] disabled:opacity-45 cursor-pointer"
            >
              <Play size={10} className="text-[var(--color-accent)]" aria-hidden="true" />
              {req}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
