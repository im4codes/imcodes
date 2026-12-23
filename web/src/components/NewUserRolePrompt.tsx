import { useEffect } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { NON_DEVELOPER_MODE_PREF_VALUES } from '@shared/non-developer-mode.js';
import type { OnboardingRole } from '../onboarding.js';

interface Props {
  open: boolean;
  onSelectRole: (role: OnboardingRole) => void;
  onDisable: () => void;
  onLater: () => void;
}

export function NewUserRolePrompt({ open, onSelectRole, onDisable, onLater }: Props) {
  const { t } = useTranslation();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onLater();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onLater]);

  if (!open) return null;

  return (
    <div class="ask-dialog-overlay" onClick={onLater}>
      <div
        class="ask-dialog onboarding-choice-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-role-prompt-title"
        data-testid="onboarding-role-prompt"
        onClick={(e) => e.stopPropagation()}
      >
        <div id="onboarding-role-prompt-title" class="onboarding-choice-title">
          {t('onboarding.prompt.title')}
        </div>
        <div class="onboarding-choice-body">
          <div>{t('onboarding.prompt.subtitle')}</div>
        </div>

        <div class="onboarding-role-grid">
          <button
            type="button"
            class="onboarding-role-card"
            data-testid="onboarding-role-developer"
            onClick={() => onSelectRole(NON_DEVELOPER_MODE_PREF_VALUES.DEVELOPER)}
          >
            <div class="onboarding-role-card-head">
              <span class="onboarding-role-card-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="16 18 22 12 16 6" />
                  <polyline points="8 6 2 12 8 18" />
                </svg>
              </span>
              <span class="onboarding-role-card-title">{t('onboarding.prompt.role_developer_title')}</span>
            </div>
            <div class="onboarding-role-card-desc">{t('onboarding.prompt.role_developer_desc')}</div>
            <div class="onboarding-role-card-badge">{t('onboarding.prompt.role_developer_rec')}</div>
            <div class="onboarding-role-card-cta">{t('onboarding.prompt.role_developer_cta')}</div>
          </button>

          <button
            type="button"
            class="onboarding-role-card"
            data-testid="onboarding-role-non-developer"
            onClick={() => onSelectRole(NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER)}
          >
            <div class="onboarding-role-card-head">
              <span class="onboarding-role-card-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <line x1="8" y1="13" x2="16" y2="13" />
                  <line x1="8" y1="17" x2="13" y2="17" />
                </svg>
              </span>
              <span class="onboarding-role-card-title">{t('onboarding.prompt.role_non_developer_title')}</span>
            </div>
            <div class="onboarding-role-card-desc">{t('onboarding.prompt.role_non_developer_desc')}</div>
            <div class="onboarding-role-card-badge">{t('onboarding.prompt.role_non_developer_rec')}</div>
            <div class="onboarding-role-card-cta">{t('onboarding.prompt.role_non_developer_cta')}</div>
          </button>
        </div>

        <div class="onboarding-role-note">{t('onboarding.prompt.settings_note')}</div>

        <div class="ask-actions onboarding-choice-actions">
          <button
            type="button"
            class="ask-btn-cancel"
            data-testid="onboarding-prompt-disable"
            onClick={onDisable}
          >
            {t('onboarding.prompt.expert')}
          </button>
          <button
            type="button"
            class="ask-btn-cancel"
            data-testid="onboarding-prompt-later"
            onClick={onLater}
          >
            {t('onboarding.prompt.later')}
          </button>
        </div>
      </div>
    </div>
  );
}
