import { useTranslation } from 'react-i18next';

export interface AutoHistoryTabProps {
  onOpenLegacyHistory?: () => void;
}

export function AutoHistoryTab({ onOpenLegacyHistory }: AutoHistoryTabProps) {
  const { t } = useTranslation();
  return (
    <div class="mc-empty-card" data-testid="mc-history-tab">
      <div class="mc-empty-icon" aria-hidden="true">🕒</div>
      <h3 class="mc-empty-title">{t('memoryCenter.historyTitle')}</h3>
      <p class="mc-empty-desc">{t('memoryCenter.historyDesc')}</p>
      {onOpenLegacyHistory && (
        <button
          type="button"
          class="mc-btn mc-btn-secondary mc-btn-sm"
          data-testid="mc-open-legacy-history"
          onClick={onOpenLegacyHistory}
        >
          {t('memoryCenter.openLegacyHistory')}
        </button>
      )}
    </div>
  );
}
