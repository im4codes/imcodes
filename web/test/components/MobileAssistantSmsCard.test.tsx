/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_SOURCE,
  type MobileAssistantSmsFilterConfig,
  type MobileAssistantSmsMessage,
  type MobileAssistantSmsRule,
  type MobileAssistantSmsWebhook,
} from '@shared/mobile-assistant-sms.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
  }),
}));

const apiMock = vi.hoisted(() => ({
  getSmsFilter: vi.fn(),
  saveSmsFilter: vi.fn(),
  listSmsWebhooks: vi.fn(),
  createSmsWebhook: vi.fn(),
  updateSmsWebhook: vi.fn(),
  rotateSmsWebhook: vi.fn(),
  deleteSmsWebhook: vi.fn(),
  sendSmsWebhookTest: vi.fn(),
  listSmsMessages: vi.fn(),
  deleteSmsMessage: vi.fn(),
  clearSmsMessages: vi.fn(),
  listSmsRules: vi.fn(),
  createSmsRule: vi.fn(),
  updateSmsRule: vi.fn(),
  deleteSmsRule: vi.fn(),
}));

const devicesMock = vi.hoisted(() => ({
  listMobileAssistantDevices: vi.fn(),
}));

const channelsMock = vi.hoisted(() => ({
  fetchChannelSessionOptions: vi.fn(),
}));

vi.mock('../../src/api/mobile-assistant-sms.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/api/mobile-assistant-sms.js')>();
  return {
    ...actual,
    ...apiMock,
  };
});
vi.mock('../../src/api/mobile-assistant.js', () => devicesMock);
vi.mock('../../src/api/channels.js', () => channelsMock);

import { MobileAssistantSmsCard } from '../../src/components/MobileAssistantSmsCard.js';
import { resetMobileAssistantBridgeForTests } from '../../src/mobile-assistant-bridge.js';

const DEFAULT_FILTER: MobileAssistantSmsFilterConfig = {
  filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST,
  blockOtp: true,
  allowSenders: [],
  allowKeywords: [],
  denySenders: [],
  denyKeywords: [],
};

const SAMPLE_WEBHOOK: MobileAssistantSmsWebhook = {
  id: 'wh_1',
  name: 'Spare iPhone',
  tokenPrefix: 'imsms_abc123',
  deviceLabel: 'iPhone SE',
  blockOtp: true,
  filterConfig: null,
  enabled: true,
  lastReceivedAt: 1_700_000_000_000,
  receiveCount: 4,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const SAMPLE_RULE: MobileAssistantSmsRule = {
  id: 'rule_1',
  name: 'Bank Alert Forward',
  enabled: true,
  deviceId: 'dev_android_1',
  webhookId: null,
  senderContains: '95555 95588',
  bodyContains: '入账，转入',
  skipOtp: true,
  targetServerId: 'srv_1',
  targetSessionName: 'deck_proj_brain',
  prompt: 'Summarize this alert.',
  lastTriggeredAt: null,
  lastStatus: null,
  triggerCount: 2,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

const SAMPLE_MESSAGES: MobileAssistantSmsMessage[] = [
  {
    seq: 2,
    id: 'msg_2',
    source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
    deviceId: 'dev_android_1',
    deviceName: 'Pixel 9',
    webhookId: null,
    sourceMsgId: 's2',
    sender: '95555',
    body: '您尾号1234账户入账5000.00元。',
    receivedAt: 1_700_000_200_000,
    createdAt: 1_700_000_200_000,
  },
  {
    seq: 1,
    id: 'msg_1',
    source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
    deviceId: 'dev_ios_1',
    deviceName: 'iPhone 16',
    webhookId: null,
    sourceMsgId: 's1',
    sender: 'Cainiao',
    body: '取件码 8-2-1043，请到菜鸟驿站领取。',
    receivedAt: 1_700_000_100_000,
    createdAt: 1_700_000_100_000,
  },
];

describe('MobileAssistantSmsCard', () => {
  const originalCapacitor = (globalThis as Record<string, unknown>).Capacitor;
  const originalClipboard = navigator.clipboard;

  beforeEach(() => {
    vi.clearAllMocks();
    resetMobileAssistantBridgeForTests();
    delete (globalThis as Record<string, unknown>).Capacitor;

    apiMock.getSmsFilter.mockResolvedValue({
      defaultConfig: DEFAULT_FILTER,
      deviceConfig: null,
      effectiveConfig: DEFAULT_FILTER,
      deviceId: null,
    });
    apiMock.saveSmsFilter.mockImplementation(async ({ filterConfig }) => ({
      defaultConfig: filterConfig,
      deviceConfig: null,
      effectiveConfig: filterConfig,
      deviceId: null,
    }));
    apiMock.listSmsWebhooks.mockResolvedValue([SAMPLE_WEBHOOK]);
    apiMock.createSmsWebhook.mockResolvedValue({
      ok: true,
      webhook: { ...SAMPLE_WEBHOOK, id: 'wh_new', name: 'Office iPhone' },
      token: 'imsms_secret_token_123456',
      webhookUrl: 'https://im.codes/api/mobile-assistant/sms/webhook/imsms_secret_token_123456',
    });
    apiMock.updateSmsWebhook.mockImplementation(async (id, input) => ({
      ...SAMPLE_WEBHOOK,
      id,
      ...input,
    }));
    apiMock.rotateSmsWebhook.mockResolvedValue({
      ok: true,
      webhook: { ...SAMPLE_WEBHOOK, tokenPrefix: 'imsms_rot999' },
      token: 'imsms_rotated_token_987654',
      webhookUrl: 'https://im.codes/api/mobile-assistant/sms/webhook/imsms_rotated_token_987654',
    });
    apiMock.deleteSmsWebhook.mockResolvedValue(undefined);
    apiMock.sendSmsWebhookTest.mockResolvedValue({
      ok: true,
      accepted: 1,
      filteredOtp: 0,
      filteredByRule: 0,
    });
    apiMock.listSmsRules.mockResolvedValue([SAMPLE_RULE]);
    apiMock.createSmsRule.mockImplementation(async (input) => ({
      ...SAMPLE_RULE,
      ...input,
      id: 'rule_new',
    }));
    apiMock.updateSmsRule.mockImplementation(async (id, input) => ({
      ...SAMPLE_RULE,
      ...input,
      id,
    }));
    apiMock.deleteSmsRule.mockResolvedValue(undefined);
    apiMock.listSmsMessages.mockResolvedValue({
      ok: true,
      messages: SAMPLE_MESSAGES,
      nextAfterSeq: 2,
      liveSyncStatus: 'skipped',
      liveSyncedCount: 0,
    });
    apiMock.deleteSmsMessage.mockResolvedValue(undefined);
    apiMock.clearSmsMessages.mockResolvedValue(undefined);

    devicesMock.listMobileAssistantDevices.mockResolvedValue([
      { deviceId: 'dev_android_1', deviceName: 'Pixel 9', platform: 'android' },
      { deviceId: 'dev_ios_1', deviceName: 'iPhone 16', platform: 'ios' },
    ]);
    channelsMock.fetchChannelSessionOptions.mockResolvedValue({
      sessions: [
        {
          serverId: 'srv_1',
          serverName: 'Local',
          sessionName: 'deck_proj_brain',
          sessionLabel: 'proj/brain',
          projectName: 'proj',
          online: true,
        },
        {
          serverId: 'srv_1',
          serverName: 'Local',
          sessionName: 'deck_sub_worker',
          sessionLabel: 'proj/worker',
          projectName: 'proj',
          online: true,
        },
      ],
    });

    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => undefined) },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    resetMobileAssistantBridgeForTests();
    if (originalCapacitor === undefined) {
      delete (globalThis as Record<string, unknown>).Capacitor;
    } else {
      (globalThis as Record<string, unknown>).Capacitor = originalCapacitor;
    }
    Object.defineProperty(navigator, 'clipboard', {
      value: originalClipboard,
      configurable: true,
    });
  });

  it('supports blacklist/whitelist switching, empty-whitelist warning, comma/space/quoted token parsing, live tester, save, and Android native sync', async () => {
    const setSmsOptions = vi.fn(async () => ({ ok: true }));
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        MobileAssistant: {
          setPersonalAssistantSmsOptions: setSmsOptions,
        },
      },
    };

    const { getByTestId, queryByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tab-filter')).toBeTruthy());
    fireEvent.click(getByTestId('mas-tab-filter'));
    expect(getByTestId('mas-panel-filter').hidden).toBe(false);
    expect(getByTestId('mas-filter-section')).toBeTruthy();

    // Switch to whitelist -> empty whitelist warning must appear immediately.
    fireEvent.click(getByTestId('mas-mode-whitelist'));
    expect(getByTestId('mas-whitelist-empty-warning')).toBeTruthy();

    // Parse mixed spaces, ASCII/Chinese commas, semicolons, quoted phrase, and LF/CRLF newlines.
    const allowSendersInput = getByTestId('mas-allow-senders-input') as HTMLTextAreaElement;
    expect(allowSendersInput.tagName).toBe('TEXTAREA');
    fireEvent.input(allowSendersInput, { target: { value: '95555\n95588\r\n10086, "Bank of China"' } });
    fireEvent.click(getByTestId('mas-allow-senders-add-btn'));

    // Empty-whitelist warning clears once allowSenders has entries.
    expect(queryByTestId('mas-whitelist-empty-warning')).toBeNull();
    const allowChips = getByTestId('mas-allow-senders-chips');
    expect(allowChips.textContent).toContain('95555');
    expect(allowChips.textContent).toContain('95588');
    expect(allowChips.textContent).toContain('10086');
    expect(allowChips.textContent).toContain('Bank of China');
    expect(allowChips.textContent).not.toContain('9555595588');

    // Expand secondary/other-side lists disclosure for deny presets & deny senders in whitelist mode.
    fireEvent.click(getByTestId('mas-filter-advanced-toggle'));

    // Preset chips append editable tokens.
    fireEvent.click(getByTestId('mas-preset-ads'));
    expect(getByTestId('mas-deny-keywords-chips')).toBeTruthy();

    // Expand local filter tester disclosure and evaluate OTP block vs allowed bank alert.
    fireEvent.click(getByTestId('mas-filter-tester-toggle'));
    fireEvent.input(getByTestId('mas-test-sender-input'), { target: { value: '95555' } });
    fireEvent.input(getByTestId('mas-test-body-input'), { target: { value: '您的登录验证码为 123456，请勿泄露' } });
    expect(getByTestId('mas-test-result').className).toContain('is-block');
    expect(getByTestId('mas-test-result').textContent).toContain('reason_otp');

    fireEvent.input(getByTestId('mas-test-body-input'), { target: { value: '尾号1234入账5000元' } });
    expect(getByTestId('mas-test-result').className).toContain('is-allow');
    expect(getByTestId('mas-test-result').textContent).toContain('reason_ok');

    // Save also pushes effective default filter to Android native plugin.
    fireEvent.input(getByTestId('mas-deny-senders-input'), { target: { value: '10690001;10690002' } });
    fireEvent.click(getByTestId('mas-filter-save-btn'));
    await waitFor(() => expect(apiMock.saveSmsFilter).toHaveBeenCalledTimes(1));
    expect(apiMock.saveSmsFilter.mock.calls[0]?.[0]).toEqual({
      filterConfig: expect.objectContaining({
        filterMode: 'whitelist',
        blockOtp: true,
        allowSenders: ['95555', '95588', '10086', 'Bank of China'],
        denySenders: ['10690001', '10690002'],
      }),
    });
    await waitFor(() => expect(setSmsOptions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getByTestId('mas-android-synced-badge')).toBeTruthy());
  });

  it('renders pure iPhone Option A guide and supports Option B webhook create, one-time secret reveal, copy, test send, rotate, and delete with custom filter phrase round-trip', async () => {
    const { getByTestId, queryByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tab-setup')).toBeTruthy());
    fireEvent.click(getByTestId('mas-tab-setup'));
    expect(getByTestId('mas-panel-setup').hidden).toBe(false);

    // Recommended Option A guide is expanded by default; Option B tutorial remains collapsed by default.
    expect(getByTestId('mas-iphone-option-a-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(getByTestId('mas-iphone-option-a')).toBeTruthy();
    fireEvent.click(getByTestId('mas-webhook-tutorial-toggle'));
    expect(getByTestId('mas-iphone-option-b')).toBeTruthy();

    // JSON template keeps protocol keys sender/body with localized sample values.
    const templateText = getByTestId('mas-webhook-json-template').textContent ?? '';
    expect(templateText).toContain('"sender": "mobile_assistant_sms.iphone.sample_sender"');
    expect(templateText).toContain('"body": "mobile_assistant_sms.iphone.sample_body"');
    expect(templateText).not.toContain('Shortcut Sender');
    expect(templateText).not.toContain('Shortcut Content');

    // Create webhook.
    fireEvent.click(getByTestId('mas-webhook-add-btn'));
    fireEvent.input(getByTestId('mas-webhook-name-input'), { target: { value: 'Office iPhone' } });
    fireEvent.input(getByTestId('mas-webhook-device-input'), { target: { value: 'iPhone 13' } });

    // Custom whitelist empty-list warning toggles cleanly as entries are added/cleared.
    fireEvent.click(getByTestId('mas-webhook-custom-filter'));
    const form = getByTestId('mas-webhook-form');
    fireEvent.click(within(form).getByRole('button', { name: 'mobile_assistant_sms.filter.mode_whitelist' }));
    expect(getByTestId('mas-webhook-whitelist-empty-warning')).toBeTruthy();
    const whAllowSenders = getByTestId('mas-webhook-allow-senders-input') as HTMLTextAreaElement;
    expect(whAllowSenders.tagName).toBe('TEXTAREA');
    fireEvent.input(whAllowSenders, { target: { value: '95555\r\n95588' } });
    expect(queryByTestId('mas-webhook-whitelist-empty-warning')).toBeNull();
    fireEvent.input(whAllowSenders, { target: { value: '' } });
    expect(getByTestId('mas-webhook-whitelist-empty-warning')).toBeTruthy();
    fireEvent.input(whAllowSenders, { target: { value: '95555\r\n95588' } });
    fireEvent.click(getByTestId('mas-webhook-submit-btn'));

    await waitFor(() => expect(apiMock.createSmsWebhook).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Office iPhone',
      filterConfig: expect.objectContaining({
        filterMode: 'whitelist',
        allowSenders: ['95555', '95588'],
      }),
    })));
    await waitFor(() => expect(getByTestId('mas-webhook-secret-card')).toBeTruthy());
    expect(getByTestId('mas-webhook-secret-url').textContent).toContain('imsms_secret_token_123456');

    fireEvent.click(getByTestId('mas-webhook-copy-url-btn'));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'https://im.codes/api/mobile-assistant/sms/webhook/imsms_secret_token_123456',
    ));

    fireEvent.click(getByTestId('mas-webhook-test-btn'));
    await waitFor(() => expect(apiMock.sendSmsWebhookTest).toHaveBeenCalledWith(
      'https://im.codes/api/mobile-assistant/sms/webhook/imsms_secret_token_123456',
      expect.objectContaining({ sender: 'mobile_assistant_sms.iphone.test_sms_sender' }),
    ));
    await waitFor(() => expect(getByTestId('mas-webhook-test-result').textContent).toContain('test_ok'));

    // Rotate with inline confirm.
    fireEvent.click(getByTestId('mas-webhook-rotate-btn-wh_1'));
    fireEvent.click(getByTestId('mas-webhook-rotate-confirm-wh_1'));
    await waitFor(() => expect(apiMock.rotateSmsWebhook).toHaveBeenCalledWith('wh_1'));
    await waitFor(() => expect(getByTestId('mas-webhook-secret-url').textContent).toContain('imsms_rotated_token_987654'));

    // Delete with inline confirm.
    fireEvent.click(getByTestId('mas-webhook-delete-btn-wh_1'));
    fireEvent.click(getByTestId('mas-webhook-delete-confirm-wh_1'));
    await waitFor(() => expect(apiMock.deleteSmsWebhook).toHaveBeenCalledWith('wh_1'));
    await waitFor(() => expect(queryByTestId('mas-webhook-secret-card')).toBeNull());
  });

  it('preserves multi-word quoted custom filter phrases when editing an existing webhook', async () => {
    apiMock.listSmsWebhooks.mockResolvedValue([
      {
        ...SAMPLE_WEBHOOK,
        filterConfig: {
          filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST,
          blockOtp: true,
          allowSenders: ['Bank of China', '95555'],
          allowKeywords: ['credit alert'],
          denySenders: [],
          denyKeywords: [],
        },
      },
    ]);

    const { getByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tab-setup')).toBeTruthy());
    fireEvent.click(getByTestId('mas-tab-setup'));
    expect(getByTestId('mas-panel-setup').hidden).toBe(false);
    await waitFor(() => expect(getByTestId('mas-webhook-row-wh_1')).toBeTruthy());

    const row = getByTestId('mas-webhook-row-wh_1');
    fireEvent.click(within(row).getByRole('button', { name: 'mobile_assistant_geofences.edit' }));
    await waitFor(() => expect(getByTestId('mas-webhook-form')).toBeTruthy());
    fireEvent.click(getByTestId('mas-webhook-submit-btn'));

    await waitFor(() => expect(apiMock.updateSmsWebhook).toHaveBeenCalledWith(
      'wh_1',
      expect.objectContaining({
        filterConfig: expect.objectContaining({
          allowSenders: ['Bank of China', '95555'],
          allowKeywords: ['credit alert'],
        }),
      }),
    ));
  });

  it('reuses AgentSessionPicker for dispatch rules (no raw session select/input) and previews multi-value tokens', async () => {
    const { getByTestId, findByTestId } = render(
      <MobileAssistantSmsCard activeServerId="srv_1" activeSessionName="deck_proj_brain" />,
    );
    await waitFor(() => expect(getByTestId('mas-rules-section')).toBeTruthy());

    fireEvent.click(getByTestId('mas-rule-add-btn'));
    const modal = getByTestId('mas-rule-modal');
    // Optional match conditions are collapsed by default; expand to inspect source selector & condition inputs.
    fireEvent.click(getByTestId('mas-rule-conditions-toggle'));
    // Only the optional source scope selector may be a <select> — target session uses AgentSessionPicker.
    expect(modal.querySelectorAll('select')).toHaveLength(1);
    expect(modal.querySelector('#mas-rule-source')).toBeTruthy();

    fireEvent.input(getByTestId('mas-rule-name-input'), { target: { value: 'Flight Alerts' } });
    const ruleSenderInput = getByTestId('mas-rule-sender-input') as HTMLTextAreaElement;
    const ruleBodyInput = getByTestId('mas-rule-body-input') as HTMLTextAreaElement;
    expect(ruleSenderInput.tagName).toBe('TEXTAREA');
    expect(ruleBodyInput.tagName).toBe('TEXTAREA');
    fireEvent.input(ruleSenderInput, { target: { value: '95583\nCA981 "Air China"' } });
    fireEvent.input(ruleBodyInput, { target: { value: '延误\r\n登机口' } });

    expect(getByTestId('mas-rule-sender-chips').textContent).toContain('Air China');
    expect(getByTestId('mas-rule-sender-chips').textContent).toContain('95583');
    expect(getByTestId('mas-rule-body-chips').textContent).toContain('延误');
    expect(getByTestId('mas-rule-body-chips').textContent).toContain('登机口');

    // Open AgentSessionPickerModal and pick a session.
    fireEvent.click(getByTestId('mas-rule-session-trigger'));
    await findByTestId('mas-rule-session-picker-modal');
    const sessionOption = await findByTestId('mas-rule-session-picker-option-srv_1-deck_proj_brain');
    fireEvent.click(sessionOption);

    fireEvent.input(getByTestId('mas-rule-prompt-input'), { target: { value: 'Track flight changes.' } });
    fireEvent.click(getByTestId('mas-rule-save-btn'));

    await waitFor(() => expect(apiMock.createSmsRule).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Flight Alerts',
      senderContains: '95583\nCA981 "Air China"',
      bodyContains: '延误\n登机口',
      targetServerId: 'srv_1',
      targetSessionName: 'deck_proj_brain',
      prompt: 'Track flight changes.',
    })));
  });

  it('supports editing, toggling, and inline-confirmed deleting of existing dispatch rules', async () => {
    const { getByTestId, queryByTestId, findByTestId } = render(
      <MobileAssistantSmsCard activeServerId="srv_1" activeSessionName="deck_proj_brain" />,
    );
    await waitFor(() => expect(getByTestId('mas-rule-row-rule_1')).toBeTruthy());

    // 1. Toggle enabled -> disabled.
    const ruleRow = getByTestId('mas-rule-row-rule_1');
    fireEvent.click(within(ruleRow).getByRole('button', { name: 'mobile_assistant_sms.disable' }));
    await waitFor(() => expect(apiMock.updateSmsRule).toHaveBeenCalledWith('rule_1', { enabled: false }));

    // 2. Edit source, target session via AgentSessionPickerModal, conditions, and prompt.
    fireEvent.click(within(getByTestId('mas-rule-row-rule_1')).getByRole('button', { name: 'mobile_assistant_geofences.edit' }));
    await findByTestId('mas-rule-modal');
    fireEvent.change(getByTestId('mas-rule-source-select'), { target: { value: 'wh:wh_1' } });
    fireEvent.input(getByTestId('mas-rule-sender-input'), { target: { value: '95599\n10086' } });
    fireEvent.input(getByTestId('mas-rule-body-input'), { target: { value: '账单\r\n扣款' } });
    fireEvent.input(getByTestId('mas-rule-prompt-input'), { target: { value: 'Record updated expense.' } });

    fireEvent.click(getByTestId('mas-rule-session-trigger'));
    await findByTestId('mas-rule-session-picker-modal');
    fireEvent.click(await findByTestId('mas-rule-session-picker-show-subs-toggle'));
    fireEvent.click(await findByTestId('mas-rule-session-picker-orphan-toggle-same'));
    fireEvent.click(await findByTestId('mas-rule-session-picker-option-srv_1-deck_sub_worker'));
    fireEvent.click(getByTestId('mas-rule-save-btn'));

    await waitFor(() => expect(apiMock.updateSmsRule).toHaveBeenCalledWith('rule_1', expect.objectContaining({
      deviceId: null,
      webhookId: 'wh_1',
      senderContains: '95599\n10086',
      bodyContains: '账单\n扣款',
      targetServerId: 'srv_1',
      targetSessionName: 'deck_sub_worker',
      prompt: 'Record updated expense.',
    })));

    // 3. Cancel inline delete keeps row; confirming removes it.
    fireEvent.click(getByTestId('mas-rule-delete-btn-rule_1'));
    fireEvent.click(within(getByTestId('mas-rule-row-rule_1')).getByRole('button', { name: 'common.cancel' }));
    expect(apiMock.deleteSmsRule).not.toHaveBeenCalled();
    expect(getByTestId('mas-rule-row-rule_1')).toBeTruthy();

    fireEvent.click(getByTestId('mas-rule-delete-btn-rule_1'));
    fireEvent.click(getByTestId('mas-rule-delete-confirm-rule_1'));
    await waitFor(() => expect(apiMock.deleteSmsRule).toHaveBeenCalledWith('rule_1'));
    await waitFor(() => expect(queryByTestId('mas-rule-row-rule_1')).toBeNull());
  });

  it('supports inbox search, refresh, single delete, and confirmed clear-all', async () => {
    const { getByTestId, queryByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tab-inbox')).toBeTruthy());
    fireEvent.click(getByTestId('mas-tab-inbox'));
    expect(getByTestId('mas-panel-inbox').hidden).toBe(false);
    await waitFor(() => expect(getByTestId('mas-inbox-list')).toBeTruthy());
    expect(getByTestId('mas-inbox-row-msg_2')).toBeTruthy();
    expect(getByTestId('mas-inbox-row-msg_1')).toBeTruthy();

    fireEvent.input(getByTestId('mas-inbox-search-input'), { target: { value: '取件码' } });
    await waitFor(() => expect(apiMock.listSmsMessages).toHaveBeenCalledWith(
      { limit: 30, query: '取件码' },
      undefined,
    ));

    fireEvent.click(getByTestId('mas-inbox-delete-msg_1'));
    await waitFor(() => expect(apiMock.deleteSmsMessage).toHaveBeenCalledWith('msg_1'));
    await waitFor(() => expect(queryByTestId('mas-inbox-row-msg_1')).toBeNull());

    fireEvent.click(getByTestId('mas-inbox-clear-btn'));
    fireEvent.click(getByTestId('mas-inbox-clear-confirm-btn'));
    await waitFor(() => expect(apiMock.clearSmsMessages).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getByTestId('mas-inbox-empty')).toBeTruthy());
  });

  it('isolates Filter and Setup tabs on native iOS, preserves concurrent Android app filters on save, and uses neutral rule source label', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: {},
    };
    let serverFilter: MobileAssistantSmsFilterConfig = {
      filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST,
      blockOtp: true,
      allowSenders: [],
      allowKeywords: [],
      denySenders: [],
      denyKeywords: [],
      allowApps: ['com.tencent.mm'],
      denyApps: ['com.spam.ads'],
    };
    apiMock.getSmsFilter.mockImplementation(async () => ({
      defaultConfig: serverFilter,
      deviceConfig: null,
      effectiveConfig: serverFilter,
      deviceId: null,
    }));
    apiMock.listSmsRules.mockResolvedValue([
      { ...SAMPLE_RULE, id: 'rule_any', deviceId: null, webhookId: null },
    ]);

    const { getByTestId, queryByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tab-filter')).toBeTruthy());

    // Unrestricted rule summary uses neutral source_any key while bound Android device stays selectable in editor.
    expect(getByTestId('mas-rule-row-rule_any').textContent).toContain('mobile_assistant_sms.rules.source_any');
    fireEvent.click(getByTestId('mas-rule-add-btn'));
    fireEvent.click(getByTestId('mas-rule-conditions-toggle'));
    const sourceSelect = getByTestId('mas-rule-source-select') as HTMLSelectElement;
    expect(sourceSelect.options[0]?.textContent).toBe('mobile_assistant_sms.rules.source_any');
    expect([...sourceSelect.options].some((o) => o.textContent?.includes('Pixel 9 (android)'))).toBe(true);
    fireEvent.click(within(getByTestId('mas-rule-modal')).getAllByRole('button', { name: 'common.cancel' })[0]!);

    // Tab count badge MUST exclude Android allowApps/denyApps on iOS.
    expect(queryByTestId('mas-tab-count-filter')).toBeNull();

    // Filter tab hides Android app lists and testApp, uses iOS copy, and still warns when SMS whitelist is empty.
    fireEvent.click(getByTestId('mas-tab-filter'));
    expect(getByTestId('mas-filter-section').textContent).toContain('mobile_assistant_sms.filter.desc_ios');
    expect(getByTestId('mas-filter-advanced-toggle').textContent).toContain('mobile_assistant_sms.filter.advanced_toggle_ios');
    expect(getByTestId('mas-whitelist-empty-warning')).toBeTruthy();

    fireEvent.click(getByTestId('mas-filter-advanced-toggle'));
    expect(queryByTestId('mas-allow-apps-input')).toBeNull();
    expect(queryByTestId('mas-deny-apps-input')).toBeNull();

    fireEvent.click(getByTestId('mas-filter-tester-toggle'));
    expect(queryByTestId('mas-test-app-input')).toBeNull();

    // Simulate Android updating app allow/deny lists on the server AFTER iPhone opened the page.
    serverFilter = {
      ...serverFilter,
      allowApps: ['com.new.android'],
      denyApps: ['com.block.android'],
    };

    // Save on iOS MUST preserve latest server-stored Android allowApps & denyApps untouched.
    fireEvent.input(getByTestId('mas-allow-senders-input'), { target: { value: '95555' } });
    fireEvent.click(getByTestId('mas-filter-save-btn'));
    await waitFor(() => expect(apiMock.saveSmsFilter).toHaveBeenCalledWith({
      filterConfig: expect.objectContaining({
        allowSenders: ['95555'],
        allowApps: ['com.new.android'],
        denyApps: ['com.block.android'],
      }),
    }));

    // Setup tab keeps iOS guides on iOS.
    fireEvent.click(getByTestId('mas-tab-setup'));
    expect(getByTestId('mas-iphone-option-a-toggle')).toBeTruthy();
    expect(getByTestId('mas-shortcuts-guide-toggle')).toBeTruthy();
    expect(queryByTestId('mas-android-native-setup-note')).toBeNull();
  });

  it('disables SMS filter save when initial GET /sms/filter fails so defaults never overwrite hidden server lists', async () => {
    apiMock.getSmsFilter.mockRejectedValue(new Error('network error'));
    const { getByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-load-error')).toBeTruthy());
    fireEvent.click(getByTestId('mas-tab-filter'));
    const saveBtn = getByTestId('mas-filter-save-btn') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect((getByTestId('mas-deny-senders-input') as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(saveBtn);
    expect(apiMock.saveSmsFilter).not.toHaveBeenCalled();
  });

  it('isolates Setup and Filter tabs on native Android with no iPhone Shortcuts guides', async () => {
    (globalThis as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {},
    };

    const { getByTestId, queryByTestId } = render(<MobileAssistantSmsCard />);
    await waitFor(() => expect(getByTestId('mas-tab-filter')).toBeTruthy());

    // Filter tab uses Android-specific description and keeps app filter fields.
    fireEvent.click(getByTestId('mas-tab-filter'));
    expect(getByTestId('mas-filter-section').textContent).toContain('mobile_assistant_sms.filter.desc_android');
    fireEvent.click(getByTestId('mas-filter-advanced-toggle'));
    expect(getByTestId('mas-allow-apps-input')).toBeTruthy();
    expect(getByTestId('mas-deny-apps-input')).toBeTruthy();

    // Setup tab hides iPhone Option A and iOS 6-Shortcuts guide, shows native Android note + neutral webhook copy.
    fireEvent.click(getByTestId('mas-tab-setup'));
    expect(queryByTestId('mas-iphone-option-a-toggle')).toBeNull();
    expect(queryByTestId('mas-shortcuts-guide-toggle')).toBeNull();
    expect(getByTestId('mas-android-native-setup-note')).toBeTruthy();
    const setupText = getByTestId('mas-panel-setup').textContent ?? '';
    expect(setupText).toContain('mobile_assistant_sms.iphone.desc_android');
    expect(setupText).toContain('mobile_assistant_sms.iphone.option_b_title_neutral');
    expect(setupText).toContain('mobile_assistant_sms.iphone.option_b_desc_neutral');
    fireEvent.click(getByTestId('mas-webhook-tutorial-toggle'));
    const tutorialText = getByTestId('mas-webhook-tutorial-body').textContent ?? '';
    expect(tutorialText).toContain('mobile_assistant_sms.iphone.option_b_step2_neutral');
    expect(tutorialText).toContain('mobile_assistant_sms.iphone.option_b_step3_neutral');
    expect(tutorialText).toContain('mobile_assistant_sms.iphone.option_b_step4_neutral');
  });
});
