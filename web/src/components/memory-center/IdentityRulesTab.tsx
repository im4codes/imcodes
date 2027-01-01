import { useTranslation } from 'react-i18next';

export interface IdentityRulesTabProps {
  onOpenIdentityEditor?: () => void;
}

export function IdentityRulesTab({ onOpenIdentityEditor }: IdentityRulesTabProps) {
  const { t } = useTranslation();
  const scopes = [
    { key: 'user', title: t('memoryCenter.identityUserTitle'), desc: t('memoryCenter.identityUserDesc') },
    { key: 'org', title: t('memoryCenter.identityOrgTitle'), desc: t('memoryCenter.identityOrgDesc') },
    { key: 'project', title: t('memoryCenter.identityProjectTitle'), desc: t('memoryCenter.identityProjectDesc') },
    { key: 'session', title: t('memoryCenter.identitySessionTitle'), desc: t('memoryCenter.identitySessionDesc') },
  ];

  return (
    <div class="mc-section-stack" data-testid="mc-identity-tab">
      <div class="mc-info-banner">
        <p class="mc-info-text">{t('memoryCenter.identityIntro')}</p>
        {onOpenIdentityEditor && (
          <button
            type="button"
            class="mc-btn mc-btn-primary mc-btn-sm"
            data-testid="mc-open-identity-editor"
            onClick={onOpenIdentityEditor}
          >
            {t('memoryCenter.openIdentityEditor')}
          </button>
        )}
      </div>
      <div class="mc-scope-grid">
        {scopes.map((s) => (
          <div key={s.key} class="mc-scope-card">
            <h4 class="mc-scope-card-title">{s.title}</h4>
            <p class="mc-scope-card-desc">{s.desc}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
