import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { MAX_MULTI_ACCOUNTS, type SavedAccountInfo } from '@shared/multi-account.js';

export interface AccountSwitcherProps {
  accounts: SavedAccountInfo[];
  activeUserId: string | null;
  maxAccounts?: number;
  loading?: boolean;
  switchingUserId?: string | null;
  error?: string | null;
  compact?: boolean;
  onSwitchAccount: (userId: string) => void | Promise<void>;
  onAddAccount: () => void;
  onSignOutAccount: (userId: string) => void | Promise<void>;
  onSignOutAll: () => void | Promise<void>;
}

function accountPrimaryLabel(account: SavedAccountInfo): string {
  const display = account.displayName?.trim();
  if (display) return display;
  const user = account.username?.trim();
  if (user) return user;
  return account.userId;
}

function accountInitials(label: string): string {
  const parts = label.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return label.trim().slice(0, 2).toUpperCase() || '?';
}

export function AccountSwitcher({
  accounts,
  activeUserId,
  maxAccounts = MAX_MULTI_ACCOUNTS,
  loading = false,
  switchingUserId = null,
  error = null,
  compact = false,
  onSwitchAccount,
  onAddAccount,
  onSignOutAccount,
  onSignOutAll,
}: AccountSwitcherProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(!compact);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!compact || !open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [compact, open]);

  const activeAccount =
    accounts.find((a) => a.isActive || a.userId === activeUserId)
    ?? accounts[0]
    ?? null;
  const atLimit = accounts.length >= maxAccounts;
  const busy = loading || Boolean(switchingUserId);

  const renderAccountRow = (account: SavedAccountInfo) => {
    const label = accountPrimaryLabel(account);
    const secondary = account.username && account.displayName && account.username !== account.displayName
      ? `@${account.username}`
      : null;
    const isCurrent = account.isActive || account.userId === activeUserId;
    const isSwitchingThis = switchingUserId === account.userId;

    return (
      <div
        key={account.userId}
        data-testid={`account-row-${account.userId}`}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: compact ? '6px 8px' : '8px 10px',
          borderRadius: 6,
          background: isCurrent ? 'var(--light-bg-active, rgba(56, 189, 248, 0.16))' : 'var(--light-bg-subtle, rgba(255, 255, 255, 0.045))',
          border: isCurrent ? '1px solid var(--light-info, rgba(56, 189, 248, 0.45))' : '1px solid var(--light-border, rgba(255, 255, 255, 0.12))',
        }}
      >
        <button
          type="button"
          data-testid={`switch-account-${account.userId}`}
          disabled={busy || isCurrent}
          onClick={() => {
            if (!isCurrent && !busy) {
              if (compact) setOpen(false);
              void onSwitchAccount(account.userId);
            }
          }}
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            background: 'none',
            border: 'none',
            padding: 0,
            color: 'var(--light-text, #e2e8f0)',
            cursor: isCurrent ? 'default' : (busy ? 'wait' : 'pointer'),
            textAlign: 'left',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: isCurrent ? '#2563eb' : 'var(--light-bg-muted, #334155)',
              color: isCurrent ? '#f8fafc' : 'var(--light-text, #f8fafc)',
              fontSize: 11,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {accountInitials(label)}
          </span>
          <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
            <span style={{ fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {label}
            </span>
            {(secondary || account.enterprise?.enterpriseName) && (
              <span style={{ fontSize: 10, color: 'var(--light-text-muted, #94a3b8)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {secondary ?? ''}
                {secondary && account.enterprise?.enterpriseName ? ' · ' : ''}
                {account.enterprise?.enterpriseName ?? ''}
              </span>
            )}
          </span>
          {isSwitchingThis ? (
            <span style={{ fontSize: 10, color: 'var(--light-info, #60a5fa)', flexShrink: 0 }}>{t('common.loading')}</span>
          ) : isCurrent ? (
            <span style={{ fontSize: 10, color: 'var(--light-success, #4ade80)', fontWeight: 600, flexShrink: 0 }}>
              {t('account.active_badge')}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          data-testid={`sign-out-account-${account.userId}`}
          disabled={busy}
          title={t('account.sign_out_account')}
          aria-label={t('account.sign_out_account')}
          onClick={(e) => {
            e.stopPropagation();
            if (!busy) {
              if (compact) setOpen(false);
              void onSignOutAccount(account.userId);
            }
          }}
          style={{
            background: 'none',
            border: '1px solid transparent',
            borderRadius: 4,
            color: 'var(--light-text-muted, #94a3b8)',
            cursor: busy ? 'wait' : 'pointer',
            fontSize: 11,
            padding: '2px 6px',
            flexShrink: 0,
          }}
        >
          ✕
        </button>
      </div>
    );
  };

  const body = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--light-text-muted, #94a3b8)' }}>
        <span>{t('account.accounts_title')}</span>
        <span>{accounts.length}/{maxAccounts}</span>
      </div>

      {error && (
        <div role="alert" style={{ fontSize: 11, color: 'var(--light-danger, #f87171)', padding: '4px 6px', borderRadius: 4, background: 'var(--light-danger-bg, rgba(248, 113, 113, 0.12))' }}>
          {error}
        </div>
      )}

      {accounts.length === 0 ? (
        <div style={{ fontSize: 11, color: 'var(--light-text-muted, #64748b)', padding: '4px 0' }}>
          {t('account.no_saved_accounts')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          {accounts.map(renderAccountRow)}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
        <button
          type="button"
          class="btn btn-secondary"
          data-testid="add-account-btn"
          disabled={busy || atLimit}
          title={atLimit ? t('account.max_accounts_reached', { max: maxAccounts }) : t('account.add_account')}
          onClick={() => {
            if (compact) setOpen(false);
            onAddAccount();
          }}
          style={{ flex: 1, fontSize: 11, padding: '5px 8px' }}
        >
          {atLimit ? t('account.max_accounts_reached', { max: maxAccounts }) : t('account.add_account')}
        </button>
        {activeUserId && (
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="sign-out-current-btn"
            disabled={busy}
            onClick={() => {
              if (compact) setOpen(false);
              void onSignOutAccount(activeUserId);
            }}
            style={{ fontSize: 11, padding: '5px 8px' }}
          >
            {t('account.sign_out')}
          </button>
        )}
        {accounts.length > 1 && (
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="sign-out-all-btn"
            disabled={busy}
            onClick={() => {
              if (compact) setOpen(false);
              void onSignOutAll();
            }}
            style={{ fontSize: 11, padding: '5px 8px', color: 'var(--light-danger, #fca5a5)' }}
          >
            {t('account.sign_out_all')}
          </button>
        )}
      </div>
    </div>
  );

  if (!compact) {
    return (
      <div ref={rootRef} data-testid="account-switcher">
        {body}
      </div>
    );
  }

  const triggerLabel = activeAccount ? accountPrimaryLabel(activeAccount) : t('account.accounts_title');

  return (
    <div ref={rootRef} data-testid="account-switcher" style={{ position: 'relative', width: '100%' }}>
      <button
        type="button"
        data-testid="account-switcher-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 8px',
          borderRadius: 6,
          background: 'var(--light-bg-subtle, rgba(255, 255, 255, 0.06))',
          border: '1px solid var(--light-border, rgba(255, 255, 255, 0.14))',
          color: 'var(--light-text, #e2e8f0)',
          cursor: 'pointer',
          textAlign: 'left',
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 24,
            height: 24,
            borderRadius: '50%',
            background: '#2563eb',
            color: '#f8fafc',
            fontSize: 10,
            fontWeight: 600,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          {accountInitials(triggerLabel)}
        </span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <span style={{ fontSize: 11, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {triggerLabel}
          </span>
          <span style={{ fontSize: 10, color: 'var(--light-text-muted, #94a3b8)' }}>
            {accounts.length > 1
              ? t('account.switch_count_hint', { count: accounts.length })
              : t('account.switch_account')}
          </span>
        </span>
        <span aria-hidden="true" style={{ fontSize: 10, color: 'var(--light-text-muted, #94a3b8)' }}>{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <div
          data-testid="account-switcher-popover"
          style={{
            marginTop: 6,
            padding: 8,
            borderRadius: 8,
            background: 'var(--light-bg-elevated, #14181f)',
            border: '1px solid var(--light-border, rgba(255, 255, 255, 0.16))',
            boxShadow: 'var(--light-shadow-md, 0 8px 24px rgba(0, 0, 0, 0.35))',
          }}
        >
          {body}
        </div>
      )}
    </div>
  );
}
