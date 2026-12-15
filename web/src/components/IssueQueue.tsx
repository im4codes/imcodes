import type { TrackerIssue } from '../types';

interface CompletedIssue {
  id: string;
  success: boolean;
}

interface IssueQueueProps {
  issues: TrackerIssue[];
  currentIssueId: string | null;
  completedIssues: CompletedIssue[];
}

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

const PRIORITY_BORDER: Record<number, string> = {
  0: '#ef444440',
  1: '#f9731640',
  2: '#eab30840',
  3: 'var(--light-border, #94a3b840)',
};

interface PriorityBadgeProps {
  priority: number;
}

function PriorityBadge({ priority }: PriorityBadgeProps) {
  return (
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
  );
}

export function IssueQueue({ issues, currentIssueId, completedIssues }: IssueQueueProps) {
  const completedIds = new Set(completedIssues.map((c) => c.id));

  const currentIssue = currentIssueId ? issues.find((i) => i.id === currentIssueId) ?? null : null;

  const upcomingIssues = issues
    .filter((i) => i.id !== currentIssueId && !completedIds.has(i.id))
    .sort((a, b) => a.priority - b.priority);

  const completedWithInfo = completedIssues.map((c) => ({
    ...c,
    issue: issues.find((i) => i.id === c.id),
  }));

  const totalCompleted = completedIssues.length;
  const totalFailed = completedIssues.filter((c) => !c.success).length;
  const successRate = totalCompleted > 0 ? Math.round(((totalCompleted - totalFailed) / totalCompleted) * 100) : 0;

  return (
    <div class="issue-queue">
      {/* Stats row */}
      <div class="issue-queue__stats" style={{ display: 'flex', gap: '16px', padding: '8px 0', fontSize: '12px', color: 'var(--light-text-muted, #94a3b8)', borderBottom: '1px solid var(--light-border, #334155)', marginBottom: '12px' }}>
        <span>Completed: <strong style={{ color: 'var(--light-text, #e2e8f0)' }}>{totalCompleted}</strong></span>
        <span>Failed: <strong style={{ color: 'var(--light-danger, #f87171)' }}>{totalFailed}</strong></span>
        <span>
          Success Rate:{' '}
          <strong style={{ color: successRate >= 80 ? 'var(--light-success, #4ade80)' : 'var(--light-danger, #f87171)' }}>
            {successRate}%
          </strong>
        </span>
      </div>

      {/* Current issue */}
      {currentIssue && (
        <div class="issue-queue__section">
          <div class="issue-queue__section-label">Current</div>
          <div
            class="issue-card issue-card--current"
            style={{ border: '2px solid #3b82f6', borderRadius: '6px', padding: '10px 14px', background: 'var(--light-bg-elevated, #0a0f1a)', marginBottom: '8px' }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
              <PriorityBadge priority={currentIssue.priority} />
              <span style={{ color: 'var(--light-info, #60a5fa)', fontSize: '11px' }}>#{currentIssue.id}</span>
              <span class="badge" style={{ background: 'rgba(56, 189, 248, 0.16)', color: 'var(--light-info, #7dd3fc)', fontSize: '10px' }}>
                IN PROGRESS
              </span>
            </div>
            <div style={{ color: 'var(--light-text, #e2e8f0)', fontWeight: 600 }}>{currentIssue.title}</div>
            {currentIssue.labels.length > 0 && (
              <div style={{ marginTop: '4px', display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                {currentIssue.labels.map((label) => (
                  <span key={label} class="badge" style={{ background: 'var(--light-bg-muted, rgba(255, 255, 255, 0.08))', color: 'var(--light-text-muted, #94a3b8)', fontSize: '10px' }}>
                    {label}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Upcoming queue */}
      {upcomingIssues.length > 0 && (
        <div class="issue-queue__section">
          <div class="issue-queue__section-label">Queue ({upcomingIssues.length})</div>
          {upcomingIssues.map((issue) => (
            <div
              key={issue.id}
              class="issue-card issue-card--upcoming"
              style={{ border: `1px solid ${PRIORITY_BORDER[issue.priority] ?? 'var(--light-border, rgba(255, 255, 255, 0.14))'}`, borderRadius: '6px', padding: '8px 12px', background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))', marginBottom: '6px' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '2px' }}>
                <PriorityBadge priority={issue.priority} />
                <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: '11px' }}>#{issue.id}</span>
              </div>
              <div style={{ color: 'var(--light-text-secondary, #cbd5e1)', fontSize: '13px' }}>{issue.title}</div>
            </div>
          ))}
        </div>
      )}

      {/* Completed issues */}
      {completedWithInfo.length > 0 && (
        <div class="issue-queue__section">
          <div class="issue-queue__section-label">Completed</div>
          {completedWithInfo.map((c) => (
            <div
              key={c.id}
              class="issue-card issue-card--completed"
              style={{ border: '1px solid var(--light-border, #334155)', borderRadius: '6px', padding: '6px 12px', background: 'var(--light-bg-elevated, #0a0a0f)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '10px' }}
            >
              <span style={{ fontSize: '16px', lineHeight: 1 }}>
                {c.success ? '✓' : '✗'}
              </span>
              <span style={{ color: c.success ? 'var(--light-success, #4ade80)' : 'var(--light-danger, #f87171)', fontSize: '11px', fontWeight: 700 }}>
                {c.success ? 'PASS' : 'FAIL'}
              </span>
              <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: '11px' }}>#{c.id}</span>
              <span style={{ color: 'var(--light-text-secondary, #94a3b8)', fontSize: '12px' }}>
                {c.issue?.title ?? 'Unknown issue'}
              </span>
            </div>
          ))}
        </div>
      )}

      {issues.length === 0 && completedIssues.length === 0 && (
        <div class="empty-state" style={{ color: 'var(--light-text-muted, #64748b)', padding: '24px 0', textAlign: 'center' }}>
          No issues in queue.
        </div>
      )}
    </div>
  );
}
