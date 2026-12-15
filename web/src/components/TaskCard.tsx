import { useState } from 'preact/hooks';
import type { AutoFixTaskStatus } from '../types';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { formatTaskDuration } from '../util/tool-duration.js';

interface TaskCardProps {
  task: AutoFixTaskStatus;
  priority?: number;
  onAbort?: () => void;
  onRetry?: () => void;
}

const STATE_BORDER_COLORS: Record<string, string> = {
  planning: 'var(--light-text-muted, #94a3b8)',
  design_review: 'var(--light-info, #3b82f6)',
  implementing: 'var(--light-info, #a855f7)',
  code_review: 'var(--light-warn, #f97316)',
  approved: 'var(--light-success, #22c55e)',
  done: 'var(--light-success, #22c55e)',
  failed: 'var(--light-danger, #ef4444)',
};

const STATE_BADGE_BG: Record<string, string> = {
  planning: 'rgba(148, 163, 184, 0.13)',
  design_review: 'rgba(59, 130, 246, 0.13)',
  implementing: 'rgba(168, 85, 247, 0.13)',
  code_review: 'rgba(249, 115, 22, 0.13)',
  approved: 'rgba(34, 197, 94, 0.13)',
  done: 'rgba(34, 197, 94, 0.13)',
  failed: 'rgba(239, 68, 68, 0.13)',
};

const STATE_BADGE_BORDER: Record<string, string> = {
  planning: 'rgba(148, 163, 184, 0.27)',
  design_review: 'rgba(59, 130, 246, 0.27)',
  implementing: 'rgba(168, 85, 247, 0.27)',
  code_review: 'rgba(249, 115, 22, 0.27)',
  approved: 'rgba(34, 197, 94, 0.27)',
  done: 'rgba(34, 197, 94, 0.27)',
  failed: 'rgba(239, 68, 68, 0.27)',
};

const STATE_LABELS: Record<string, string> = {
  planning: 'Planning',
  design_review: 'Design Review',
  implementing: 'Implementing',
  code_review: 'Code Review',
  approved: 'Approved',
  done: 'Done',
  failed: 'Failed',
};

const PRIORITY_COLORS: Record<number, string> = {
  0: 'var(--light-danger, #ef4444)',
  1: 'var(--light-warn, #f97316)',
  2: 'var(--light-warn, #eab308)',
  3: 'var(--light-text-muted, #94a3b8)',
};

const PRIORITY_BG: Record<number, string> = {
  0: 'var(--light-danger-bg, #450a0a)',
  1: 'var(--light-bg-muted, #431407)',
  2: 'var(--light-bg-muted, #422006)',
  3: 'var(--light-bg-muted, rgba(255, 255, 255, 0.08))',
};

export function TaskCard({ task, priority, onAbort, onRetry }: TaskCardProps) {
  const [expanded, setExpanded] = useState(false);

  const isTerminal = task.state === 'done' || task.state === 'failed';
  const now = useNowTicker(!isTerminal);

  const elapsed = formatTaskDuration({
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    endedAt: task.endedAt,
    updatedAt: task.updatedAt,
    durationMs: task.durationMs,
    now,
    terminal: isTerminal,
  }, { day: 'd', hour: 'h', minute: 'm', second: 's' });
  const borderColor = STATE_BORDER_COLORS[task.state] ?? 'var(--light-border, #334155)';
  const badgeBg = STATE_BADGE_BG[task.state] ?? 'rgba(51, 65, 85, 0.13)';
  const badgeBorder = STATE_BADGE_BORDER[task.state] ?? 'rgba(51, 65, 85, 0.27)';

  return (
    <div
      class={`task-card task-card--${task.state}`}
      style={{
        borderLeft: `4px solid ${borderColor}`,
        background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.045))',
        borderRadius: '6px',
        overflow: 'hidden',
        marginBottom: '8px',
      }}
    >
      {/* Main row */}
      <div
        class="task-card__header"
        style={{ padding: '10px 14px', cursor: 'pointer', display: 'flex', alignItems: 'flex-start', gap: '10px' }}
        onClick={() => setExpanded(!expanded)}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
            {/* Phase label */}
            <span
              class="badge"
              style={{ background: badgeBg, color: borderColor, border: `1px solid ${badgeBorder}`, fontSize: '10px' }}
            >
              {STATE_LABELS[task.state] ?? task.state}
            </span>

            {/* Priority badge */}
            {priority !== undefined && (
              <span
                class="badge"
                style={{
                  background: PRIORITY_BG[priority] ?? 'var(--light-bg-muted, rgba(255, 255, 255, 0.08))',
                  color: PRIORITY_COLORS[priority] ?? 'var(--light-text-muted, #94a3b8)',
                  fontSize: '10px',
                }}
              >
                P{priority}
              </span>
            )}

            {task.issueId && (
              <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: '11px' }}>#{task.issueId}</span>
            )}
          </div>

          <div
            class="task-card__title"
            style={{ color: 'var(--light-text, #e2e8f0)', fontWeight: 600, fontSize: '13px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
          >
            {task.title}
          </div>
        </div>

        {/* Elapsed time */}
        <div style={{ color: 'var(--light-text-muted, #64748b)', fontSize: '11px', whiteSpace: 'nowrap', flexShrink: 0 }}>
          {elapsed}
        </div>

        {/* Expand chevron */}
        <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: '10px', flexShrink: 0 }}>
          {expanded ? '▲' : '▼'}
        </span>
      </div>

      {/* Expandable details */}
      {expanded && (
        <div
          class="task-card__details"
          style={{ padding: '0 14px 12px', borderTop: '1px solid var(--light-border, #334155)' }}
        >
          <div style={{ paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
            {task.branch && (
              <div>
                <span style={{ color: 'var(--light-text-muted, #64748b)' }}>Branch: </span>
                <code style={{ color: 'var(--light-info, #a78bfa)', background: 'var(--light-bg-muted, #1a1040)', padding: '1px 5px', borderRadius: '3px' }}>
                  {task.branch}
                </code>
              </div>
            )}
            {task.coderSession && (
              <div>
                <span style={{ color: 'var(--light-text-muted, #64748b)' }}>Coder: </span>
                <span style={{ color: 'var(--light-info, #60a5fa)' }}>{task.coderSession}</span>
              </div>
            )}
            {task.auditorSession && (
              <div>
                <span style={{ color: 'var(--light-text-muted, #64748b)' }}>Auditor: </span>
                <span style={{ color: 'var(--light-success, #34d399)' }}>{task.auditorSession}</span>
              </div>
            )}
            {task.error && (
              <div
                style={{ background: 'var(--light-danger-bg, #1a0505)', border: '1px solid var(--light-danger, #7f1d1d)', borderRadius: '4px', padding: '6px 10px', color: 'var(--light-danger, #f87171)' }}
              >
                <span style={{ fontWeight: 700 }}>Error: </span>
                {task.error}
              </div>
            )}
          </div>

          {/* Action buttons */}
          <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
            {!isTerminal && onAbort && (
              <button
                class="btn btn-danger"
                onClick={(e) => { e.stopPropagation(); onAbort(); }}
              >
                Abort
              </button>
            )}
            {task.state === 'failed' && onRetry && (
              <button
                class="btn btn-secondary"
                onClick={(e) => { e.stopPropagation(); onRetry(); }}
              >
                Retry
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
