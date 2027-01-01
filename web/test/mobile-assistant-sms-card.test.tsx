/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_SOURCE,
  type MobileAssistantSmsMessage,
} from '@shared/mobile-assistant-sms.js';

const saveBlobMock = vi.hoisted(() => vi.fn());
const apiKeyMock = vi.hoisted(() => vi.fn<() => string | null>(() => null));
const apiBaseUrlMock = vi.hoisted(() => vi.fn(() => 'https://app.example.test'));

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
  };
});

import {
  downloadMobileAssistantSmsAttachment,
  formatSmsAttachmentSize,
} from '../src/api/mobile-assistant-sms.js';
import { MobileAssistantSmsInboxSection } from '../src/components/MobileAssistantSmsInboxSection.js';
import { MobileAssistantSmsIphoneSection } from '../src/components/MobileAssistantSmsIphoneSection.js';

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

  it('keeps both Pure iPhone Option A and Option B guide steps wired to localized keys', () => {
    const { getByTestId } = render(
      <MobileAssistantSmsIphoneSection
        webhooks={[]}
        onCreate={async () => { throw new Error('unused'); }}
        onUpdate={async () => { throw new Error('unused'); }}
        onRotate={async () => { throw new Error('unused'); }}
        onDelete={async () => {}}
        onMessageReceived={() => {}}
      />,
    );
    expect(getByTestId('mas-iphone-option-a').textContent).toContain('mobile_assistant_sms.iphone.option_a_step3');
    expect(getByTestId('mas-iphone-option-b').textContent).toContain('mobile_assistant_sms.iphone.option_b_step3');
    expect(getByTestId('mas-iphone-option-b').textContent).toContain('mobile_assistant_sms.iphone.option_b_step4');
  });
});
