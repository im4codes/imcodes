import { useTranslation } from 'react-i18next';
import { useSessionRepoContext } from '../session-repo-context-store.js';

interface Props {
  sessionId?: string | null;
  projectDir?: string | null;
  serverId?: string | null;
  onOpenRepo?: () => void;
  className?: string;
}

export function SessionRepoBranchSummary({ sessionId, projectDir, serverId, onOpenRepo, className }: Props) {
  const { t } = useTranslation();
  const context = useSessionRepoContext(sessionId, projectDir, serverId);
  const branch = context?.currentBranch?.trim();

  if (!branch || !projectDir) return null;

  const handleClick = () => {
    onOpenRepo?.();
  };

  return (
    <span
      class={className}
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        minWidth: 0,
        maxWidth: '100%',
        overflow: 'hidden',
      }}
    >
      <button
        type="button"
        class="session-repo-branch-summary"
        title={t('repo.branch_summary_title', { branch })}
        aria-label={t('repo.branch_summary_label', { branch })}
        onClick={handleClick}
        disabled={!onOpenRepo}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          minWidth: 0,
          maxWidth: 'min(180px, 100%)',
          boxSizing: 'border-box',
          overflow: 'hidden',
          height: 24,
          padding: '0 8px',
          borderRadius: 6,
          border: '1px solid var(--light-border, rgba(255,255,255,0.14))',
          background: 'var(--light-bg-subtle, rgba(255,255,255,0.06))',
          color: 'var(--light-text-secondary, #cbd5e1)',
          fontSize: 11,
          lineHeight: '22px',
          cursor: onOpenRepo ? 'pointer' : 'default',
          opacity: onOpenRepo ? 1 : 0.72,
        }}
      >
        <span aria-hidden="true" style={{ flexShrink: 0, fontSize: 12 }}>⎇</span>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {branch}
        </span>
      </button>
    </span>
  );
}
