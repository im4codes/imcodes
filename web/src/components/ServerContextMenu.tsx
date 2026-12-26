import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  countRemarkCodepoints,
  normalizeServerRemarkInput,
  SERVER_REMARK_MAX_CHARS,
} from '@shared/server-remark.js';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';

interface Props {
  x: number;
  y: number;
  pinned: boolean;
  folded?: boolean;
  pushMuted?: boolean;
  onTogglePin: () => void;
  onToggleFold?: () => void;
  onTogglePushMute?: () => void;
  onRename?: () => void;
  onEditRemark?: () => void;
  onShare?: () => void;
  onOpenSettings?: () => void;
  onUpgrade?: () => void;
  onUpgradeAll?: () => void;
  onDelete?: () => void;
  onClose: () => void;
}

export function ServerContextMenu({
  x,
  y,
  pinned,
  folded = false,
  pushMuted = false,
  onTogglePin,
  onToggleFold,
  onTogglePushMute,
  onRename,
  onEditRemark,
  onShare,
  onOpenSettings,
  onUpgrade,
  onUpgradeAll,
  onDelete,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const handleKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  // Clamp menu to viewport (accounts for optional items)
  const hasOwnerActionsBeforeDelete = Boolean(
    onTogglePushMute || onRename || onEditRemark || onShare || onOpenSettings || onUpgrade || onUpgradeAll,
  );
  const estimatedWidth = onTogglePushMute ? 196 : 160;
  const estimatedHeight =
    40
    + (onToggleFold ? 36 : 0)
    + (onTogglePushMute ? 36 : 0)
    + (onRename ? 36 : 0)
    + (onEditRemark ? 36 : 0)
    + (onShare ? 36 : 0)
    + (onOpenSettings ? 36 : 0)
    + (onUpgrade ? 36 : 0)
    + (onUpgradeAll ? 36 : 0)
    + (onDelete ? (hasOwnerActionsBeforeDelete ? 44 : 36) : 0);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const clamp = () => {
      const { width, height } = menu.getBoundingClientRect();
      const menuWidth = width || estimatedWidth;
      const menuHeight = height || estimatedHeight;
      menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menuWidth - 4))}px`;
      const top = y + menuHeight + 4 <= window.innerHeight ? y : y - menuHeight;
      menu.style.top = `${Math.max(4, Math.min(top, window.innerHeight - menuHeight - 4))}px`;
    };
    clamp();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(clamp);
    observer?.observe(menu);
    window.addEventListener('resize', clamp);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', clamp);
    };
  }, [x, y, estimatedWidth, estimatedHeight]);

  return (
    <div ref={ref} class="server-ctx-menu">
      <button
        class="server-ctx-item"
        data-testid="server-ctx-toggle-pin"
        onClick={() => { onClose(); onTogglePin(); }}
      >
        {t(pinned ? 'server.unpin' : 'server.pin')}
      </button>
      {onToggleFold && (
        <button
          class="server-ctx-item"
          data-testid="server-ctx-toggle-fold"
          onClick={() => { onClose(); onToggleFold(); }}
        >
          {t(folded ? 'server.unfold' : 'server.fold')}
        </button>
      )}
      {onTogglePushMute && (
        <button
          class="server-ctx-item"
          data-testid="server-ctx-toggle-push-mute"
          onClick={() => { onClose(); onTogglePushMute(); }}
        >
          {t(pushMuted ? 'server.unmute_notifications' : 'server.mute_notifications')}
        </button>
      )}
      {onRename && (
        <button class="server-ctx-item" onClick={() => { onClose(); onRename(); }}>
          {t('session.rename')}
        </button>
      )}
      {onEditRemark && (
        <button class="server-ctx-item" data-testid="server-ctx-edit-remark" onClick={() => { onClose(); onEditRemark(); }}>
          {t('server.edit_remark')}
        </button>
      )}
      {onShare && (
        <button class="server-ctx-item" data-testid="server-ctx-share" onClick={() => { onClose(); onShare(); }}>
          {t('share.menu.shareTab')}
        </button>
      )}
      {onOpenSettings && (
        <button class="server-ctx-item" data-testid="server-ctx-settings" onClick={() => { onClose(); onOpenSettings(); }}>
          {t('server.settings')}
        </button>
      )}
      {onUpgrade && (
        <button class="server-ctx-item" onClick={() => { onClose(); onUpgrade(); }}>
          {t('server.upgrade_daemon')}
        </button>
      )}
      {onUpgradeAll && (
        <button class="server-ctx-item" onClick={() => { onClose(); onUpgradeAll(); }}>
          {t('server.upgrade_all')}
        </button>
      )}
      {onDelete && (
        <>
          {hasOwnerActionsBeforeDelete && <div class="menu-divider" />}
          <button class="server-ctx-item server-ctx-item-danger" onClick={() => { onClose(); onDelete(); }}>
            {t('server.delete')}
          </button>
        </>
      )}
    </div>
  );
}

interface RenameServerDialogProps {
  serverName: string;
  onConfirm: (name: string) => Promise<void>;
  onCancel: () => void;
}

export function RenameServerDialog({ serverName, onConfirm, onCancel }: RenameServerDialogProps) {
  const { t } = useTranslation();
  const [name, setName] = useState(serverName);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const trimmedName = name.trim();
  const canSave = trimmedName.length > 0 && trimmedName.length <= 64 && trimmedName !== serverName.trim();

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const cancel = () => {
    if (!savingRef.current) onCancel();
  };

  const save = async () => {
    if (!canSave || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await onConfirm(trimmedName);
    } catch {
      setFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div class="ask-dialog-overlay" onClick={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <form
        class="ask-dialog"
        style={{ maxWidth: 400 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-server-title"
        onSubmit={(e) => { e.preventDefault(); void save(); }}
        onKeyDown={(e) => {
          if (isImeComposingKeyEvent(e)) {
            if (e.key === 'Enter') e.preventDefault();
            return;
          }
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          cancel();
        }}
      >
        <div id="rename-server-title" class="ask-question" style={{ fontWeight: 600 }}>
          {t('server.rename_title')}
        </div>
        <input
          class="ask-custom-input"
          ref={inputRef}
          aria-label={t('server.rename_title')}
          value={name}
          readOnly={saving}
          onInput={(e) => { setName(e.currentTarget.value); setFailed(false); }}
        />
        {failed && <div role="alert" style={{ color: 'var(--light-danger, #fca5a5)' }}>{t('server.rename_failed')}</div>}
        <div class="ask-actions">
          <button type="button" class="ask-btn-cancel" onClick={cancel} disabled={saving}>{t('common.cancel')}</button>
          <button type="submit" class="ask-btn-submit" disabled={!canSave || saving}>
            {t(saving ? 'common.loading' : 'common.save')}
          </button>
        </div>
      </form>
    </div>
  );
}

interface EditServerRemarkDialogProps {
  serverName: string;
  initialRemark?: string | null;
  onConfirm: (remark: string | null) => Promise<void>;
  onCancel: () => void;
}

export function EditServerRemarkDialog({
  serverName,
  initialRemark,
  onConfirm,
  onCancel,
}: EditServerRemarkDialogProps) {
  const { t } = useTranslation();
  const [remark, setRemark] = useState(initialRemark ?? '');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const savingRef = useRef(false);
  const normalized = normalizeServerRemarkInput(remark);
  const trimmedCount = countRemarkCodepoints(remark.trim());
  const initialNormalized = initialRemark?.trim() || null;
  const canSave = normalized.ok && normalized.remark !== initialNormalized;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const cancel = () => {
    if (!savingRef.current) onCancel();
  };

  const submitValue = async (targetRemark: string | null) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await onConfirm(targetRemark);
    } catch {
      setFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div class="ask-dialog-overlay" onClick={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <form
        class="ask-dialog"
        style={{ maxWidth: 400 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-server-remark-title"
        onSubmit={(e) => {
          e.preventDefault();
          if (normalized.ok && canSave) void submitValue(normalized.remark);
        }}
        onKeyDown={(e) => {
          if (isImeComposingKeyEvent(e)) {
            if (e.key === 'Enter') e.preventDefault();
            return;
          }
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          cancel();
        }}
      >
        <div id="edit-server-remark-title" class="ask-question" style={{ fontWeight: 600 }}>
          {t('server.edit_remark_title', { name: serverName })}
        </div>
        <input
          class="ask-custom-input"
          ref={inputRef}
          aria-label={t('server.remark_label')}
          placeholder={t('server.remark_placeholder')}
          value={remark}
          readOnly={saving}
          onInput={(e) => { setRemark(e.currentTarget.value); setFailed(false); }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: !normalized.ok ? 'var(--light-danger, #fca5a5)' : 'var(--light-text-muted, #94a3b8)' }}>
          <span>{!normalized.ok ? t('server.remark_invalid') : ''}</span>
          <span>{trimmedCount}/{SERVER_REMARK_MAX_CHARS}</span>
        </div>
        {failed && <div role="alert" style={{ color: 'var(--light-danger, #fca5a5)' }}>{t('server.remark_failed')}</div>}
        <div class="ask-actions">
          {initialNormalized && (
            <button
              type="button"
              class="ask-btn-cancel"
              data-testid="edit-server-remark-clear"
              disabled={saving}
              onClick={() => { void submitValue(null); }}
            >
              {t('server.remark_clear')}
            </button>
          )}
          <button type="button" class="ask-btn-cancel" onClick={cancel} disabled={saving}>{t('common.cancel')}</button>
          <button type="submit" class="ask-btn-submit" disabled={!canSave || saving}>
            {t(saving ? 'common.loading' : 'common.save')}
          </button>
        </div>
      </form>
    </div>
  );
}

interface DeleteConfirmProps {
  serverName: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function DeleteServerDialog({ serverName, onConfirm, onCancel }: DeleteConfirmProps) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  const match = typed === serverName;

  return (
    <div class="ask-dialog-overlay" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div class="ask-dialog" style={{ maxWidth: 400 }}>
        <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--light-danger, #f87171)' }}>{t('server.delete_title', { name: serverName })}</div>
        <div style={{ fontSize: 13, color: 'var(--light-text-muted, #94a3b8)', lineHeight: 1.6 }}>
          {t('server.delete_warning')}<br />
          <strong style={{ color: 'var(--light-text, #e2e8f0)' }}>{t('server.delete_tmux_note')}</strong>{t('server.delete_tmux_suffix')}
        </div>
        <div style={{ fontSize: 13, color: 'var(--light-text-muted, #94a3b8)', marginBottom: 4 }}>
          {t('server.delete_confirm_prompt')} <code style={{ color: 'var(--light-danger, #f87171)', background: 'var(--light-bg-muted, rgba(255, 255, 255, 0.06))', padding: '2px 6px', borderRadius: 4 }}>{serverName}</code>
        </div>
        <input
          class="ask-custom-input"
          style={{ width: '100%' }}
          placeholder={serverName}
          value={typed}
          onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
          autoFocus
        />
        <div class="ask-actions">
          <button class="ask-btn-cancel" onClick={onCancel}>{t('common.cancel')}</button>
          <button
            class="ask-btn-submit"
            style={{ background: match ? '#ef4444' : '#7f1d1d', opacity: match ? 1 : 0.5, cursor: match ? 'pointer' : 'not-allowed' }}
            disabled={!match}
            onClick={onConfirm}
          >
            {t('server.delete_confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
