/**
 * IdentityQuickTemplates — empty-state helper bar shown above the identity textarea
 * when a non-pair scope is loaded and empty.
 */
import { useTranslation } from 'react-i18next';
import { IDENTITY_QUICK_TEMPLATE_KEYS } from './chat-starter-prompts.js';

export interface IdentityQuickTemplatesProps {
  onInsertTemplate: (templateText: string) => void;
  onGuidedSetup?: () => void;
}

export function IdentityQuickTemplates({
  onInsertTemplate,
  onGuidedSetup,
}: IdentityQuickTemplatesProps) {
  const { t } = useTranslation();

  return (
    <div class="identity-quick-templates" data-testid="identity-quick-templates">
      <div class="identity-quick-templates-head">
        <span class="identity-quick-templates-label">{t('chat_starter.identity_templates.heading')}</span>
        {onGuidedSetup && (
          <button
            type="button"
            class="identity-quick-templates-guided"
            data-testid="identity-guided-setup-btn"
            onClick={onGuidedSetup}
          >
            {t('chat_starter.identity_templates.guided_button')}
          </button>
        )}
      </div>
      <div class="identity-quick-templates-chips">
        {IDENTITY_QUICK_TEMPLATE_KEYS.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            class="identity-quick-templates-chip"
            data-testid={`identity-template-${tpl.id}`}
            onClick={() => onInsertTemplate(t(tpl.textKey))}
          >
            {t(tpl.labelKey)}
          </button>
        ))}
      </div>
    </div>
  );
}
