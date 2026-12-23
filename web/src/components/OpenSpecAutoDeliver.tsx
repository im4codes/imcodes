import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { validateOpenSpecChangeSlug } from '@shared/openspec-auto-deliver.js';
import { PREF_KEY_OPENSPEC_AUTO_DELIVER_AUTO_COMMIT_PUSH } from '../constants/prefs.js';
import { parseBooleanish, usePref } from '../hooks/usePref.js';

export interface OpenSpecAutoDeliverLauncherProps {
  open: boolean;
  changeName: string | null;
  dispatching?: boolean;
  onClose: () => void;
  onLaunch: (changeName: string, options: { autoCommitPush: boolean }) => void;
}

export function OpenSpecAutoDeliverLauncher({
  open,
  changeName,
  dispatching = false,
  onClose,
  onLaunch,
}: OpenSpecAutoDeliverLauncherProps) {
  const { t } = useTranslation();
  const autoCommitPushPref = usePref<boolean>(PREF_KEY_OPENSPEC_AUTO_DELIVER_AUTO_COMMIT_PUSH, { parse: parseBooleanish });
  const [autoCommitPush, setAutoCommitPush] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setValidationError(null);
    setAutoCommitPush(autoCommitPushPref.value === true);
  }, [open, changeName, autoCommitPushPref.value]);

  if (!open || !changeName) return null;

  const slugResult = validateOpenSpecChangeSlug(changeName);
  const errorMessage = validationError ?? (slugResult.ok ? null : t('openspec.auto.invalid_change_name'));

  const handleToggleAutoCommitPush = (checked: boolean) => {
    setAutoCommitPush(checked);
    void autoCommitPushPref.save(checked);
  };

  const handleSubmit = () => {
    if (!slugResult.ok) {
      setValidationError(t('openspec.auto.invalid_change_name'));
      return;
    }
    setValidationError(null);
    onLaunch(slugResult.value, { autoCommitPush });
  };

  return (
    <div
      class="openspec-auto-launcher-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('openspec.auto.launcher_title')}
      data-testid="openspec-auto-launcher"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div class="openspec-auto-launcher">
        <div class="openspec-auto-launcher-header">
          <div>
            <div class="openspec-auto-launcher-title">{t('openspec.auto.launcher_title')}</div>
            <div class="openspec-auto-launcher-change">{changeName}</div>
          </div>
          <button
            type="button"
            class="openspec-auto-close-btn"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <p class="openspec-auto-launcher-desc" style={{ margin: '8px 0 12px', fontSize: 13, lineHeight: 1.5 }}>
          {t('openspec.auto.task_handoff_desc')}
        </p>

        <label class="openspec-auto-checkbox">
          <input
            type="checkbox"
            checked={autoCommitPush}
            data-testid="openspec-auto-commit-push-checkbox"
            onChange={(event) => handleToggleAutoCommitPush((event.currentTarget as HTMLInputElement).checked)}
          />
          <span>{t('openspec.auto.auto_commit_push')}</span>
        </label>

        {errorMessage && (
          <div class="openspec-auto-error" role="alert" data-testid="openspec-auto-error">
            {errorMessage}
          </div>
        )}

        <div class="openspec-auto-launcher-actions">
          <button type="button" class="btn btn-secondary" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            class="btn btn-primary"
            data-testid="openspec-auto-dispatch-btn"
            disabled={!slugResult.ok || dispatching}
            onClick={handleSubmit}
          >
            {t('openspec.auto.dispatch_to_tasks')}
          </button>
        </div>
      </div>
    </div>
  );
}
