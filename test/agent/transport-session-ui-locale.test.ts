import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../shared/agent-message.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE,
  CRON_JOB_NAME_LANGUAGE_RULE,
} from '../../shared/cron-types.js';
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
    listSessions: () => [...sessionRecords.values()],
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

  it('ignores malformed prefix-matching, control-char, or duplicate-variant child uiLocale tags (before any trimming legacy read) and inherits valid parent or legacy snapshot uiLocale', async () => {
    const { provider, payloads } = makeProvider();
    sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', {
      transportConfig: { uiLocale: 'es' },
    }));
    const invalidConfigs: Array<Record<string, unknown>> = [
      { uiLocale: 'en-@@@' },
      { uiLocale: 'zh-not a locale' },
      { uiLocale: 'ja-\nINVALID' },
      { uiLocale: 'zh-not-a-locale' },
      { uiLocale: 'en\n' },
      { uiLocale: 'zh-TW\r' },
      { uiLocale: 'en\t' },
      { uiLocale: 'en-1901-1901' },
      { supervision: { uiLocale: 'zh-TW\r' } },
    ];
    for (const cfg of invalidConfigs) {
      const childKey = `deck_sub_bad_${Math.random().toString(36).slice(2, 8)}`;
      sessionRecords.set(childKey, makeSessionRecord(childKey, {
        parentSession: 'deck_proj_brain',
        role: 'w1',
        transportConfig: cfg as never,
      }));
      const runtime = new TransportSessionRuntime(provider, childKey);
      try {
        await runtime.initialize({
          sessionKey: childKey,
          sessionName: childKey,
          label: 'Child',
        });
        await runtime.send('hello');
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
        expect(String(payloads[payloads.length - 1]?.sessionSystemText ?? '')).toContain('- User UI language: es ');
      } finally {
        await runtime.kill();
      }
    }

    // Invalid raw top-level value falls back to valid legacy supervision snapshot before parent.
    sessionRecords.set('deck_sub_legacy_fallback', makeSessionRecord('deck_sub_legacy_fallback', {
      parentSession: 'deck_proj_brain',
      role: 'w1',
      transportConfig: { uiLocale: 'en\n', supervision: { uiLocale: 'ko' } } as never,
    }));
    const fallbackRuntime = new TransportSessionRuntime(provider, 'deck_sub_legacy_fallback');
    try {
      await fallbackRuntime.initialize({
        sessionKey: 'deck_sub_legacy_fallback',
        sessionName: 'deck_sub_legacy_fallback',
        label: 'LegacyFallback',
      });
      await fallbackRuntime.send('hello');
      await vi.waitFor(() => expect(fallbackRuntime.getStatus()).toBe('idle'));
      expect(String(payloads[payloads.length - 1]?.sessionSystemText ?? '')).toContain('- User UI language: ko ');
    } finally {
      await fallbackRuntime.kill();
    }

    // Valid BCP-47 extension tags resolve from extension-free baseName.
    for (const [rawTag, expected] of [
      ['ja-JP-u-ca-japanese', 'ja'],
      ['zh-Hant-HK-u-nu-hanidec', 'zh-TW'],
      ['zh-CN-t-zh-hant', 'zh-CN'],
    ] as const) {
      const childKey = `deck_sub_ext_${Math.random().toString(36).slice(2, 8)}`;
      sessionRecords.set(childKey, makeSessionRecord(childKey, {
        parentSession: 'deck_proj_brain',
        role: 'w1',
        transportConfig: { uiLocale: rawTag } as never,
      }));
      const runtime = new TransportSessionRuntime(provider, childKey);
      try {
        await runtime.initialize({
          sessionKey: childKey,
          sessionName: childKey,
          label: 'ChildExt',
        });
        await runtime.send('hello');
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
        expect(String(payloads[payloads.length - 1]?.sessionSystemText ?? '')).toContain(`- User UI language: ${expected} `);
      } finally {
        await runtime.kill();
      }
    }
  });

  it('keeps sessionSystemText invariant across runtime.send("/compact") while keeping raw /compact clean', async () => {
    const { provider, payloads } = makeProvider();
    sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain', {
      transportConfig: { uiLocale: 'zh-CN' },
    }));
    const runtime = new TransportSessionRuntime(provider, 'deck_proj_brain');
    try {
      await runtime.initialize({
        sessionKey: 'deck_proj_brain',
        sessionName: 'deck_proj_brain',
        label: 'Brain',
      });
      await runtime.send('ordinary turn');
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
      const ordinaryPayload = payloads[payloads.length - 1]!;
      const ordinarySessionSystemText = String(ordinaryPayload.sessionSystemText ?? '');
      expect(ordinarySessionSystemText).toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(ordinarySessionSystemText).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);

      await runtime.send('/compact');
      await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
      const compactPayload = payloads[payloads.length - 1]!;
      expect(compactPayload.userMessage).toBe('/compact');
      expect(compactPayload.assembledMessage).toBe('/compact');
      expect(String(compactPayload.assembledMessage ?? '')).not.toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(String(compactPayload.turnSystemText ?? '')).not.toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(compactPayload.sessionSystemText).toBe(ordinaryPayload.sessionSystemText);
      expect(String(compactPayload.sessionSystemText ?? '')).toContain(CRON_JOB_NAME_LANGUAGE_RULE);
      expect(String(compactPayload.sessionSystemText ?? '')).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    } finally {
      await runtime.kill();
    }
  });

  it('refreshes sessionSystemText and updates only the trailing auditMode contract on ON <-> OFF transitions', async () => {
    const { provider, payloads, refreshSessionSystemText } = makeProvider();
    let mode: 'supervised_audit' | 'off' | null = null;
    sessionRecords.set('deck_proj_brain', makeSessionRecord('deck_proj_brain'));
    const runtime = new TransportSessionRuntime(provider, 'deck_proj_brain');
    runtime.setSupervisionSnapshotResolver(() => (mode ? { mode } as never : null));
    try {
      await runtime.initialize({
        sessionKey: 'deck_proj_brain',
        sessionName: 'deck_proj_brain',
        label: 'Brain',
      });
      runtime.setSessionIdentity('deck_proj_brain', 'Brain', 'brain');
      refreshSessionSystemText.mockClear();

      const sendTurn = async (text: string) => {
        await runtime.send(text);
        await vi.waitFor(() => expect(runtime.getStatus()).toBe('idle'));
        return String(payloads[payloads.length - 1]?.sessionSystemText ?? '');
      };

      // Turn 1: unset snapshot defaults auditMode ON
      const t1 = await sendTurn('t1');
      expect(t1).toContain('"auditMode":"on"');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(0);

      // Turn 2: explicit supervised_audit is still ON -> no refresh
      mode = 'supervised_audit';
      const t2 = await sendTurn('t2');
      expect(t2).toContain('"auditMode":"on"');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(0);

      // Turn 3: toggle OFF -> triggers refresh and emits auditMode: "off" at the tail
      mode = 'off';
      const t3 = await sendTurn('t3');
      expect(t3).toContain('"auditMode":"off"');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(1);

      // Turn 4: toggle back ON -> triggers refresh and emits auditMode: "on" at the tail
      mode = 'supervised_audit';
      const t4 = await sendTurn('t4');
      expect(t4).toContain('"auditMode":"on"');
      expect(refreshSessionSystemText).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.kill();
    }
  });
});
