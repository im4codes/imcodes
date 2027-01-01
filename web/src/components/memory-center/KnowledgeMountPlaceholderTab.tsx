import { useTranslation } from 'react-i18next';

export function KnowledgeMountPlaceholderTab() {
  const { t } = useTranslation();
  return (
    <div class="mc-empty-card" data-testid="mc-knowledge-placeholder">
      <div class="mc-empty-icon" aria-hidden="true">📚</div>
      <h3 class="mc-empty-title">{t('memoryCenter.knowledgeTitle')}</h3>
      <p class="mc-empty-desc">{t('memoryCenter.knowledgeDesc')}</p>
      <span class="mc-badge mc-badge-muted">{t('memoryCenter.phase2Badge')}</span>
    </div>
  );
}
