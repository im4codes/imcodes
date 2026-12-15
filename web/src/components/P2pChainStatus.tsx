/**
 * P2pChainStatus — chain visualization and status display for P2P Quick Discussion runs.
 * Shows the hop chain (initiator -> targets -> initiator) with status icons and a cancel button.
 */
import { useMemo } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { ConfirmButton } from './ConfirmButton.js';
import { mapP2pStatusToUiState } from '@shared/p2p-status.js';

interface Target {
  session: string;
  mode: string;
}

interface P2pRun {
  id: string;
  initiator_session: string;
  remaining_targets: string;
  current_target_session: string | null;
  status: string;
  result_summary: string | null;
  error: string | null;
  mode_key: string;
  initiator_label?: string | null;
  current_target_label?: string | null;
  current_round?: number;
  total_rounds?: number;
  completed_hops_count?: number;
  total_count?: number;
}

interface P2pChainStatusProps {
  run: P2pRun;
  onCancel: (runId: string) => void;
}

// ── Status helpers ─────────────────────────────────────────────────────────

type StatusCategory = 'completed' | 'failed' | 'active' | 'queued';

function categorize(status: string): StatusCategory {
  const uiState = mapP2pStatusToUiState(status);
  if (uiState === 'done') return 'completed';
  if (uiState === 'failed') return 'failed';
  if (uiState === 'running') return 'active';
  return 'queued';
}

const STATUS_COLORS: Record<StatusCategory, string> = {
  completed: 'var(--light-success, #4ade80)',
  failed: 'var(--light-danger, #f87171)',
  active: 'var(--light-warn, #facc15)',
  queued: 'var(--light-text-muted, #64748b)',
};

const STATUS_BORDER_COLORS: Record<StatusCategory, string> = {
  completed: 'rgba(74, 222, 128, 0.2)',
  failed: 'rgba(248, 113, 113, 0.2)',
  active: 'rgba(250, 204, 21, 0.2)',
  queued: 'rgba(100, 116, 139, 0.2)',
};

const STATUS_ICON: Record<StatusCategory, string> = {
  completed: '\u2713',   // checkmark
  failed: '\u2717',      // x mark
  active: '\u23f3',      // hourglass
  queued: '\u25cb',      // open circle
};

function isActive(status: string): boolean {
  return status === 'queued' || mapP2pStatusToUiState(status) === 'running';
}

// ── Styles ─────────────────────────────────────────────────────────────────

const containerStyle: Record<string, string | number> = {
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.045))',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
  borderRadius: 8,
  padding: '10px 14px',
  fontSize: 13,
  color: 'var(--light-text, #e2e8f0)',
};

const chainRowStyle: Record<string, string | number> = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  flexWrap: 'wrap',
  marginBottom: 8,
  fontSize: 12,
  lineHeight: '22px',
};

const hopStyle: Record<string, string | number> = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 3,
  padding: '1px 6px',
  borderRadius: 4,
  background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.06))',
  border: '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
  whiteSpace: 'nowrap',
};

const arrowStyle: Record<string, string | number> = {
  color: 'var(--light-text-muted, #475569)',
  fontSize: 11,
  margin: '0 2px',
};

const badgeStyle = (cat: StatusCategory): Record<string, string | number> => ({
  display: 'inline-block',
  padding: '1px 8px',
  borderRadius: 9999,
  fontSize: 11,
  fontWeight: 600,
  background: cat === 'completed' ? 'rgba(74, 222, 128, 0.15)'
    : cat === 'failed' ? 'rgba(248, 113, 113, 0.15)'
    : cat === 'active' ? 'rgba(250, 204, 21, 0.15)'
    : 'rgba(100, 116, 139, 0.15)',
  color: STATUS_COLORS[cat],
  border: `1px solid ${STATUS_BORDER_COLORS[cat]}`,
});

const cancelBtnStyle: Record<string, string | number> = {
  padding: '3px 10px',
  borderRadius: 6,
  border: '1px solid var(--light-danger, #ef4444)',
  background: 'var(--light-danger-bg, rgba(239, 68, 68, 0.1))',
  color: 'var(--light-danger, #f87171)',
  fontSize: 12,
  cursor: 'pointer',
  marginLeft: 8,
};

const resultStyle: Record<string, string | number> = {
  marginTop: 6,
  padding: '6px 8px',
  background: 'var(--light-bg, #080b10)',
  borderRadius: 4,
  fontSize: 12,
  color: 'var(--light-text-muted, #94a3b8)',
  whiteSpace: 'pre-wrap',
  maxHeight: 120,
  overflowY: 'auto',
  lineHeight: 1.4,
};

const errorStyle: Record<string, string | number> = {
  ...resultStyle,
  color: 'var(--light-danger, #f87171)',
  borderLeft: '2px solid var(--light-danger, #ef4444)',
};

// ── Helpers ────────────────────────────────────────────────────────────────

function shortSession(name: string): string {
  const parts = name.split('_');
  return parts[parts.length - 1] || name;
}

function parseTargets(json: string): Target[] {
  try {
    return JSON.parse(json) as Target[];
  } catch {
    return [];
  }
}

// ── Component ──────────────────────────────────────────────────────────────

export function P2pChainStatus({ run, onCancel }: P2pChainStatusProps) {
  const { t } = useTranslation();
  const cat = categorize(run.status);

  const remaining = useMemo(() => {
    return parseTargets(run.remaining_targets);
  }, [run.remaining_targets]);

  const initiatorDisplay = run.initiator_label || shortSession(run.initiator_session);
  const currentTargetDisplay = run.current_target_label || (run.current_target_session ? shortSession(run.current_target_session) : null);

  // Build chain nodes: initiator -> each target -> initiator (return)
  const chainNodes = useMemo(() => {
    const nodes: Array<{ label: string; mode?: string; icon: string; color: string; borderColor?: string }> = [];

    // Initiator (start)
    nodes.push({
      label: initiatorDisplay,
      icon: '',
      color: 'var(--light-info, #60a5fa)',
      borderColor: 'rgba(96, 165, 250, 0.4)',
    });

    // Current target (if any)
    if (run.current_target_session) {
      const isCurrent = cat === 'active';
      nodes.push({
        label: currentTargetDisplay || shortSession(run.current_target_session),
        mode: run.mode_key,
        icon: isCurrent ? STATUS_ICON.active : STATUS_ICON.completed,
        color: isCurrent ? STATUS_COLORS.active : STATUS_COLORS.completed,
        borderColor: isCurrent ? 'rgba(250, 204, 21, 0.4)' : 'rgba(74, 222, 128, 0.4)',
      });
    }

    // Remaining targets
    for (const tgt of remaining) {
      nodes.push({
        label: shortSession(tgt.session),
        mode: tgt.mode,
        icon: STATUS_ICON.queued,
        color: STATUS_COLORS.queued,
        borderColor: 'rgba(100, 116, 139, 0.4)',
      });
    }

    // Return to initiator
    nodes.push({
      label: initiatorDisplay,
      icon: cat === 'completed' ? STATUS_ICON.completed : STATUS_ICON.queued,
      color: cat === 'completed' ? STATUS_COLORS.completed : STATUS_COLORS.queued,
      borderColor: cat === 'completed' ? 'rgba(74, 222, 128, 0.4)' : 'rgba(100, 116, 139, 0.4)',
    });

    return nodes;
  }, [run, cat, remaining, initiatorDisplay, currentTargetDisplay]);

  return (
    <div style={containerStyle}>
      {/* Chain visualization */}
      <div style={chainRowStyle}>
        {chainNodes.map((node, idx) => (
          <>
            {idx > 0 && <span style={arrowStyle}>&rarr;</span>}
            <span style={{ ...hopStyle, borderColor: node.borderColor }}>
              {node.icon && <span style={{ color: node.color, fontSize: 11 }}>{node.icon}</span>}
              <span style={{ fontWeight: 500 }}>{node.label}</span>
              {node.mode && (
                <span style={{ color: 'var(--light-text-muted, #64748b)', fontSize: 10, marginLeft: 2 }}>
                  ({t(`p2p.mode.${node.mode}`, node.mode)})
                </span>
              )}
            </span>
          </>
        ))}
      </div>

      {/* Status badge + round/hop progress + cancel */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={badgeStyle(cat)}>{run.status}</span>
        {run.total_rounds != null && run.total_rounds > 0 && (
          <span style={{ fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>
            {t('p2p.chain.round', { current: run.current_round ?? 1, total: run.total_rounds, defaultValue: 'Round {{current}}/{{total}}' })}
            {run.total_count != null && run.total_count > 2 && (
              <> · {t('p2p.chain.hop', { completed: run.completed_hops_count ?? 0, total: run.total_count - 2, defaultValue: 'Hop {{completed}}/{{total}}' })}</>
            )}
          </span>
        )}
        {/* Was an inline copy of this, with useState/useEffect called inside a
            conditional IIFE in JSX -- so the hooks ran or did not depending on
            run.status, and the hook order broke the moment a rendered run went
            inactive. One component, invoked unconditionally. */}
        {isActive(run.status) && (
          <ConfirmButton
            label={t('common.cancel', 'Cancel')}
            confirmLabel={t('p2p.confirm_cancel')}
            onConfirm={() => onCancel(run.id)}
            style={cancelBtnStyle}
            confirmStyle={{ ...cancelBtnStyle, background: 'rgba(239, 68, 68, 0.3)', borderColor: 'var(--light-danger, #ef4444)' }}
          />
        )}
      </div>

      {/* Result summary */}
      {run.result_summary && cat === 'completed' && (
        <div style={resultStyle}>{run.result_summary}</div>
      )}

      {/* Error */}
      {run.error && cat === 'failed' && (
        <div style={errorStyle}>{run.error}</div>
      )}
    </div>
  );
}
