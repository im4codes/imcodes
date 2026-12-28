import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../shared/agent-message.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import type { TransportProvider } from '../../src/agent/transport-provider.js';

const sessionRecords = vi.hoisted(() => new Map<string, SessionRecord>());

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn() },
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/session-store.js')>();
  return {
    ...actual,
    getSession: (name: string) => sessionRecords.get(name),
  };
});

import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';

function makeSessionRecord(
  name: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return {
    name,
    projectName: 'proj',
    role: name.endsWith('_brain') ? 'brain' : 'w1',
    agentType: AGY_SDK_PROVIDER_ID,
    projectDir: '/tmp/proj',
    state: 'running',
    restarts: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  } as SessionRecord;
}

function makeProvider() {
  let completeCb: ((sessionId: string, message: AgentMessage) => void) | undefined;
  const payloads: Array<Record<string, unknown>> = [];
  const refreshSessionSystemText = vi.fn();
  const provider: TransportProvider = {
    id: AGY_SDK_PROVIDER_ID,
    displayName: 'Mock AG',
    connectionMode: 'sdk',
    sessionOwnership: 'managed',
    capabilities: {
      streaming: true,
      reasoning: false,
      toolCalling: true,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    cancel: vi.fn(),
    respondApproval: vi.fn().mockResolvedValue(undefined),
    initialize: async () => {},
    createSession: async () => 'prov-sess-1',
    send: async (sessionId, payload) => {
      payloads.push(payload as unknown as Record<string, unknown>);
      queueMicrotask(() => {
        completeCb?.(sessionId, {
          role: 'assistant',
          content: 'ok',
          timestamp: Date.now(),
        } as unknown as AgentMessage);
      });
    },
    endSession: async () => {},
    listModels: async () => [],
    refreshSessionSystemText,
    onDelta: () => () => undefined,
    onComplete: (cb) => {
      completeCb = cb;
      return () => { completeCb = undefined; };
    },
    onError: () => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: () => () => undefined,
    onUsage: () => () => undefined,
    onToolCall: () => () => undefined,
  } as unknown as TransportProvider;
  return { provider, payloads, refreshSessionSystemText };
}

describe('TransportSessionRuntime uiLocale plumbing & cache-preserving refresh', () => {
  beforeEach(() => {
    sessionRecords.clear();
  });

  afterEach(() => {
    sessionRecords.clear();
    vi.restoreAllMocks();
  });

  it('injects session transportConfig.uiLocale and refreshes sessionSystemText only on actual normalized changes', async () => {
    const { provider, payloads, refreshSessionSystemText } = makeProvider();
    sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain'));
    const runtime = new TransportSessionRuntime(provider, 'deck_proj_brain');
    try {
      await runtime.initialize({
        sessionKey: 'deck_proj_brain',
        sessionName: 'deck_proj_brain',
        label: 'Brain',
      });
      refreshSessionSystemText.mockClear();

      const sendTurn = async (text: string) => {
        await runtime.send(text);
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
        return String(payloads[payloads.length - 1]?.sessionSystemText ?? '');
      };

      // Turn 1: unset -> no User UI language line, no extra refresh
      expect(await sendTurn('t1')).not.toContain('User UI language:');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(0);

      // Turn 2: still unset -> no refresh
      expect(await sendTurn('t2')).not.toContain('User UI language:');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(0);

      // Turn 3: set to zh-CN -> triggers refresh and emits line
      sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', {
        transportConfig: { uiLocale: 'zh-CN' },
      }));
      expect(await sendTurn('t3')).toContain('- User UI language: zh-CN ');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(1);

      // Turn 4: unchanged zh-CN -> no refresh
      expect(await sendTurn('t4')).toContain('- User UI language: zh-CN ');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(1);

      // Turn 5: equivalent BCP-47 alias zh-Hans-CN -> still normalizes to zh-CN, no refresh
      sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', {
        transportConfig: { uiLocale: 'zh-Hans-CN' as never },
      }));
      expect(await sendTurn('t5')).toContain('- User UI language: zh-CN ');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(1);

      // Turn 6: switched to ja -> triggers refresh and updates line
      sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', {
        transportConfig: { uiLocale: 'ja' },
      }));
      expect(await sendTurn('t6')).toContain('- User UI language: ja ');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(2);

      // Turn 7: cleared -> triggers refresh and removes line
      sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain'));
      expect(await sendTurn('t7')).not.toContain('User UI language:');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(3);
    } finally {
      await runtime.kill();
    }
  });

  it('inherits parent session uiLocale for sub-sessions and terminates cleanly on missing or cyclic parent chains', async () => {
    const { provider, payloads } = makeProvider();
    sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', {
      transportConfig: { uiLocale: 'zh-TW' },
    }));
    sessionRecords.set('deck_sub_child', makeSessionRecord('deck_sub_child', {
      parentSession: 'deck_proj_brain',
      role: 'w1',
    }));

    const childRuntime = new TransportSessionRuntime(provider, 'deck_sub_child');
    try {
      await childRuntime.initialize({
        sessionKey: 'deck_sub_child',
        sessionName: 'deck_sub_child',
        label: 'Child',
      });
      await childRuntime.send('hi');
      await vi.waitFor(() => expect(childRuntime.getStatus()).toBe('idle'));
      expect(String(payloads[payloads.length - 1]?.sessionSystemText ?? '')).toContain('- User UI language: zh-TW ');
    } finally {
      await childRuntime.kill();
    }

    // Cyclic parent chain (A <-> B) terminates cleanly without emitting a locale
    sessionRecords.set('deck_sub_cyc_a', makeSessionRecord('deck_sub_cyc_a', {
      parentSession: 'deck_sub_cyc_b',
      role: 'w1',
    }));
    sessionRecords.set('deck_sub_cyc_b', makeSessionRecord('deck_sub_cyc_b', {
      parentSession: 'deck_sub_cyc_a',
      role: 'w1',
    }));
    const cycRuntime = new TransportSessionRuntime(provider, 'deck_sub_cyc_a');
    try {
      await cycRuntime.initialize({
        sessionKey: 'deck_sub_cyc_a',
        sessionName: 'deck_sub_cyc_a',
        label: 'CycleA',
      });
      await cycRuntime.send('hi');
      await vi.waitFor(() => expect(cycRuntime.getStatus()).toBe('idle'));
      expect(String(payloads[payloads.length - 1]?.sessionSystemText ?? '')).not.toContain('User UI language:');
    } finally {
      await cycRuntime.kill();
    }
  });
});
