import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_SMS_SOURCE,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsSource,
} from '@shared/mobile-assistant-sms.js';

export interface MobileAssistantSmsInboxSectionProps {
  messages: MobileAssistantSmsMessage[];
  loading: boolean;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onRefresh: () => void;
  onDelete: (id: string) => Promise<void>;
  onClearAll: () => Promise<void>;
}

function sourceLabelKey(source: MobileAssistantSmsSource): string {
  if (source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH || source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL) {
    return 'mobile_assistant_sms.inbox.source_android';
  }
  if (source === MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT) {
    return 'mobile_assistant_sms.inbox.source_ios_shortcut';
  }
  return 'mobile_assistant_sms.inbox.source_webhook';
}

function formatMessageTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

export function MobileAssistantSmsInboxSection({
  messages,
  loading,
  searchQuery,
  onSearchChange,
  onRefresh,
  onDelete,
  onClearAll,
}: MobileAssistantSmsInboxSectionProps) {
  const { t } = useTranslation();
  const [confirmClear, setConfirmClear] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

  const handleDelete = async (id: string) => {
    setBusyId(id);
    try {
      await onDelete(id);
    } finally {
      setBusyId(null);
    }
  };

  const handleClear = async () => {
    setClearing(true);
    try {
      await onClearAll();
      setConfirmClear(false);
    } finally {
      setClearing(false);
    }
  };

  return (
    <section class="mas-section" data-testid="mas-inbox-section">
      <div class="mas-section-head">
        <div>
          <h3 class="mas-section-title">{t('mobile_assistant_sms.inbox.title')}</h3>
          <p class="mas-section-desc">{t('mobile_assistant_sms.inbox.desc')}</p>
        </div>
        <div class="mas-inbox-head-actions">
          <button
            type="button"
            class="settings-btn-secondary mas-btn-compact"
            data-testid="mas-inbox-refresh-btn"
            disabled={loading}
            onClick={onRefresh}
          >
            {loading ? t('common.loading') : t('mobile_assistant_sms.inbox.refresh')}
          </button>
          {messages.length > 0 && (confirmClear ? (
            <>
              <button
                type="button"
                class="mas-btn-danger mas-btn-compact"
                data-testid="mas-inbox-clear-confirm-btn"
                disabled={clearing}
                onClick={() => void handleClear()}
              >
                {t('mobile_assistant_sms.inbox.confirm_clear')}
              </button>
              <button
                type="button"
                class="settings-btn-secondary mas-btn-compact"
                disabled={clearing}
                onClick={() => setConfirmClear(false)}
              >
                {t('common.cancel')}
              </button>
            </>
          ) : (
            <button
              type="button"
              class="mas-btn-danger mas-btn-compact"
              data-testid="mas-inbox-clear-btn"
              disabled={clearing}
              onClick={() => setConfirmClear(true)}
            >
              {t('mobile_assistant_sms.inbox.clear_all')}
            </button>
          ))}
        </div>
      </div>

      <div class="mas-inbox-search-row">
        <input
          type="search"
          class="mas-input"
          data-testid="mas-inbox-search-input"
          placeholder={t('mobile_assistant_sms.inbox.search_placeholder')}
          value={searchQuery}
          onInput={(e) => onSearchChange((e.currentTarget as HTMLInputElement).value)}
        />
      </div>

      {messages.length === 0 ? (
        <p class="mas-muted" data-testid="mas-inbox-empty">{t('mobile_assistant_sms.inbox.empty')}</p>
      ) : (
        <div class="mas-item-list" data-testid="mas-inbox-list">
          {messages.map((msg) => (
            <div key={msg.id} class="mas-msg-row" data-testid={`mas-inbox-row-${msg.id}`}>
              <div class="mas-msg-top">
                <div class="mas-msg-meta-left">
                  <span class="mas-msg-sender">{msg.sender}</span>
                  <span class="mas-badge">{t(sourceLabelKey(msg.source))}</span>
                  {msg.deviceName && <span class="mas-msg-device">{msg.deviceName}</span>}
                </div>
                <div class="mas-msg-meta-right">
                  <span class="mas-msg-time">{formatMessageTime(msg.receivedAt)}</span>
                  <button
                    type="button"
                    class="mas-icon-del-btn"
                    aria-label={t('common.delete')}
                    data-testid={`mas-inbox-delete-${msg.id}`}
                    disabled={busyId === msg.id}
                    onClick={() => void handleDelete(msg.id)}
                  >
                    ×
                  </button>
                </div>
              </div>
              <p class="mas-msg-body">{msg.body}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
