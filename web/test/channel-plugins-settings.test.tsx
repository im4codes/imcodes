/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import {
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_RUNTIME_STATUSES,
  CHANNEL_TRANSPORTS,
  type ChannelBindingDto,
  type ChannelBotDto,
  type ChannelPluginManifest,
} from '@shared/channel-plugins.js';
import {
  AUTOMATION_WEBHOOK_PROVIDER_VALUES,
  type AutomationWebhookDto,
} from '@shared/automation-webhooks.js';
import { listAutomationWebhookProviderCatalog } from '@shared/automation-webhook-providers.js';
import enLocale from '../src/i18n/locales/en.json';
import zhCNLocale from '../src/i18n/locales/zh-CN.json';
import { ChannelPluginsSettings } from '../src/components/ChannelPluginsSettings.js';
import { SettingsPage } from '../src/pages/SettingsPage.js';
import {
  buildBotConfigPayload,
  findMissingRequiredFields,
  isFieldVisibleForTransport,
} from '../src/util/channel-plugins-ui.js';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(TEST_DIR, '..');

const apiFetchMock = vi.fn();

vi.mock('../src/api.js', () => ({
  ApiError: class ApiError extends Error {
    constructor(public status: number, public body?: unknown) {
      super(typeof body === 'string' ? body : 'api_error');
    }
  },
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  passwordChange: vi.fn(),
  passkeyVerifyBegin: vi.fn(),
  passwordSetupDirect: vi.fn(),
  passwordSetupWithPasskey: vi.fn(),
  updateDisplayName: vi.fn(),
  listPasskeys: vi.fn().mockResolvedValue({ credentials: [] }),
  deletePasskey: vi.fn(),
  passkeyRegisterBegin: vi.fn(),
  passkeyRegisterComplete: vi.fn(),
}));

vi.mock('../src/api/quick-collab.js', () => ({
  listQuickCollabCandidates: vi.fn().mockResolvedValue({
    currentSubs: [],
    sameServer: [],
    remoteServers: [],
  }),
}));

function lookupKey(obj: Record<string, unknown>, key: string): string | undefined {
  const parts = key.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return typeof cur === 'string' ? cur : undefined;
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string, opts?: Record<string, unknown>) => {
      let val = lookupKey(zhCNLocale as unknown as Record<string, unknown>, key)
        ?? lookupKey(enLocale as unknown as Record<string, unknown>, key)
        ?? (typeof opts?.defaultValue === 'string' ? opts.defaultValue : key);
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          if (k === 'defaultValue') continue;
          val = val.replaceAll(`{{${k}}}`, String(v));
        }
      }
      return val;
    },
  }),
}));

const FEISHU_MANIFEST: ChannelPluginManifest = {
  id: 'feishu',
  name: 'Feishu / Lark',
  category: CHANNEL_CATEGORIES.IM,
  transports: [
    CHANNEL_TRANSPORTS.LONG_CONN,
    CHANNEL_TRANSPORTS.WEBHOOK,
    CHANNEL_TRANSPORTS.OUTBOUND_ONLY,
  ],
  defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
  builtin: true,
  maxMessageLength: 16000,
  supportsThreadedReplies: true,
  supportsMarkdown: true,
  supportsApprovalCards: true,
  supportsAttachments: true,
  configFields: [
    {
      key: 'domain',
      labelKey: 'channels.field_feishu_domain',
      labelFallback: 'Region / Domain',
      type: CHANNEL_FIELD_TYPES.SELECT,
      defaultValue: 'feishu',
      options: [
        { value: 'feishu', labelKey: 'channels.feishu_cn', labelFallback: 'Feishu (China)' },
        { value: 'lark', labelKey: 'channels.feishu_lark', labelFallback: 'Lark (Global)' },
      ],
    },
    {
      key: 'appId',
      labelKey: 'channels.field_app_id',
      labelFallback: 'App ID',
      type: CHANNEL_FIELD_TYPES.STRING,
      requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
    },
    {
      key: 'appSecret',
      labelKey: 'channels.field_app_secret',
      labelFallback: 'App Secret',
      type: CHANNEL_FIELD_TYPES.SECRET,
      requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK],
    },
    {
      key: 'encryptKey',
      labelKey: 'channels.field_encrypt_key',
      labelFallback: 'Encrypt Key',
      type: CHANNEL_FIELD_TYPES.SECRET,
      requiredForTransports: [CHANNEL_TRANSPORTS.WEBHOOK],
    },
    {
      key: 'webhookUrl',
      labelKey: 'channels.field_webhook_url',
      labelFallback: 'Webhook URL',
      type: CHANNEL_FIELD_TYPES.URL,
      requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    },
  ],
};

const EXTERNAL_MANIFEST: ChannelPluginManifest = {
  id: 'ext_crm_bridge',
  name: 'Custom CRM Bridge',
  category: CHANNEL_CATEGORIES.BRIDGE,
  transports: [CHANNEL_TRANSPORTS.WEBHOOK],
  defaultTransport: CHANNEL_TRANSPORTS.WEBHOOK,
  builtin: false,
  maxMessageLength: 4000,
  supportsThreadedReplies: false,
  supportsMarkdown: false,
  supportsApprovalCards: false,
  supportsAttachments: false,
  configFields: [
    {
      key: 'endpointUrl',
      labelKey: 'channels.ext_crm_endpoint',
      labelFallback: 'CRM Endpoint URL',
      type: CHANNEL_FIELD_TYPES.URL,
      required: true,
    },
    {
      key: 'apiToken',
      labelKey: 'channels.ext_crm_token',
      labelFallback: 'CRM API Token',
      type: CHANNEL_FIELD_TYPES.SECRET,
      required: true,
    },
  ],
};

const EXISTING_FEISHU_BOT: ChannelBotDto = {
  botId: 'bot_feishu_1',
  pluginId: 'feishu',
  label: 'Ops Feishu',
  transport: CHANNEL_TRANSPORTS.WEBHOOK,
  enabled: true,
  defaultServerId: 'srv-1',
  defaultSessionName: 'deck_app_brain',
  allowedChannels: ['oc_123'],
  allowedUsers: ['ou_456'],
  notifyConfig: {
    askQuestion: true,
    workReports: true,
    cronAlerts: false,
    targetChannelId: 'oc_123',
  },
  configuredKeys: ['domain', 'appId', 'appSecret', 'encryptKey'],
  runtimeStatus: CHANNEL_RUNTIME_STATUSES.ONLINE,
  runtimeError: null,
  lastEventAt: Date.now(),
  webhookUrl: '/webhook/channel/bot_feishu_1',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

const SAMPLE_SESSIONS = [
  {
    serverId: 'srv-1',
    serverName: 'Dev Server',
    sessionName: 'deck_app_brain',
    sessionLabel: 'App Brain',
    projectName: 'app',
    online: true,
  },
];

const PROVIDER_CATALOG = listAutomationWebhookProviderCatalog();

function installDefaultApiMock(overrides?: {
  catalog?: ChannelPluginManifest[];
  bots?: ChannelBotDto[];
  bindings?: ChannelBindingDto[];
  triggers?: AutomationWebhookDto[];
}) {
  const catalog = overrides?.catalog ?? [FEISHU_MANIFEST, EXTERNAL_MANIFEST];
  let bots = [...(overrides?.bots ?? [EXISTING_FEISHU_BOT])];
  let bindings = [...(overrides?.bindings ?? [])];
  let triggers = [...(overrides?.triggers ?? [])];

  apiFetchMock.mockImplementation(async (path: string, opts?: { method?: string; body?: string }) => {
    const method = (opts?.method ?? 'GET').toUpperCase();
    const parsedBody = opts?.body ? JSON.parse(opts.body) as Record<string, unknown> : undefined;

    if (path === '/api/channel-plugins/catalog') return { plugins: catalog };
    if (path === '/api/channel-plugins/bots' && method === 'GET') return { bots };
    if (path === '/api/channel-plugins/bots' && method === 'POST') {
      const created: ChannelBotDto = {
        botId: `bot_new_${bots.length + 1}`,
        pluginId: String(parsedBody?.pluginId),
        label: (parsedBody?.label as string | null) ?? null,
        transport: (parsedBody?.transport as ChannelBotDto['transport']) ?? CHANNEL_TRANSPORTS.WEBHOOK,
        enabled: parsedBody?.enabled !== false,
        defaultServerId: (parsedBody?.defaultServerId as string | null) ?? null,
        defaultSessionName: (parsedBody?.defaultSessionName as string | null) ?? null,
        allowedChannels: (parsedBody?.allowedChannels as string[]) ?? [],
        allowedUsers: (parsedBody?.allowedUsers as string[]) ?? [],
        notifyConfig: (parsedBody?.notifyConfig as ChannelBotDto['notifyConfig']) ?? {},
        configuredKeys: Object.keys((parsedBody?.config as Record<string, string>) ?? {}),
        runtimeStatus: CHANNEL_RUNTIME_STATUSES.IDLE,
        runtimeError: null,
        lastEventAt: null,
        webhookUrl: '/webhook/channel/bot_new_1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      bots = [created, ...bots];
      return { bot: created };
    }
    if (path.startsWith('/api/channel-plugins/bots/') && path.endsWith('/test') && method === 'POST') {
      const botId = path.split('/')[4];
      if (botId === 'bot_fail') {
        return { ok: false, error: 'upstream_timeout' };
      }
      return { ok: true, message: 'pong_ok' };
    }
    if (path.startsWith('/api/channel-plugins/bots/') && path.endsWith('/bindings') && method === 'GET') {
      return { bindings };
    }
    if (path.startsWith('/api/channel-plugins/bots/') && path.endsWith('/bindings') && method === 'POST') {
      const createdBinding: ChannelBindingDto = {
        id: `bind_${bindings.length + 1}`,
        serverId: String(parsedBody?.serverId),
        platform: 'feishu',
        channelId: String(parsedBody?.channelId),
        bindingType: String(parsedBody?.bindingType ?? 'session'),
        target: String(parsedBody?.target),
        botId: path.split('/')[4] ?? null,
        createdAt: Date.now(),
      };
      bindings = [...bindings, createdBinding];
      return { ok: true, bindings };
    }
    if (path.includes('/bindings/') && method === 'DELETE') {
      const bindingId = path.split('/').pop();
      bindings = bindings.filter((b) => b.id !== bindingId);
      return { ok: true };
    }
    if (path.startsWith('/api/channel-plugins/bots/') && method === 'PATCH') {
      const botId = path.split('/')[4];
      const existing = bots.find((b) => b.botId === botId) ?? EXISTING_FEISHU_BOT;
      const updated: ChannelBotDto = {
        ...existing,
        ...(parsedBody?.label !== undefined ? { label: parsedBody.label as string | null } : {}),
        ...(parsedBody?.enabled !== undefined ? { enabled: Boolean(parsedBody.enabled) } : {}),
        ...(parsedBody?.transport !== undefined ? { transport: parsedBody.transport as ChannelBotDto['transport'] } : {}),
        ...(parsedBody?.notifyConfig !== undefined ? { notifyConfig: parsedBody.notifyConfig as ChannelBotDto['notifyConfig'] } : {}),
      };
      bots = bots.map((b) => (b.botId === botId ? updated : b));
      return { bot: updated };
    }
    if (path.startsWith('/api/channel-plugins/bots/') && method === 'DELETE') {
      const botId = path.split('/')[4];
      bots = bots.filter((b) => b.botId !== botId);
      return { ok: true };
    }
    if (path === '/api/automation-webhooks/providers') return { providers: PROVIDER_CATALOG };
    if (path === '/api/automation-webhooks' && method === 'GET') return { triggers };
    if (path === '/api/automation-webhooks' && method === 'POST') {
      const created: AutomationWebhookDto = {
        id: `awh_${triggers.length + 1}`,
        serverId: String(parsedBody?.serverId),
        sessionName: String(parsedBody?.sessionName),
        name: String(parsedBody?.name),
        provider: parsedBody?.provider as AutomationWebhookDto['provider'],
        filters: (parsedBody?.filters as AutomationWebhookDto['filters']) ?? {},
        promptTemplate: String(parsedBody?.promptTemplate ?? ''),
        enabled: parsedBody?.enabled !== false,
        webhookPath: `/webhook/automation/awh_${triggers.length + 1}`,
        triggerCount: 0,
        lastTriggeredAt: null,
        lastStatus: null,
        lastDeliveryId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      triggers = [created, ...triggers];
      return { trigger: created, secret: 'sec_once_created_123', webhookPath: created.webhookPath };
    }
    if (path.startsWith('/api/automation-webhooks/') && path.endsWith('/rotate-secret') && method === 'POST') {
      return { id: path.split('/')[3], secret: 'sec_once_rotated_456', updatedAt: Date.now() };
    }
    if (path.startsWith('/api/automation-webhooks/') && method === 'PATCH') {
      const id = path.split('/')[3];
      const existing = triggers.find((tr) => tr.id === id)!;
      const updated = {
        ...existing,
        ...(parsedBody?.enabled !== undefined ? { enabled: Boolean(parsedBody.enabled) } : {}),
        ...(parsedBody?.name !== undefined ? { name: String(parsedBody.name) } : {}),
      };
      triggers = triggers.map((tr) => (tr.id === id ? updated : tr));
      return { trigger: updated };
    }
    if (path.startsWith('/api/automation-webhooks/') && method === 'DELETE') {
      const id = path.split('/')[3];
      triggers = triggers.filter((tr) => tr.id !== id);
      return { ok: true };
    }
    if (path === '/api/server') {
      return { servers: [{ id: 'srv-1', name: 'Dev Server', status: 'online' }] };
    }
    if (path === '/api/server/srv-1/sessions') {
      return {
        sessions: [
          { name: 'deck_app_brain', label: 'App Brain', project_name: 'app', agent_type: 'claude-code', state: 'idle' },
        ],
      };
    }
    return {};
  });
}

describe('channel-plugins-ui helpers', () => {
  it('filters fields dynamically by transport and never sends empty secret in edit mode', () => {
    const appIdField = FEISHU_MANIFEST.configFields.find((f) => f.key === 'appId')!;
    const encryptKeyField = FEISHU_MANIFEST.configFields.find((f) => f.key === 'encryptKey')!;
    const webhookUrlField = FEISHU_MANIFEST.configFields.find((f) => f.key === 'webhookUrl')!;

    expect(isFieldVisibleForTransport(appIdField, CHANNEL_TRANSPORTS.LONG_CONN)).toBe(true);
    expect(isFieldVisibleForTransport(encryptKeyField, CHANNEL_TRANSPORTS.LONG_CONN)).toBe(false);
    expect(isFieldVisibleForTransport(encryptKeyField, CHANNEL_TRANSPORTS.WEBHOOK)).toBe(true);
    expect(isFieldVisibleForTransport(appIdField, CHANNEL_TRANSPORTS.OUTBOUND_ONLY)).toBe(false);
    expect(isFieldVisibleForTransport(webhookUrlField, CHANNEL_TRANSPORTS.OUTBOUND_ONLY)).toBe(true);

    const dirty = new Set(['appSecret', 'appId']);
    const patch = buildBotConfigPayload(
      FEISHU_MANIFEST,
      CHANNEL_TRANSPORTS.WEBHOOK,
      { appId: 'cli_updated', appSecret: '   ', encryptKey: '' },
      dirty,
      'edit',
    );
    expect(patch).toEqual({ appId: 'cli_updated' });
    expect('appSecret' in patch).toBe(false);
    expect('encryptKey' in patch).toBe(false);

    const missingOnEdit = findMissingRequiredFields(
      FEISHU_MANIFEST,
      CHANNEL_TRANSPORTS.WEBHOOK,
      { appId: '', appSecret: '', encryptKey: '' },
      ['appId', 'appSecret', 'encryptKey'],
      'edit',
    );
    expect(missingOnEdit).toEqual([]);
  });
});

describe('ChannelPluginsSettings & SettingsPage integration', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('registers Bots & Integrations tab in SettingsPage and renders ChannelPluginsSettings', async () => {
    installDefaultApiMock();
    render(
      <SettingsPage
        displayName="Test"
        username="test"
        hasPassword={false}
        serverUrl="https://im.example.com"
        onBack={() => {}}
        onDisplayNameChanged={() => {}}
        onUserAuthUpdated={() => {}}
      />,
    );

    const tab = screen.getByRole('tab', { name: '机器人与集成' });
    fireEvent.click(tab);

    await waitFor(() => {
      expect(screen.getByTestId('channel-plugins-settings')).toBeTruthy();
      expect(screen.getByTestId('cp-bot-card-bot_feishu_1')).toBeTruthy();
    });
  });

  it('switches form fields dynamically with transport mode and omits empty secret on PATCH edit', async () => {
    installDefaultApiMock();
    render(
      <ChannelPluginsSettings
        serverUrl="https://im.example.com"
        availableSessions={SAMPLE_SESSIONS}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('cp-bot-edit-bot_feishu_1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-bot-edit-bot_feishu_1'));

    const secretInput = screen.getByTestId('cp-field-appSecret') as HTMLInputElement;
    expect(secretInput.value).toBe('');
    expect(secretInput.placeholder).toContain('留空保持不变');
    expect(screen.getByTestId('cp-configured-appSecret')).toBeTruthy();
    expect(screen.getByTestId('cp-webhook-url-value').textContent).toBe('https://im.example.com/webhook/channel/bot_feishu_1');

    // Copy webhook URL
    fireEvent.click(screen.getByTestId('cp-webhook-copy-btn'));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://im.example.com/webhook/channel/bot_feishu_1');
    });

    // Switching to outbound_only hides appId/appSecret/encryptKey and shows webhookUrl
    fireEvent.click(screen.getByTestId('cp-transport-outbound_only'));
    expect(screen.queryByTestId('cp-field-appId')).toBeNull();
    expect(screen.queryByTestId('cp-field-encryptKey')).toBeNull();
    expect(screen.getByTestId('cp-field-webhookUrl')).toBeTruthy();

    // Switch back to webhook and submit with label change only (touching secret with spaces)
    fireEvent.click(screen.getByTestId('cp-transport-webhook'));
    fireEvent.input(screen.getByTestId('cp-field-appSecret'), { target: { value: '   ' } });
    fireEvent.input(screen.getByTestId('cp-bot-label-input'), { target: { value: 'Ops Feishu Updated' } });
    fireEvent.click(screen.getByTestId('cp-editor-save-btn'));

    await waitFor(() => {
      const patchCall = apiFetchMock.mock.calls.find(
        ([url, opts]) => url === '/api/channel-plugins/bots/bot_feishu_1' && opts?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      const sentBody = JSON.parse(patchCall![1].body) as Record<string, unknown>;
      expect(sentBody.label).toBe('Ops Feishu Updated');
      expect(sentBody.config).toBeUndefined();
    });
  });

  it('renders unknown external plugin dynamically, creates with AgentSessionPicker, tests, and deletes', async () => {
    installDefaultApiMock({ bots: [] });
    render(
      <ChannelPluginsSettings
        serverUrl="https://im.example.com"
        availableSessions={SAMPLE_SESSIONS}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('cp-catalog-group-external')).toBeTruthy();
      expect(screen.getByTestId('cp-plugin-card-ext_crm_bridge')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('cp-plugin-connect-ext_crm_bridge'));
    fireEvent.input(screen.getByTestId('cp-field-endpointUrl'), { target: { value: 'https://crm.example.com/hook' } });
    fireEvent.input(screen.getByTestId('cp-field-apiToken'), { target: { value: 'tok_secret_ext' } });

    // Pick default session using reused AgentSessionPicker
    fireEvent.click(screen.getByTestId('cp-default-session-trigger'));
    await waitFor(() => expect(screen.getByTestId('cp-session-picker-modal')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-session-picker-option-srv-1-deck_app_brain'));

    fireEvent.click(screen.getByTestId('cp-editor-save-btn'));

    await waitFor(() => {
      const postCall = apiFetchMock.mock.calls.find(
        ([url, opts]) => url === '/api/channel-plugins/bots' && opts?.method === 'POST',
      );
      expect(postCall).toBeTruthy();
      const body = JSON.parse(postCall![1].body) as Record<string, unknown>;
      expect(body.pluginId).toBe('ext_crm_bridge');
      expect(body.defaultServerId).toBe('srv-1');
      expect(body.defaultSessionName).toBe('deck_app_brain');
      expect(body.config).toEqual({ endpointUrl: 'https://crm.example.com/hook', apiToken: 'tok_secret_ext' });
    });

    await waitFor(() => expect(screen.getByTestId('cp-bot-card-bot_new_1')).toBeTruthy());

    // Test send success feedback
    fireEvent.click(screen.getByTestId('cp-bot-test-bot_new_1'));
    await waitFor(() => {
      expect(screen.getByTestId('cp-bot-test-result-bot_new_1').textContent).toContain('pong_ok');
    });

    // Delete with inline confirm
    fireEvent.click(screen.getByTestId('cp-bot-delete-bot_new_1'));
    fireEvent.click(screen.getByTestId('cp-bot-confirm-delete-bot_new_1'));
    await waitFor(() => expect(screen.queryByTestId('cp-bot-card-bot_new_1')).toBeNull());
  });

  it('shows failure feedback on test send and manages channel bindings CRUD', async () => {
    installDefaultApiMock({
      bots: [{ ...EXISTING_FEISHU_BOT, botId: 'bot_fail' }],
      bindings: [{
        id: 'bind_existing',
        serverId: 'srv-1',
        platform: 'feishu',
        channelId: 'oc_existing',
        bindingType: 'session',
        target: 'deck_app_brain',
        botId: 'bot_fail',
        createdAt: Date.now(),
      }],
    });
    render(
      <ChannelPluginsSettings
        serverUrl="https://im.example.com"
        availableSessions={SAMPLE_SESSIONS}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('cp-bot-test-bot_fail')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-bot-test-bot_fail'));
    await waitFor(() => {
      expect(screen.getByTestId('cp-bot-test-result-bot_fail').textContent).toContain('upstream_timeout');
    });

    fireEvent.click(screen.getByTestId('cp-bot-bindings-bot_fail'));
    await waitFor(() => expect(screen.getByTestId('cp-binding-row-bind_existing')).toBeTruthy());

    fireEvent.input(screen.getByTestId('cp-binding-channel-input'), { target: { value: 'oc_new_group' } });
    fireEvent.click(screen.getByTestId('cp-binding-session-trigger'));
    await waitFor(() => expect(screen.getByTestId('cp-binding-session-picker-modal')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-binding-session-picker-option-srv-1-deck_app_brain'));
    fireEvent.click(screen.getByTestId('cp-binding-add-btn'));

    await waitFor(() => expect(screen.getByTestId('cp-binding-row-bind_2')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-binding-delete-bind_existing'));
    await waitFor(() => expect(screen.queryByTestId('cp-binding-row-bind_existing')).toBeNull());
  });

  it('lists all 7 automation webhook providers and shows one-time secret on create and rotate', async () => {
    installDefaultApiMock();
    render(
      <ChannelPluginsSettings
        serverUrl="https://im.example.com"
        availableSessions={SAMPLE_SESSIONS}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('cp-subtab-webhooks')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-subtab-webhooks'));

    await waitFor(() => {
      for (const providerId of AUTOMATION_WEBHOOK_PROVIDER_VALUES) {
        expect(screen.getByTestId(`cp-webhook-provider-add-${providerId}`)).toBeTruthy();
      }
    });

    // Create a Feishu Bitable trigger with custom secret limit check & AgentSessionPicker
    fireEvent.click(screen.getByTestId('cp-webhook-provider-add-feishu_bitable'));
    expect(screen.getByTestId('cp-webhook-editor-modal')).toBeTruthy();
    fireEvent.input(screen.getByTestId('cp-wh-name-input'), { target: { value: 'Bitable Sync' } });
    fireEvent.input(screen.getByTestId('cp-wh-events-input'), { target: { value: 'drive.file.bitable_record_changed_v1' } });
    fireEvent.click(screen.getByTestId('cp-wh-session-trigger'));
    await waitFor(() => expect(screen.getByTestId('cp-wh-session-picker-modal')).toBeTruthy());
    fireEvent.click(screen.getByTestId('cp-wh-session-picker-option-srv-1-deck_app_brain'));
    fireEvent.click(screen.getByTestId('cp-wh-save-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('cp-webhook-issued-secret-value').textContent).toBe('sec_once_created_123');
    });

    // Rotate secret reveals new one-time secret
    fireEvent.click(screen.getByTestId('cp-webhook-rotate-awh_1'));
    await waitFor(() => {
      expect(screen.getByTestId('cp-webhook-issued-secret-value').textContent).toBe('sec_once_rotated_456');
    });

    // Toggle disabled
    fireEvent.click(screen.getByTestId('cp-webhook-toggle-awh_1'));
    await waitFor(() => {
      const patchCall = apiFetchMock.mock.calls.find(
        ([url, opts]) => url === '/api/automation-webhooks/awh_1' && opts?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      expect(JSON.parse(patchCall![1].body)).toEqual({ enabled: false });
    });
  });

  it('keeps dark/light CSS imports in the required order and proper modal layering', () => {
    const stylesCss = readFileSync(resolve(WEB_DIR, 'src/styles.css'), 'utf8');
    const lightCss = readFileSync(resolve(WEB_DIR, 'src/styles-light.css'), 'utf8');
    const cpCss = readFileSync(resolve(WEB_DIR, 'src/styles/24-channel-plugins.css'), 'utf8');

    const cpIdx = stylesCss.indexOf('./styles/24-channel-plugins.css');
    const mobileIdx = stylesCss.indexOf('./styles/15-node-terminal-mobile-part1.css');
    expect(cpIdx).toBeGreaterThan(-1);
    expect(mobileIdx).toBeGreaterThan(cpIdx);
    expect(lightCss).toContain('./styles/light/15-channel-plugins.css');
    expect(cpCss).toMatch(/\.quick-collab-modal-backdrop\.cp-modal-backdrop\s*\{[^}]*z-index:\s*10025/);
  });
});
