/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY,
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_SOURCE,
  type MobileAssistantSmsMessage,
} from '@shared/mobile-assistant-sms.js';

const saveBlobMock = vi.hoisted(() => vi.fn());
const apiKeyMock = vi.hoisted(() => vi.fn<() => string | null>(() => null));
const apiBaseUrlMock = vi.hoisted(() => vi.fn(() => 'https://app.example.test'));
const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'mobile_assistant_sms.inbox.download_attachment' && opts?.name) {
        return `download:${String(opts.name)}`;
      }
      if (key === 'mobile_assistant_sms.inbox.attachment_only') {
        return 'Attachment only';
      }
      if (key === 'mobile_assistant_sms.inbox.attachment_download_failed') {
        return 'Failed to download attachment.';
      }
      return key;
    },
  }),
}));

vi.mock('../src/browser-download.js', () => ({
  saveBlobViaDownloadAnchor: saveBlobMock,
}));

vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    getApiKey: apiKeyMock,
    getApiBaseUrl: apiBaseUrlMock,
    apiFetch: apiFetchMock,
  };
});

import {
  downloadMobileAssistantSmsAttachment,
  formatSmsAttachmentSize,
} from '../src/api/mobile-assistant-sms.js';
import { MobileAssistantSmsCard } from '../src/components/MobileAssistantSmsCard.js';
import { MobileAssistantSmsFilterSection } from '../src/components/MobileAssistantSmsFilterSection.js';
import { MobileAssistantSmsInboxSection } from '../src/components/MobileAssistantSmsInboxSection.js';
import { MobileAssistantSmsIphoneSection } from '../src/components/MobileAssistantSmsIphoneSection.js';
import { MobileAssistantSmsRulesSection } from '../src/components/MobileAssistantSmsRulesSection.js';

describe('MobileAssistantSmsCard attachment display & download', () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    saveBlobMock.mockReset();
    apiKeyMock.mockReset();
    apiKeyMock.mockReturnValue(null);
    apiBaseUrlMock.mockReset();
    apiBaseUrlMock.mockReturnValue('https://app.example.test');
    if (typeof URL.createObjectURL !== 'function') {
      Object.defineProperty(URL, 'createObjectURL', {
        value: vi.fn(() => 'blob:mock-url'),
        configurable: true,
        writable: true,
      });
    }
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('formats file sizes in human-readable B / KB / MB units without raw large integers', () => {
    expect(formatSmsAttachmentSize(0)).toBe('0 B');
    expect(formatSmsAttachmentSize(512)).toBe('512 B');
    expect(formatSmsAttachmentSize(1536)).toBe('1.5 KB');
    expect(formatSmsAttachmentSize(1_548_291)).toBe('1.5 MB');
  });

  it('renders attachment chips with sanitized filenames, human-readable sizes, empty-body fallback, and triggers authenticated download', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="fallback.pdf"; filename*=UTF-8''${encodeURIComponent('../../etc/发票.pdf')}`,
      },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    apiKeyMock.mockReturnValue('secret-bearer-token');

    const messages: MobileAssistantSmsMessage[] = [
      {
        seq: 1,
        id: 'msg-att-only',
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        deviceId: null,
        deviceName: 'iPhone 16 Pro',
        webhookId: null,
        sourceMsgId: null,
        sender: 'Finance Dept',
        body: '',
        receivedAt: 1_700_000_000_000,
        createdAt: 1_700_000_000_000,
        attachments: [
          {
            id: 'smsatt_0123456789abcdef01234567',
            messageId: 'msg-att-only',
            filename: '../../etc/invoice-2026.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1_548_291,
            sha256: 'abc',
            downloadPath: MOBILE_ASSISTANT_SMS_API_PATH.attachmentById('smsatt_0123456789abcdef01234567'),
            createdAt: 1_700_000_000_000,
          },
          {
            id: 'smsatt_fedcba9876543210fedcba98',
            messageId: 'msg-att-only',
            filename: 'receipt-screenshot.png',
            mimeType: 'image/png',
            sizeBytes: 42_500,
            sha256: 'def',
            downloadPath: MOBILE_ASSISTANT_SMS_API_PATH.attachmentById('smsatt_fedcba9876543210fedcba98'),
            createdAt: 1_700_000_000_000,
          },
        ],
      },
      {
        seq: 2,
        id: 'msg-text',
        source: MOBILE_ASSISTANT_SMS_SOURCE.WEBHOOK,
        deviceId: null,
        deviceName: null,
        webhookId: 'wh-1',
        sourceMsgId: null,
        sender: '95555',
        body: 'Inflow 500.00',
        receivedAt: 1_700_000_010_000,
        createdAt: 1_700_000_010_000,
      },
    ];

    const { getByTestId, queryByTestId, container } = render(
      <MobileAssistantSmsInboxSection
        messages={messages}
        loading={false}
        searchQuery=""
        onSearchChange={() => {}}
        onRefresh={() => {}}
        onDelete={async () => {}}
        onClearAll={async () => {}}
      />,
    );

    // Empty body with attachments shows localized fallback instead of blank gap.
    expect(getByTestId('mas-inbox-attachment-only-msg-att-only').textContent).toBe('Attachment only');
    expect(queryByTestId('mas-inbox-attachment-only-msg-text')).toBeNull();

    // No raw bearer token anywhere in rendered DOM links.
    expect(container.querySelectorAll('a[href]').length).toBe(0);
    expect(container.innerHTML).not.toContain('secret-bearer-token');

    const pdfChip = getByTestId('mas-att-chip-smsatt_0123456789abcdef01234567');
    expect(pdfChip.textContent).toContain('invoice-2026.pdf');
    expect(pdfChip.textContent).not.toContain('../');
    expect(pdfChip.textContent).toContain('1.5 MB');
    expect(pdfChip.textContent).not.toContain('1548291');

    const pngChip = getByTestId('mas-att-chip-smsatt_fedcba9876543210fedcba98');
    expect(pngChip.textContent).toContain('receipt-screenshot.png');
    expect(pngChip.textContent).toContain('41.5 KB');

    // Click triggers authenticated fetch with Bearer header & credentials:'omit' (no query token).
    fireEvent.click(pdfChip);
    await waitFor(() => expect(saveBlobMock).toHaveBeenCalledTimes(1));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://app.example.test/api/mobile-assistant/sms/attachments/smsatt_0123456789abcdef01234567');
    expect(url).not.toContain('secret-bearer-token');
    expect(init.credentials).toBe('omit');
    expect((init.headers as Headers).get('Authorization')).toBe('Bearer secret-bearer-token');
    expect(saveBlobMock.mock.calls[0]?.[1]).toBe('发票.pdf');
  });

  it('uses cookie credentials when no Bearer API key is set, rejects invalid attachment IDs, and surfaces download errors', async () => {
    await expect(downloadMobileAssistantSmsAttachment('../bad', 'x.pdf')).rejects.toThrow();

    const fetchMock = vi.fn(async () => new Response(new Uint8Array([9, 8]), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    apiKeyMock.mockReturnValue(null);

    await downloadMobileAssistantSmsAttachment('smsatt_0123456789abcdef01234567', 'note.bin');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.credentials).toBe('include');
    expect((init.headers as Headers).get('Authorization')).toBeNull();
    expect(saveBlobMock).toHaveBeenCalledTimes(1);

    // Failed download shows alert banner in UI.
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'attachment not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;

    const { getByTestId } = render(
      <MobileAssistantSmsInboxSection
        messages={[{
          seq: 1,
          id: 'm-err',
          source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
          deviceId: null,
          deviceName: null,
          webhookId: null,
          sourceMsgId: null,
          sender: 'Sender',
          body: 'With missing file',
          receivedAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
          attachments: [{
            id: 'smsatt_missing0000000000000000',
            messageId: 'm-err',
            filename: 'missing.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 2048,
            sha256: 'x',
            downloadPath: '/api/mobile-assistant/sms/attachments/smsatt_missing0000000000000000',
            createdAt: 1_700_000_000_000,
          }],
        }]}
        loading={false}
        searchQuery=""
        onSearchChange={() => {}}
        onRefresh={() => {}}
        onDelete={async () => {}}
        onClearAll={async () => {}}
      />,
    );
    fireEvent.click(getByTestId('mas-att-chip-smsatt_missing0000000000000000'));
    await waitFor(() => expect(getByTestId('mas-inbox-download-error')).toBeTruthy());
  });

  it('expands the recommended Option A setup guide by default while collapsing secondary disclosures', () => {
    const { getByTestId, queryByTestId } = render(
      <MobileAssistantSmsIphoneSection
        webhooks={[]}
        onCreate={async () => { throw new Error('unused'); }}
        onUpdate={async () => { throw new Error('unused'); }}
        onRotate={async () => { throw new Error('unused'); }}
        onDelete={async () => {}}
        onMessageReceived={() => {}}
      />,
    );
    // Recommended Option A guide is expanded by default; secondary tutorial blocks remain collapsed.
    expect(getByTestId('mas-iphone-option-a-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(getByTestId('mas-shortcuts-guide-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(getByTestId('mas-webhook-tutorial-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(getByTestId('mas-iphone-option-a').textContent).toContain('mobile_assistant_sms.iphone.option_a_step3');
    expect(getByTestId('mas-iphone-option-a').textContent).toContain('mobile_assistant_sms.iphone.option_a_step4');
    expect(queryByTestId('mas-shortcuts-6-guide')).toBeNull();
    expect(queryByTestId('mas-webhook-tutorial-body')).toBeNull();

    // Primary "+ Add Webhook" button is directly accessible without opening tutorials.
    expect(getByTestId('mas-webhook-add-btn')).toBeTruthy();

    // Option A can still be collapsed and re-expanded on click.
    fireEvent.click(getByTestId('mas-iphone-option-a-toggle'));
    expect(getByTestId('mas-iphone-option-a-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(queryByTestId('mas-iphone-option-a')).toBeNull();
    fireEvent.click(getByTestId('mas-iphone-option-a-toggle'));
    expect(getByTestId('mas-iphone-option-a').textContent).toContain('mobile_assistant_sms.iphone.option_a_step3');
    expect(getByTestId('mas-iphone-option-a').textContent).toContain('mobile_assistant_sms.iphone.option_a_step4');

    fireEvent.click(getByTestId('mas-shortcuts-guide-toggle'));
    expect(getByTestId('mas-shortcuts-6-guide')).toBeTruthy();
    expect(getByTestId('mas-guide-send-message')).toBeTruthy();
    expect(getByTestId('mas-guide-send-file')).toBeTruthy();
    expect(getByTestId('mas-guide-voice')).toBeTruthy();
    expect(getByTestId('mas-guide-multi-event')).toBeTruthy();
    expect(getByTestId('mas-guide-brief')).toBeTruthy();
    expect(getByTestId('mas-guide-open-target')).toBeTruthy();
    expect(getByTestId('mas-shortcuts-pull-guide')).toBeTruthy();
    expect(getByTestId('mas-shortcuts-send-sms-tip')).toBeTruthy();

    fireEvent.click(getByTestId('mas-webhook-tutorial-toggle'));
    expect(getByTestId('mas-iphone-option-b').textContent).toContain('mobile_assistant_sms.iphone.option_b_step3');
    expect(getByTestId('mas-iphone-option-b').textContent).toContain('mobile_assistant_sms.iphone.option_b_step4');
  });

  it('renders multi-source inbox category badges, title, appName, Android notification source, and category filter pills', () => {
    const onCategoryChange = vi.fn();
    const { getByTestId } = render(
      <MobileAssistantSmsInboxSection
        messages={[{
          seq: 10,
          id: 'evt-notif-1',
          source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
          category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
          title: 'Payment received',
          appName: 'WeChat Pay',
          deviceId: 'dev-1',
          deviceName: 'Pixel 9',
          webhookId: null,
          sourceMsgId: null,
          sender: 'WeChat',
          body: 'Received ¥128.00',
          receivedAt: 1_700_000_000_000,
          createdAt: 1_700_000_000_000,
        }]}
        loading={false}
        searchQuery=""
        selectedCategory="all"
        onSearchChange={() => {}}
        onCategoryChange={onCategoryChange}
        onRefresh={() => {}}
        onDelete={async () => {}}
        onClearAll={async () => {}}
      />,
    );

    expect(getByTestId('mas-inbox-cat-badge-evt-notif-1').className).toContain('is-cat-transaction');
    expect(getByTestId('mas-inbox-app-evt-notif-1').textContent).toBe('WeChat Pay');
    expect(getByTestId('mas-inbox-title-evt-notif-1').textContent).toBe('Payment received');
    expect(getByTestId('mas-inbox-row-evt-notif-1').textContent).toContain(
      'mobile_assistant_sms.inbox.source_android_notification',
    );
    fireEvent.click(getByTestId('mas-inbox-cat-transaction'));
    expect(onCategoryChange).toHaveBeenCalledWith(MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION);
  });

  it('shows active-mode filter fields directly, collapses secondary/app lists & tester, keeps empty whitelist warning visible, and tests DENY_APP', async () => {
    const onSave = vi.fn(async () => {});
    const { getByTestId, queryByTestId } = render(
      <MobileAssistantSmsFilterSection
        config={{
          filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST,
          blockOtp: true,
          allowSenders: [],
          allowKeywords: [],
          denySenders: [],
          denyKeywords: [],
          allowApps: [],
          denyApps: ['com.spam.ads'],
        }}
        saving={false}
        notice={null}
        androidSynced={false}
        onSave={onSave}
      />,
    );

    // Compact mode summary & empty-whitelist warning are directly visible.
    expect(getByTestId('mas-mode-summary').textContent).toContain('mobile_assistant_sms.filter.mode_whitelist_desc');
    expect(getByTestId('mas-whitelist-empty-warning')).toBeTruthy();

    // Primary whitelist inputs are directly visible; secondary/app lists & tester are collapsed.
    expect(getByTestId('mas-allow-senders-input')).toBeTruthy();
    expect(getByTestId('mas-allow-keywords-input')).toBeTruthy();
    expect(queryByTestId('mas-filter-advanced-body')).toBeNull();
    expect(queryByTestId('mas-filter-tester')).toBeNull();
    // Secondary badge shows existing denyApps count (1).
    expect(getByTestId('mas-filter-advanced-toggle').textContent).toContain('1');

    // Expand local filter tester and verify DENY_APP evaluation.
    fireEvent.click(getByTestId('mas-filter-tester-toggle'));
    fireEvent.input(getByTestId('mas-test-app-input'), { target: { value: 'com.spam.ads' } });
    expect(getByTestId('mas-test-result').textContent).toContain('mobile_assistant_sms.filter.reason_deny_app');

    // Expand advanced filters to add an allowApp; warning clears immediately and saves cleanly.
    fireEvent.click(getByTestId('mas-filter-advanced-toggle'));
    expect(getByTestId('mas-deny-senders-input')).toBeTruthy();
    fireEvent.input(getByTestId('mas-allow-apps-input'), { target: { value: 'com.tencent.mm' } });
    fireEvent.click(getByTestId('mas-allow-apps-add-btn'));
    expect(queryByTestId('mas-whitelist-empty-warning')).toBeNull();

    fireEvent.click(getByTestId('mas-filter-save-btn'));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      allowApps: ['com.tencent.mm'],
      denyApps: ['com.spam.ads'],
    });
  });

  it('orders rule modal core fields first, collapses optional match conditions on create, and auto-expands when editing a filtered rule', async () => {
    const onCreate = vi.fn(async (input) => ({
      id: 'rule-new',
      userId: 'u-1',
      name: input.name,
      enabled: true,
      deviceId: null,
      webhookId: null,
      categories: input.categories ?? null,
      titleContains: input.titleContains ?? null,
      appContains: input.appContains ?? null,
      senderContains: null,
      bodyContains: null,
      skipOtp: true,
      targetServerId: input.targetServerId,
      targetSessionName: input.targetSessionName,
      prompt: input.prompt,
      triggerCount: 0,
      lastTriggeredAt: null,
      createdAt: 1,
      updatedAt: 1,
    }));

    const { getByTestId, queryByTestId } = render(
      <MobileAssistantSmsRulesSection
        rules={[
          {
            id: 'r-1',
            userId: 'u-1',
            name: 'Pay alert',
            enabled: true,
            deviceId: null,
            webhookId: null,
            categories: [MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION, MOBILE_ASSISTANT_EVENT_CATEGORY.EMAIL],
            titleContains: 'Invoice',
            appContains: 'Alipay',
            senderContains: null,
            bodyContains: null,
            skipOtp: true,
            targetServerId: 'srv-1',
            targetSessionName: 'deck_proj_brain',
            prompt: 'Log payment',
            triggerCount: 2,
            lastTriggeredAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: 'r-otp',
            userId: 'u-1',
            name: 'Skip OTP only',
            enabled: true,
            deviceId: null,
            webhookId: null,
            categories: null,
            titleContains: null,
            appContains: null,
            senderContains: null,
            bodyContains: null,
            skipOtp: true,
            targetServerId: 'srv-1',
            targetSessionName: 'deck_proj_brain',
            prompt: 'Forward non-OTP',
            triggerCount: 0,
            lastTriggeredAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: 'r-all',
            userId: 'u-1',
            name: 'Forward all',
            enabled: true,
            deviceId: null,
            webhookId: null,
            categories: null,
            titleContains: null,
            appContains: null,
            senderContains: null,
            bodyContains: null,
            skipOtp: false,
            targetServerId: 'srv-1',
            targetSessionName: 'deck_proj_brain',
            prompt: 'Triage everything',
            triggerCount: 0,
            lastTriggeredAt: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ]}
        devices={[]}
        webhooks={[]}
        availableSessions={[{
          serverId: 'srv-1',
          serverName: 'Main',
          sessionName: 'deck_proj_brain',
          sessionLabel: 'Brain',
          online: true,
          isSubSession: false,
          parentSessionName: null,
        } as never]}
        onCreate={onCreate}
        onUpdate={async () => { throw new Error('unused'); }}
        onDelete={async () => {}}
      />,
    );

    const row = getByTestId('mas-rule-row-r-1');
    expect(row.innerHTML).toContain('is-cat-transaction');
    expect(row.innerHTML).toContain('is-cat-email');
    expect(row.textContent).toContain('mobile_assistant_sms.rules.title_chip');
    expect(row.textContent).toContain('mobile_assistant_sms.rules.app_chip');

    // Editing a rule with existing conditions (2 cats + title + app + skipOtp) auto-expands with badge 5.
    const editBtn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === 'mobile_assistant_geofences.edit')!;
    fireEvent.click(editBtn);
    expect(getByTestId('mas-rule-conditions-toggle').getAttribute('aria-expanded')).toBe('true');
    expect((getByTestId('mas-rule-name-input') as HTMLInputElement).value).toBe('Pay alert');
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('5');
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('mobile_assistant_sms.rules.conditions_summary_filtered_skip_otp');
    fireEvent.click(getByTestId('mas-rule-modal').querySelector('.mag-close-btn')!);

    // Editing an OTP-only rule (skipOtp: true, no other filters) auto-expands with badge 1, and toggling skipOtp off/on updates badge & summary.
    const otpRow = getByTestId('mas-rule-row-r-otp');
    const editOtpBtn = Array.from(otpRow.querySelectorAll('button')).find((b) => b.textContent === 'mobile_assistant_geofences.edit')!;
    fireEvent.click(editOtpBtn);
    expect(getByTestId('mas-rule-conditions-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('1');
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('mobile_assistant_sms.rules.conditions_summary_skip_otp');
    const skipOtpCheckbox = getByTestId('mas-rule-conditions-body').querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(skipOtpCheckbox.checked).toBe(true);
    fireEvent.click(skipOtpCheckbox);
    expect(getByTestId('mas-rule-conditions-toggle').querySelector('.mas-badge')).toBeNull();
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('mobile_assistant_sms.rules.conditions_summary_all');
    fireEvent.click(skipOtpCheckbox);
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('1');
    fireEvent.click(getByTestId('mas-rule-modal').querySelector('.mag-close-btn')!);

    // Editing a truly unfiltered rule (skipOtp: false, no other filters) stays collapsed with no badge.
    const allRow = getByTestId('mas-rule-row-r-all');
    const editAllBtn = Array.from(allRow.querySelectorAll('button')).find((b) => b.textContent === 'mobile_assistant_geofences.edit')!;
    fireEvent.click(editAllBtn);
    expect(getByTestId('mas-rule-conditions-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(getByTestId('mas-rule-conditions-toggle').querySelector('.mas-badge')).toBeNull();
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('mobile_assistant_sms.rules.conditions_summary_all');
    fireEvent.click(getByTestId('mas-rule-modal').querySelector('.mag-close-btn')!);

    // New rule modal opens collapsed with skipOtp=true reflected by badge 1 & accurate summary.
    fireEvent.click(getByTestId('mas-rule-add-btn'));
    const modal = getByTestId('mas-rule-modal');
    expect(getByTestId('mas-rule-conditions-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('1');
    expect(getByTestId('mas-rule-conditions-toggle').textContent).toContain('mobile_assistant_sms.rules.conditions_summary_skip_otp');
    expect(queryByTestId('mas-rule-conditions-body')).toBeNull();
    const nameEl = getByTestId('mas-rule-name-input');
    const sessionEl = getByTestId('mas-rule-session-trigger');
    const promptEl = getByTestId('mas-rule-prompt-input');
    const condToggleEl = getByTestId('mas-rule-conditions-toggle');
    expect(nameEl.compareDocumentPosition(sessionEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sessionEl.compareDocumentPosition(promptEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(promptEl.compareDocumentPosition(condToggleEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.input(nameEl, { target: { value: 'Bank notice' } });
    fireEvent.input(promptEl, { target: { value: 'Summarize statement' } });

    fireEvent.click(sessionEl);
    await waitFor(() => expect(getByTestId('mas-rule-session-picker-option-srv-1-deck_proj_brain')).toBeTruthy());
    fireEvent.click(getByTestId('mas-rule-session-picker-option-srv-1-deck_proj_brain'));

    fireEvent.click(condToggleEl);
    fireEvent.click(getByTestId('mas-rule-cat-email'));
    fireEvent.click(getByTestId('mas-rule-cat-transaction'));
    fireEvent.input(getByTestId('mas-rule-title-input'), { target: { value: 'Statement' } });
    fireEvent.input(getByTestId('mas-rule-app-input'), { target: { value: 'Mail' } });

    fireEvent.click(modal.querySelector('[data-testid="mas-rule-save-btn"]')!);
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
      name: 'Bank notice',
      categories: [MOBILE_ASSISTANT_EVENT_CATEGORY.EMAIL, MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION],
      titleContains: 'Statement',
      appContains: 'Mail',
      targetServerId: 'srv-1',
      targetSessionName: 'deck_proj_brain',
    });
  });

  it('hides stale messages and shows retry error when switching category fails, and ignores out-of-order responses', async () => {
    apiFetchMock.mockReset();
    let resolveSlowEmail!: (val: unknown) => void;
    const smsMsg: MobileAssistantSmsMessage = {
      seq: 1,
      id: 'm-sms-1',
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.SMS,
      deviceId: 'dev-1',
      deviceName: 'Pixel 9',
      webhookId: null,
      sourceMsgId: null,
      sender: '95555',
      body: 'SMS body only',
      receivedAt: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
    };
    const txMsg: MobileAssistantSmsMessage = {
      ...smsMsg,
      id: 'm-tx-1',
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      sender: 'Apple Pay',
      body: 'TX body only',
    };
    const emailMsg: MobileAssistantSmsMessage = {
      ...smsMsg,
      id: 'm-email-1',
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.EMAIL,
      sender: 'billing@example.com',
      body: 'EMAIL body only',
    };

    let emailFail = true;
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.includes('/filter')) {
        return {
          defaultConfig: {
            filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST,
            blockOtp: true,
            allowSenders: [],
            allowKeywords: [],
            denySenders: [],
            denyKeywords: [],
            allowApps: [],
            denyApps: [],
          },
          deviceConfig: null,
          effectiveConfig: {
            filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST,
            blockOtp: true,
            allowSenders: [],
            allowKeywords: [],
            denySenders: [],
            denyKeywords: [],
            allowApps: [],
            denyApps: [],
          },
          deviceId: null,
        };
      }
      if (path.includes('/webhooks')) return { webhooks: [] };
      if (path.includes('/rules')) return { rules: [] };
      if (path.includes('/devices')) return { devices: [] };
      if (path.includes('/messages')) {
        if (path.includes('category=email')) {
          if (emailFail) throw new Error('Email query failed');
          return new Promise((resolve) => { resolveSlowEmail = resolve; });
        }
        if (path.includes('category=transaction')) {
          return { messages: [txMsg] };
        }
        return { messages: [smsMsg] };
      }
      return { sessions: [] };
    });

    const { getByTestId, queryByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tablist')).toBeTruthy());

    // Default active tab is "rules" (Forward to Chat); other panels are hidden.
    expect(getByTestId('mas-tab-rules').getAttribute('aria-selected')).toBe('true');
    expect(getByTestId('mas-panel-rules').hidden).toBe(false);
    expect(getByTestId('mas-panel-inbox').hidden).toBe(true);
    expect(getByTestId('mas-panel-filter').hidden).toBe(true);
    expect(getByTestId('mas-panel-setup').hidden).toBe(true);
    expect(getByTestId('mas-tab-count-inbox').textContent).toBe('1');

    // Keyboard ArrowRight switches to inbox tab cleanly.
    fireEvent.keyDown(getByTestId('mas-tab-rules'), { key: 'ArrowRight' });
    expect(getByTestId('mas-tab-inbox').getAttribute('aria-selected')).toBe('true');
    expect(getByTestId('mas-panel-inbox').hidden).toBe(false);
    expect(getByTestId('mas-panel-rules').hidden).toBe(true);
    await waitFor(() => expect(getByTestId('mas-inbox-row-m-sms-1')).toBeTruthy());

    // Switch to email -> fails: stale SMS row MUST be hidden and retry banner shown.
    fireEvent.click(getByTestId('mas-inbox-cat-email'));
    await waitFor(() => expect(getByTestId('mas-inbox-load-error')).toBeTruthy());
    expect(queryByTestId('mas-inbox-row-m-sms-1')).toBeNull();

    // Retry email (slow pending), then quickly switch to transaction (fast).
    emailFail = false;
    fireEvent.click(getByTestId('mas-inbox-retry-btn'));
    fireEvent.click(getByTestId('mas-inbox-cat-transaction'));
    await waitFor(() => expect(getByTestId('mas-inbox-row-m-tx-1')).toBeTruthy());

    // Late email response MUST NOT overwrite transaction view.
    resolveSlowEmail({ messages: [emailMsg] });
    await new Promise((r) => setTimeout(r, 20));
    expect(getByTestId('mas-inbox-row-m-tx-1')).toBeTruthy();
    expect(queryByTestId('mas-inbox-row-m-email-1')).toBeNull();

    // Unsaved draft edits in Filter tab survive switching away and back.
    fireEvent.click(getByTestId('mas-tab-filter'));
    expect(getByTestId('mas-panel-filter').hidden).toBe(false);
    fireEvent.input(getByTestId('mas-deny-senders-input'), { target: { value: '10690001' } });
    fireEvent.click(getByTestId('mas-tab-rules'));
    expect(getByTestId('mas-panel-rules').hidden).toBe(false);
    fireEvent.click(getByTestId('mas-tab-filter'));
    expect((getByTestId('mas-deny-senders-input') as HTMLTextAreaElement).value).toBe('10690001');
  });
});
