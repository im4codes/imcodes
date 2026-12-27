import { useSyncExternalStore } from 'preact/compat';
import { useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY,
  DEFAULT_UI_TREE_BLOCKLIST_APPS,
  UI_TREE_BLOCKLIST_MAX_APP_LENGTH,
  UI_TREE_BLOCKLIST_MAX_APPS,
  normalizeUiTreeAppIdentifier,
  parseStoredUiTreeBlocklistPref,
  serializeUiTreeBlocklistPref,
  type UiTreeBlocklistPrefPayload,
} from '@shared/computer-use.js';
import { usePref } from '../hooks/usePref.js';
import { isImeComposingKeyEvent } from '../ime-keyboard.js';
import { registerAuthScopedCleanup } from '../stores/auth-scope.js';

let sharedSavingCount = 0;
let sharedSaveEpoch = 0;
const sharedSavingListeners = new Set<() => void>();
let sharedSavingCleanupRegistered = false;

function notifySharedSaving(): void {
  for (const listener of sharedSavingListeners) listener();
}

function ensureSharedSavingCleanup(): void {
  if (sharedSavingCleanupRegistered) return;
  sharedSavingCleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    sharedSaveEpoch += 1;
    if (sharedSavingCount !== 0) {
      sharedSavingCount = 0;
      notifySharedSaving();
    }
  });
}

function subscribeSharedSaving(listener: () => void): () => void {
  ensureSharedSavingCleanup();
  sharedSavingListeners.add(listener);
  return () => { sharedSavingListeners.delete(listener); };
}

function getSharedSaving(): boolean {
  return sharedSavingCount > 0;
}

export interface UiTreeBlocklistSectionProps {
  compact?: boolean;
}

export function UiTreeBlocklistSection({ compact = false }: UiTreeBlocklistSectionProps) {
  const { t } = useTranslation();
  const pref = usePref<UiTreeBlocklistPrefPayload>(COMPUTER_USE_UI_TREE_BLOCKLIST_PREF_KEY);
  const [input, setInput] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const saving = useSyncExternalStore(subscribeSharedSaving, getSharedSaving);

  const apps = useMemo(
    () => parseStoredUiTreeBlocklistPref(pref.rawValue),
    [pref.rawValue],
  );
  const canMutate = pref.loaded && !pref.error && !saving;

  const isDefault = useMemo(
    () => apps.length === DEFAULT_UI_TREE_BLOCKLIST_APPS.length
      && apps.every((app, idx) => (
        normalizeUiTreeAppIdentifier(app) === normalizeUiTreeAppIdentifier(DEFAULT_UI_TREE_BLOCKLIST_APPS[idx]!)
      )),
    [apps],
  );

  const persistApps = async (nextApps: readonly string[]): Promise<boolean> => {
    if (!pref.loaded || pref.error || sharedSavingCount > 0) return false;
    ensureSharedSavingCleanup();
    const saveEpoch = sharedSaveEpoch;
    sharedSavingCount += 1;
    notifySharedSaving();
    setErrorMsg(null);
    try {
      await pref.save(serializeUiTreeBlocklistPref(nextApps), { rollbackOnError: true });
      return true;
    } catch {
      if (sharedSaveEpoch === saveEpoch) {
        setErrorMsg(t('settings.ui_tree_blocklist.error_save_failed'));
      }
      return false;
    } finally {
      if (sharedSaveEpoch === saveEpoch) {
        sharedSavingCount = Math.max(0, sharedSavingCount - 1);
        notifySharedSaving();
      }
    }
  };

  const handleAdd = async () => {
    if (!canMutate) return;
    const trimmed = input.trim();
    const norm = normalizeUiTreeAppIdentifier(trimmed);
    if (!trimmed || !norm) {
      setErrorMsg(t('settings.ui_tree_blocklist.error_empty'));
      return;
    }
    if (trimmed.length > UI_TREE_BLOCKLIST_MAX_APP_LENGTH) {
      setErrorMsg(t('settings.ui_tree_blocklist.error_too_long', { max: UI_TREE_BLOCKLIST_MAX_APP_LENGTH }));
      return;
    }
    if (apps.length >= UI_TREE_BLOCKLIST_MAX_APPS) {
      setErrorMsg(t('settings.ui_tree_blocklist.error_max_count', { max: UI_TREE_BLOCKLIST_MAX_APPS }));
      return;
    }
    if (apps.some((existing) => normalizeUiTreeAppIdentifier(existing) === norm)) {
      setErrorMsg(t('settings.ui_tree_blocklist.error_duplicate', { app: trimmed }));
      return;
    }
    const nextApps = [...apps, trimmed];
    const ok = await persistApps(nextApps);
    if (ok) setInput('');
  };

  const handleRemove = async (targetApp: string) => {
    if (!canMutate) return;
    const targetNorm = normalizeUiTreeAppIdentifier(targetApp);
    const nextApps = apps.filter((existing) => normalizeUiTreeAppIdentifier(existing) !== targetNorm);
    await persistApps(nextApps);
  };

  const handleReset = async () => {
    if (!canMutate) return;
    await persistApps(DEFAULT_UI_TREE_BLOCKLIST_APPS);
  };

  const body = (
    <>
      <p style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: '13px', lineHeight: 1.5, marginTop: 0, marginBottom: '12px' }}>
        {t('settings.ui_tree_blocklist.hint')}
      </p>

      <div
        aria-busy={!pref.loaded && !pref.error ? 'true' : undefined}
        style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '12px', opacity: pref.loaded ? 1 : 0.6 }}
      >
        {apps.length === 0 ? (
          <span
            data-testid="ui-tree-blocklist-empty"
            style={{ color: 'var(--light-text-muted, #94a3b8)', fontSize: '13px' }}
          >
            {t('settings.ui_tree_blocklist.empty')}
          </span>
        ) : (
          apps.map((app) => (
            <span
              key={normalizeUiTreeAppIdentifier(app)}
              data-testid={`ui-tree-blocklist-chip-${app}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '13px',
                background: 'var(--light-surface-2, rgba(148, 163, 184, 0.14))',
                border: '1px solid var(--light-border, rgba(148, 163, 184, 0.28))',
                color: 'var(--light-text, #e2e8f0)',
              }}
            >
              <span>{app}</span>
              <button
                type="button"
                data-testid={`ui-tree-blocklist-remove-${app}`}
                aria-label={t('settings.ui_tree_blocklist.remove_aria', { app })}
                disabled={!canMutate}
                onClick={() => { void handleRemove(app); }}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: !canMutate ? 'not-allowed' : 'pointer',
                  padding: 0,
                  fontSize: '14px',
                  lineHeight: 1,
                  opacity: !canMutate ? 0.5 : 0.85,
                }}
              >
                ×
              </button>
            </span>
          ))
        )}
      </div>

      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          type="text"
          data-testid="ui-tree-blocklist-input"
          value={input}
          disabled={!canMutate}
          placeholder={t('settings.ui_tree_blocklist.placeholder')}
          onInput={(e) => {
            setInput((e.target as HTMLInputElement).value);
            if (errorMsg) setErrorMsg(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposingKeyEvent(e)) {
              e.preventDefault();
              void handleAdd();
            }
          }}
          class="settings-input"
          style={{ marginBottom: 0, flex: '1 1 180px', minWidth: 0 }}
          autoCapitalize="none"
          autoCorrect="off"
          spellcheck={false}
        />
        <button
          type="button"
          data-testid="ui-tree-blocklist-add"
          disabled={!canMutate}
          onClick={() => { void handleAdd(); }}
          class="settings-btn-primary"
          style={{ whiteSpace: 'nowrap', flexShrink: 0, opacity: !canMutate ? 0.5 : 1 }}
        >
          {t('settings.ui_tree_blocklist.add')}
        </button>
        <button
          type="button"
          data-testid="ui-tree-blocklist-reset"
          disabled={!canMutate || isDefault}
          onClick={() => { void handleReset(); }}
          class="settings-btn-secondary"
          style={{ whiteSpace: 'nowrap', flexShrink: 0, opacity: (!canMutate || isDefault) ? 0.5 : 1 }}
        >
          {t('settings.ui_tree_blocklist.reset_default')}
        </button>
      </div>

      {errorMsg && (
        <div
          role="alert"
          data-testid="ui-tree-blocklist-error"
          style={{ marginTop: '8px', fontSize: '13px', color: 'var(--light-danger, #f87171)' }}
        >
          {errorMsg}
        </div>
      )}
    </>
  );

  if (compact) {
    return (
      <details
        class="settings-card"
        data-testid="ui-tree-blocklist-section"
        style={{ marginTop: '12px' }}
      >
        <summary
          class="settings-card-heading"
          style={{ cursor: 'pointer', marginBottom: 0, listStylePosition: 'inside' }}
        >
          {t('settings.ui_tree_blocklist.title')}
        </summary>
        <div style={{ marginTop: '10px' }}>
          {body}
        </div>
      </details>
    );
  }

  return (
    <div class="settings-card" data-testid="ui-tree-blocklist-section">
      <h2 class="settings-card-heading">
        {t('settings.ui_tree_blocklist.title')}
      </h2>
      {body}
    </div>
  );
}
