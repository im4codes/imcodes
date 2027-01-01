/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_API_PATH,
  QUICK_COLLAB_SEND_STATUS,
  buildQuickCollabComposerReference,
  buildQuickCollabInboundText,
  parseQuickCollabInboundMessage,
  type QuickCollabAgentDto,
} from '@shared/quick-collab-agents.js';
import enLocale from '../src/i18n/locales/en.json';
import zhCNLocale from '../src/i18n/locales/zh-CN.json';
import zhTWLocale from '../src/i18n/locales/zh-TW.json';
import esLocale from '../src/i18n/locales/es.json';
import ruLocale from '../src/i18n/locales/ru.json';
import jaLocale from '../src/i18n/locales/ja.json';
import koLocale from '../src/i18n/locales/ko.json';

const { relayApiFetchMock, mockPrimaryBaseUrl } = vi.hoisted(() => ({
  relayApiFetchMock: vi.fn(),
  mockPrimaryBaseUrl: { value: 'https://primary-a.example' },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, opts?: string | Record<string, unknown>) => {
      if (typeof opts === 'string') return opts;
      if (opts?.count !== undefined) return `${key}:${String(opts.count)}`;
      return key;
    },
  }),
}));

vi.mock('../src/api.js', () => ({
  apiFetch: vi.fn().mockResolvedValue({}),
  getApiBaseUrl: () => mockPrimaryBaseUrl.value,
  deleteAttachment: vi.fn().mockResolvedValue(undefined),
  fetchSessionSupervisorDefaults: vi.fn().mockResolvedValue(null),
  fetchSupervisorDefaults: vi.fn().mockResolvedValue(null),
  getUserPref: vi.fn().mockResolvedValue(null),
  onUserPrefChanged: vi.fn(() => () => {}),
  patchSession: vi.fn().mockResolvedValue(undefined),
  patchSessionSupervision: vi.fn().mockResolvedValue(null),
  patchSubSession: vi.fn().mockResolvedValue(undefined),
  saveSessionSupervisorDefaults: vi.fn(async (_s: string, _n: string, v: unknown) => v),
  saveUserPref: vi.fn().mockResolvedValue(undefined),
  sendSessionViaHttp: vi.fn().mockResolvedValue(undefined),
  streamAttachmentDownloadToWritable: vi.fn(),
  uploadFile: vi.fn(),
}));

vi.mock('../src/multi-relay.js', async () => {
  const actual = await vi.importActual<typeof import('../src/multi-relay.js')>('../src/multi-relay.js');
  return {
    ...actual,
    relayApiFetch: (...args: unknown[]) => relayApiFetchMock(...args),
  };
});

vi.mock('../src/components/AtPicker.js', () => ({ AtPicker: () => null }));
vi.mock('../src/components/CommandPicker.js', () => ({ CommandPicker: () => null }));
vi.mock('../src/components/VoiceInput.js', () => ({ isAvailable: () => false, VoiceInput: () => null }));
vi.mock('../src/components/SessionIdentityTabs.js', () => ({ SessionIdentityTabs: () => null }));

import { SessionControls } from '../src/components/SessionControls.js';
import { QuickCollabInboundCard } from '../src/components/QuickCollabInboundCard.js';
import { __resetQuickCollabAgentsCacheForTests } from '../src/hooks/useQuickCollabAgents.js';
import { setFileRelayUser } from '../src/r2-relay-preference.js';
import {
  formatQuickCollabQuotesPrefix,
  injectQuoteBlockIntoDisplayText,
} from '../src/util/quick-collab-send.js';

function makeAgent(overrides: Partial<QuickCollabAgentDto> = {}): QuickCollabAgentDto {
  return {
    id: 'ag-1',
    hostServerId: 'srv-host',
    hostSessionKey: 'deck_app_brain',
    targetServerId: 'srv-r1',
    targetSessionKey: 'deck_r1_brain',
    targetSessionId: 'r1-1',
    targetKind: 'main',
    customAlias: 'r1',
    defaultName: 'R1:Brain',
    effectiveAlias: 'r1',
    serverName: 'R1',
    online: true,
    sessionLabel: 'Brain',
    projectName: 'r1',
    subLabel: null,
    parentSession: null,
    state: 'idle',
    agentType: 'claude-code',
    missing: false,
    sortOrder: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeWs(serverId: string) {
  return {
    connected: true,
    targetsServer: (sid: string) => sid === serverId,
    getExternalRelayOrigin: () => null,
    getAccountUserId: () => null,
    getExplicitAccountUserId: () => null,
    onMessage: () => () => {},
    onDaemonCapabilitySnapshot: () => () => {},
    sendSessionCommand: vi.fn(),
    sendSessionMessage: vi.fn(),
    sendInput: vi.fn(),
    subSessionSetModel: vi.fn(),
  };
}

function makeQuickData() {
  return {
    data: { commands: [], phrases: [], aliases: [], servers: [] },
    loaded: true,
    error: null,
    refresh: vi.fn(),
  };
}

describe('Quick-Collab quotes & host context UI', () => {
  beforeEach(() => {
    __resetQuickCollabAgentsCacheForTests();
    relayApiFetchMock.mockReset();
    sessionStorage.clear();
    setFileRelayUser('user-a');
  });

  afterEach(() => {
    cleanup();
  });

  it('deduplicates quotes and keeps leading mention capsules intact in displayText', () => {
    const formatted = formatQuickCollabQuotesPrefix(['  first line\nsecond line  ', 'first line\nsecond line', ''], 'task quote');
    expect(formatted.quotes).toEqual(['first line\nsecond line', 'task quote']);
    expect(formatted.block).toBe('> first line\n> second line\n\n> task quote');

    const ref = buildQuickCollabComposerReference('srv-r1', 'deck_r1_brain', 'r1');
    expect(injectQuoteBlockIntoDisplayText(`${ref} help`, 'help', formatted.block)).toBe(
      `${ref} ${formatted.block}\n\nhelp`,
    );
    expect(injectQuoteBlockIntoDisplayText(ref, '', formatted.block)).toBe(
      `${ref} ${formatted.block}`,
    );
  });

  it('unblocks quotes and taskQuote in SessionControls, deduplicates identical quotes, and clears sent quotes while preserving quotes added in flight', async () => {
    let resolveSend!: (v: unknown) => void;
    const sentPayloads: Array<Record<string, unknown>> = [];
    relayApiFetchMock.mockImplementation(async (_origin: unknown, path: string, init?: RequestInit) => {
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/agents`)) {
        return { agents: [makeAgent()] };
      }
      if (path.startsWith(`${QUICK_COLLAB_API_PATH}/send`)) {
        sentPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Promise((resolve) => { resolveSend = resolve; });
      }
      return {};
    });

    const onRemoveQuote = vi.fn();
    const onRemoveTaskQuote = vi.fn();
    const ref = buildQuickCollabComposerReference('srv-r1', 'deck_r1_brain', 'r1');
    const props = {
      ws: makeWs('srv-host') as any,
      activeSession: { name: 'deck_app_brain', project: 'app', role: 'brain', agentType: 'claude-code', state: 'idle' } as any,
      connected: true,
      serverId: 'srv-host',
      quickData: makeQuickData() as any,
      onSend: vi.fn(),
      quotes: ['alpha quote', 'alpha quote'],
      taskQuote: 'beta task quote',
      onRemoveQuote,
      onRemoveTaskQuote,
    };
    const view = render(<SessionControls {...props} />);
    await waitFor(() => {
      expect(relayApiFetchMock.mock.calls.some((call) => String(call[1]).startsWith(`${QUICK_COLLAB_API_PATH}/agents`))).toBe(true);
    });

    const input = view.container.querySelector('.controls-input[contenteditable="true"]') as HTMLDivElement;
    input.textContent = `${ref} 帮我看下`;
    fireEvent.input(input);
    fireEvent.click(view.container.querySelector('button.btn-primary') as HTMLButtonElement);

    await waitFor(() => {
      expect(sentPayloads).toHaveLength(1);
    });
    expect(sentPayloads[0]!.body).toBe('> alpha quote\n\n> beta task quote\n\n帮我看下');
    expect(sentPayloads[0]!.displayText).toBe(`${ref} > alpha quote\n\n> beta task quote\n\n帮我看下`);

    // Simulate user adding a third quote while send is in flight: only the 2 sent quotes get removed.
    view.rerender(<SessionControls {...props} quotes={['alpha quote', 'alpha quote', 'new in-flight quote']} />);
    resolveSend({
      correlationId: 'qcc_q1',
      results: [{ serverId: 'srv-r1', sessionKey: 'deck_r1_brain', kind: 'main', alias: 'r1', messageId: 'm1', status: QUICK_COLLAB_SEND_STATUS.DELIVERED }],
    });

    await waitFor(() => {
      expect(onRemoveQuote.mock.calls).toEqual([[1], [0]]);
      expect(onRemoveTaskQuote).toHaveBeenCalledTimes(1);
    });
  });

  it('strips <imcodes-host-recent-context> from QuickCollabInboundCard body and renders hostContextLines inside details', () => {
    const raw = buildQuickCollabInboundText({
      messageId: 'm1',
      correlationId: 'qcc_1',
      threadId: 'qct_1',
      originServerId: 'srv-host',
      originServerName: 'Host',
      originSessionKey: 'deck_host_brain',
      originAlias: 'Host',
      hostServerId: 'srv-host',
      hostSessionKey: 'deck_host_brain',
      hostLabel: 'Host',
      targetServerId: 'srv-mini',
      targetSessionKey: 'deck_mini_brain',
      targetKind: 'main',
      targetAlias: 'mini',
      hostContext: [
        { id: 'e1', role: 'user', text: '讨论 1v1 上下文', ts: 100 },
        { id: 'e2', role: 'assistant', senderAlias: 'Host', text: '已定位广州节点延迟', ts: 200 },
      ],
      body: '交给 mini 跟进',
      hopCount: 1,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });
    const parsed = parseQuickCollabInboundMessage(raw)!;
    expect(parsed).not.toBeNull();
    const view = render(<QuickCollabInboundCard message={parsed} eventId="evt-1" ts={Date.now()} />);
    expect(view.container.textContent).toContain('交给 mini 跟进');
    expect(view.container.textContent).not.toContain('讨论 1v1 上下文');

    fireEvent.click(view.container.querySelector('.chat-collab-card-toggle') as HTMLButtonElement);
    expect(view.container.textContent).toContain('quick_collab.detail_host_context');
    expect(view.container.textContent).toContain('讨论 1v1 上下文');
    expect(view.container.textContent).toContain('已定位广州节点延迟');
  });

  it('keeps detail_host_context and updated error_unsupported_attachments across all 7 locales', () => {
    const locales = [enLocale, zhCNLocale, zhTWLocale, esLocale, ruLocale, jaLocale, koLocale];
    for (const loc of locales) {
      expect(typeof loc.quick_collab.detail_host_context).toBe('string');
      expect(loc.quick_collab.detail_host_context.trim().length).toBeGreaterThan(0);
      expect(loc.quick_collab.error_unsupported_attachments).not.toMatch(/quotes|引用|цитат|citas|인용/i);
    }
  });
});
