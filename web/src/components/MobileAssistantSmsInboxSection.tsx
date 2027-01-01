import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY,
  MOBILE_ASSISTANT_EVENT_CATEGORY_LIST,
  MOBILE_ASSISTANT_SMS_SOURCE,
  type MobileAssistantEventCategory,
  type MobileAssistantSmsAttachment,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsSource,
} from '@shared/mobile-assistant-sms.js';
import { sanitizeUploadFilename } from '@shared/upload-filename.js';
import {
  downloadMobileAssistantSmsAttachment,
  formatSmsAttachmentSize,
} from '../api/mobile-assistant-sms.js';
import { extractApiErrorMessage } from '../util/channel-plugins-ui.js';

export interface MobileAssistantSmsInboxSectionProps {
  messages: MobileAssistantSmsMessage[];
  loading: boolean;
  loadError?: string | null;
  categoryMismatch?: boolean;
  searchQuery: string;
  selectedCategory?: MobileAssistantEventCategory | 'all';
  onSearchChange: (q: string) => void;
  onCategoryChange?: (category: MobileAssistantEventCategory | 'all') => void;
  onRefresh: () => void;
  onDelete: (id: string) => Promise<void>;
  onClearAll: () => Promise<void>;
}

function sourceLabelKey(source: MobileAssistantSmsSource): string {
  if (source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH || source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL) {
    return 'mobile_assistant_sms.inbox.source_android';
  }
  if (source === MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION) {
    return 'mobile_assistant_sms.inbox.source_android_notification';
  }
  if (source === MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT) {
    return 'mobile_assistant_sms.inbox.source_ios_shortcut';
  }
  return 'mobile_assistant_sms.inbox.source_webhook';
}

function categoryLabelKey(category: MobileAssistantEventCategory): string {
  return `mobile_assistant_sms.categories.${category}`;
}

function formatMessageTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

function AttachmentIcon({ mimeType }: { mimeType: string }) {
  const lower = (mimeType || '').toLowerCase();
  if (lower.startsWith('image/')) {
    return (
      <svg class="mas-att-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <circle cx="5.5" cy="6" r="1.1" fill="currentColor" stroke="none" />
        <path d="M3.5 11.5L6.8 8.2L9.4 10.6L11.2 9L13 11.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    );
  }
  if (lower === 'application/pdf') {
    return (
      <svg class="mas-att-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
        <path d="M4 2h5l3 3v9H4V2z" stroke-linejoin="round" />
        <path d="M9 2v3h3" stroke-linejoin="round" />
        <path d="M6 9.5h4M6 11.8h2.5" stroke-linecap="round" />
      </svg>
    );
  }
  return (
    <svg class="mas-att-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <path d="M10.8 4.8L6.1 9.5a1.5 1.5 0 002.1 2.1l4.8-4.8a3 3 0 00-4.2-4.2L4 7.4a4.5 4.5 0 006.4 6.4l3.6-3.6" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
}

export function MobileAssistantSmsInboxSection({
  messages,
  loading,
  loadError = null,
  categoryMismatch = false,
  searchQuery,
  selectedCategory = 'all',
  onSearchChange,
  onCategoryChange,
  onRefresh,
  onDelete,
  onClearAll,
}: MobileAssistantSmsInboxSectionProps) {
  const { t } = useTranslation();
  const [confirmClear, setConfirmClear] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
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

  const handleDownloadAttachment = async (att: MobileAssistantSmsAttachment) => {
    setDownloadingId(att.id);
    setDownloadError(null);
    try {
      await downloadMobileAssistantSmsAttachment(att.id, att.filename);
    } catch (err) {
      setDownloadError(extractApiErrorMessage(err, t('mobile_assistant_sms.inbox.attachment_download_failed')));
    } finally {
      setDownloadingId(null);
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

      {onCategoryChange && (
        <div class="maa-pill-row" role="group" aria-label={t('mobile_assistant_sms.inbox.category_filter_aria')} data-testid="mas-inbox-category-pills">
          <button
            type="button"
            class={`maa-filter-pill${selectedCategory === 'all' ? ' is-active' : ''}`}
            data-testid="mas-inbox-cat-all"
            aria-pressed={selectedCategory === 'all'}
            onClick={() => onCategoryChange('all')}
          >
            {t('mobile_assistant_sms.categories.all')}
          </button>
          {MOBILE_ASSISTANT_EVENT_CATEGORY_LIST.map((cat) => (
            <button
              key={cat}
              type="button"
              class={`maa-filter-pill${selectedCategory === cat ? ' is-active' : ''}`}
              data-testid={`mas-inbox-cat-${cat}`}
              aria-pressed={selectedCategory === cat}
              onClick={() => onCategoryChange(cat)}
            >
              {t(categoryLabelKey(cat))}
            </button>
          ))}
        </div>
      )}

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

      {loadError && (
        <div class="mas-banner is-err maa-banner-with-action" role="alert" data-testid="mas-inbox-load-error">
          <span>{categoryMismatch ? loadError : `${t('mobile_assistant_sms.inbox.refresh_error')} ${loadError}`}</span>
          <button
            type="button"
            class="settings-btn-secondary mas-btn-compact"
            data-testid="mas-inbox-retry-btn"
            disabled={loading}
            onClick={onRefresh}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      {downloadError && (
        <div class="mas-banner is-err" role="alert" data-testid="mas-inbox-download-error">
          {downloadError}
        </div>
      )}

      {categoryMismatch ? null : messages.length === 0 ? (
        <p class="mas-muted" data-testid="mas-inbox-empty">{t('mobile_assistant_sms.inbox.empty')}</p>
      ) : (
        <div class="mas-item-list" data-testid="mas-inbox-list">
          {messages.map((msg) => {
            const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
            const hasBody = Boolean(msg.body && msg.body.trim().length > 0);
            const category = msg.category ?? MOBILE_ASSISTANT_EVENT_CATEGORY.SMS;
            return (
              <div key={msg.id} class="mas-msg-row" data-testid={`mas-inbox-row-${msg.id}`}>
                <div class="mas-msg-top">
                  <div class="mas-msg-meta-left">
                    <span class="mas-msg-sender">{msg.sender}</span>
                    <span class={`maa-cat-badge is-cat-${category}`} data-testid={`mas-inbox-cat-badge-${msg.id}`}>
                      {t(categoryLabelKey(category))}
                    </span>
                    <span class="mas-badge">{t(sourceLabelKey(msg.source))}</span>
                    {msg.appName && (
                      <span class="maa-app-chip" data-testid={`mas-inbox-app-${msg.id}`}>{msg.appName}</span>
                    )}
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
                {msg.title && (
                  <p class="maa-msg-title" data-testid={`mas-inbox-title-${msg.id}`}>{msg.title}</p>
                )}
                {hasBody ? (
                  <p class="mas-msg-body">{msg.body}</p>
                ) : attachments.length > 0 ? (
                  <p class="mas-msg-body mas-msg-attachment-only" data-testid={`mas-inbox-attachment-only-${msg.id}`}>
                    {t('mobile_assistant_sms.inbox.attachment_only')}
                  </p>
                ) : null}
                {attachments.length > 0 && (
                  <div class="mas-att-list" data-testid={`mas-inbox-attachments-${msg.id}`}>
                    {attachments.map((att) => {
                      const safeName = sanitizeUploadFilename(att.filename);
                      const isDownloading = downloadingId === att.id;
                      return (
                        <button
                          key={att.id}
                          type="button"
                          class="mas-att-chip"
                          data-testid={`mas-att-chip-${att.id}`}
                          aria-label={t('mobile_assistant_sms.inbox.download_attachment', { name: safeName })}
                          title={safeName}
                          disabled={isDownloading}
                          onClick={() => void handleDownloadAttachment(att)}
                        >
                          <AttachmentIcon mimeType={att.mimeType} />
                          <span class="mas-att-name">{safeName}</span>
                          <span class="mas-att-size">{formatSmsAttachmentSize(att.sizeBytes)}</span>
                          <span class="mas-att-action" aria-hidden="true">{isDownloading ? '…' : '↓'}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
