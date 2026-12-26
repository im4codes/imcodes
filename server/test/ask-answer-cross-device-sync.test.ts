import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_DELIVERY,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
  ASK_ANSWER_RESOLVED_MSG,
  ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
  ASK_ANSWER_RESOLVED_SYNC_MSG,
  ASK_CANCEL_COMMAND,
  ASK_CANCEL_OUTCOMES,
  ASK_CANCEL_OUTCOME_FIELD,
  type AskAnswerResolvedItem,
} from '../../shared/ask-answer.js';
import { CRON_CONTROL_PROTOCOL } from '../../shared/cron-types.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { sha256Hex } from '../src/security/crypto.js';
import {
  clearPendingLiveActivityWait,
  recordPendingLiveActivityWait,
  resetLiveActivityPushForTesting,
} from '../src/services/live-activity-push.js';
import { WsBridge } from '../src/ws/bridge.js';
import { globalTaskHub } from '../src/services/global-task-hub.js';

class MockWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, cb?: (err?: Error) => void) {
    if (!this.closed) this.sent.push(typeof data === 'string' ? data : data.toString());
    cb?.();
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  parsedMessages(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

function makeFakeDb(serverId: string, userId = 'user-1', tokenHash = 'hash') {
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async (sql: string) => {
      if (sql.includes('FROM servers')) {
        return {
          id: serverId,
          user_id: userId,
          name: 'dev-box',
          token_hash: tokenHash,
          owner_status: 'active',
          node_role: 'full',
          revoked_at: null,
        };
      }
      return null;
    }),
    execute: vi.fn(async () => ({ changes: 1 })),
    exec: vi.fn(async () => {}),
    transaction: vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) => fn({})),
  };
}

async function setupAuthenticatedBridge(serverId: string) {
  const token = 'secret-token';
  const db = makeFakeDb(serverId, 'user-1', sha256Hex(token));
  const bridge = WsBridge.get(serverId);
  const daemonWs = new MockWs();
  bridge.handleDaemonConnection(daemonWs as never, db as never, { JWT_SIGNING_KEY: 'test-key' } as never);
  daemonWs.emit('message', JSON.stringify({
    type: 'auth',
    token,
    serverId,
  }));
  await new Promise((resolve) => setTimeout(resolve, 25));
  daemonWs.emit('message', JSON.stringify({
    type: P2P_MSG.DAEMON_HELLO,
    daemonId: 'daemon-1',
    helloEpoch: 1,
    sentAt: Date.now(),
    capabilities: [ASK_ANSWER_ACK_CAPABILITY_V1, ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1],
  }));
  await new Promise((resolve) => setTimeout(resolve, 15));
  return { bridge, daemonWs, db };
}

describe('WsBridge cross-device ask.question resolution sync', () => {
  afterEach(() => {
    WsBridge.getAll().clear();
    resetLiveActivityPushForTesting();
    vi.restoreAllMocks();
  });

  it('broadcasts ASK_ANSWER_RESOLVED_MSG to unsubscribed owner sockets even on queued command.ack', async () => {
    const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-cross-q');
    const deviceA = new MockWs();
    const deviceB = new MockWs();
    bridge.handleBrowserConnection(deviceA as never, 'user-1', db as never, false);
    bridge.handleBrowserConnection(deviceB as never, 'user-1', db as never, true);

    // Device B subscribes only to an unrelated session (e.g. viewing another tab).
    deviceB.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_other_brain',
      mode: 'full',
    }));

    // Device A answers a question on deck_main_brain.
    deviceA.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_main_brain',
      toolUseId: 'toolu_queued_1',
      eventId: 'evt_queued_1',
      answer: 'Deploy Canary',
      commandId: 'cmd-q-1',
    }));
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Daemon returns accepted with delivery=queued (no user.message emitted yet!).
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-q-1',
      session: 'deck_main_brain',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.QUEUED,
      askToolUseId: 'toolu_queued_1',
      askQuestionEventId: 'evt_queued_1',
    }));

    const resolvedMsgs = deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG);
    expect(resolvedMsgs).toEqual([
      expect.objectContaining({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_main_brain',
        toolUseId: 'toolu_queued_1',
        eventId: 'evt_queued_1',
        answer: 'Deploy Canary',
        disposition: 'answered',
      }),
    ]);

    // A later reconnecting or foreground-resuming Device C receives the snapshot too.
    const deviceC = new MockWs();
    bridge.handleBrowserConnection(deviceC as never, 'user-1', db as never, true);
    const initialSnapshot = deviceC.parsedMessages().find((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
    expect(initialSnapshot).toEqual(
      expect.objectContaining({
        type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
        serverId: 'srv-cross-q',
        items: [
          expect.objectContaining({
            sessionName: 'deck_main_brain',
            toolUseId: 'toolu_queued_1',
            eventId: 'evt_queued_1',
            answer: 'Deploy Canary',
            disposition: 'answered',
          }),
        ],
      }),
    );

    deviceC.sent = [];
    deviceC.emit('message', JSON.stringify({ type: ASK_ANSWER_RESOLVED_SYNC_MSG }));
    expect(deviceC.parsedMessages()).toEqual([initialSnapshot]);
  });

  it('broadcasts ASK_ANSWER_RESOLVED_MSG for Lock-Screen REST dispatchAskAnswerAndAwaitAck and eventId-only answers', async () => {
    const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-cross-rest');
    const deviceB = new MockWs();
    bridge.handleBrowserConnection(deviceB as never, 'user-1', db as never, false);

    // 1. REST push answer (no originating WS socket subscribed on deviceB)
    const restPromise = bridge.dispatchAskAnswerAndAwaitAck({
      sessionName: 'deck_rest_brain',
      commandId: 'cmd-rest-1',
      toolUseId: 'toolu_rest_1',
      answer: 'Yes (Recommended)',
    }, { actorUserId: 'user-1', timeoutMs: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 10));

    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-rest-1',
      session: 'deck_rest_brain',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
      askToolUseId: 'toolu_rest_1',
    }));

    await expect(restPromise).resolves.toEqual({
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.IN_PLACE,
    });

    // 2. Empty toolUseId (eventId-only) answer via WS
    const deviceA = new MockWs();
    bridge.handleBrowserConnection(deviceA as never, 'user-1', db as never, false);
    deviceA.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_rest_brain',
      toolUseId: '',
      eventId: 'evt_only_42',
      answer: 'Proceed',
      commandId: 'cmd-evt-only-1',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-evt-only-1',
      session: 'deck_rest_brain',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.SENT,
      askQuestionEventId: 'evt_only_42',
    }));

    const resolvedMsgs = deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG);
    expect(resolvedMsgs).toEqual([
      expect.objectContaining({
        sessionName: 'deck_rest_brain',
        toolUseId: 'toolu_rest_1',
        answer: 'Yes (Recommended)',
        disposition: 'answered',
      }),
      expect.objectContaining({
        sessionName: 'deck_rest_brain',
        eventId: 'evt_only_42',
        answer: 'Proceed',
        disposition: 'answered',
      }),
    ]);
  });

  it('syncs non-standard completed native tool.result across devices while never auto-closing surfaced MCP or mcp_fallback ok results', async () => {
    const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-cross-tool-res');
    const deviceB = new MockWs();
    bridge.handleBrowserConnection(deviceB as never, 'user-1', db as never, true);

    // Register 1 native ask, 1 MCP surfaced ask, and 1 mcp_fallback tool.call
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'ask.question',
        eventId: 'evt-nat',
        sessionId: 'deck_s1',
        ts: 1000,
        payload: {
          toolUseId: 'toolu_nat_nonstd',
          questions: [{ question: 'Native?', options: [{ label: 'Yes' }] }],
        },
      },
    }));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'ask.question',
        eventId: 'evt-mcp',
        sessionId: 'deck_s1',
        ts: 1001,
        payload: {
          toolUseId: 'toolu_mcp_surf',
          mcpAskUser: true,
          questions: [{ question: 'MCP?', options: [{ label: 'Yes' }] }],
        },
      },
    }));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'tool.call',
        eventId: 'evt-fb',
        sessionId: 'deck_s1',
        ts: 1002,
        payload: {
          tool: 'mcp_imcodes-memory_ask_user',
          toolCallId: 'toolu_fb_ok',
          input: { questions: [{ question: 'Fallback?', options: [{ label: 'Yes' }] }] },
        },
      },
    }));

    // MCP surfaced + mcp_fallback {status:'ok'} must NOT broadcast resolution
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'tool.result',
        eventId: 'res-mcp',
        sessionId: 'deck_s1',
        ts: 1003,
        payload: { toolCallId: 'toolu_mcp_surf', output: JSON.stringify({ status: 'ok', surfaced: true }) },
      },
    }));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'tool.result',
        eventId: 'res-fb',
        sessionId: 'deck_s1',
        ts: 1004,
        payload: { toolCallId: 'toolu_fb_ok', output: JSON.stringify({ status: 'ok' }) },
      },
    }));
    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(0);

    // Non-standard native tool.result (no output/result/text string, just completed:true) MUST broadcast answered!
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'tool.result',
        eventId: 'res-nat',
        sessionId: 'deck_s1',
        ts: 1005,
        payload: { toolCallId: 'toolu_nat_nonstd', completed: true },
      },
    }));

    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([
      expect.objectContaining({
        type: ASK_ANSWER_RESOLVED_MSG,
        sessionName: 'deck_s1',
        toolUseId: 'toolu_nat_nonstd',
        eventId: 'evt-nat',
        disposition: 'answered',
      }),
    ]);
  });

  it('never leaks ask resolution for uncovered sessions or incognito sessions to share sockets and skips broadcast on error ack', async () => {
    const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-cross-scope');
    const ownerWs = new MockWs();
    const shareTabWs = new MockWs();

    bridge.handleBrowserConnection(ownerWs as never, 'user-1', db as never, false);

    // Register a tab-scoped share socket covering ONLY deck_allowed_main
    const bridgeAny = bridge as unknown as {
      browserShareStates: Map<unknown, unknown>;
    };
    bridgeAny.browserShareStates.set(shareTabWs, {
      userId: 'share-guest',
      target: { kind: 'main', serverId: 'srv-cross-scope', project: 'allowed' },
      coveredSessionNames: ['deck_allowed_main', 'deck_incog_main'],
      snapshot: {
        target: { kind: 'main', serverId: 'srv-cross-scope', project: 'allowed' },
        effectiveRole: 'viewer',
        coveredSessionNames: ['deck_allowed_main', 'deck_incog_main'],
        serverId: 'srv-cross-scope',
      },
      expiresAt: Date.now() + 60_000,
      lastCheckedAt: Date.now(),
      shareId: 'sh-1',
    });
    bridge.handleBrowserConnection(shareTabWs as never, 'share-guest', db as never, false);

    // 1. Failed command.ack must NOT broadcast resolution
    ownerWs.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_allowed_main',
      toolUseId: 'toolu_err_1',
      answer: 'Oops',
      commandId: 'cmd-err-1',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-err-1',
      session: 'deck_allowed_main',
      status: 'error',
      error: 'question_mismatch',
    }));
    expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(0);

    // 2. Incognito resolution visible ONLY to owner, never share socket (even if covered)
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'user.message',
        eventId: 'u-priv',
        sessionId: 'deck_incog_main',
        ts: 2000,
        payload: { text: 'Secret', incognito: true, askToolUseId: 'toolu_incog' },
      },
    }));

    // 3. Uncovered session resolution never leaks to shareTabWs, while covered session does
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'user.message',
        eventId: 'u-other',
        sessionId: 'deck_secret_main',
        ts: 2001,
        payload: { text: 'Hidden', askToolUseId: 'toolu_other' },
      },
    }));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'user.message',
        eventId: 'u-allowed',
        sessionId: 'deck_allowed_main',
        ts: 2002,
        payload: { text: 'Allowed Pick', askToolUseId: 'toolu_allowed' },
      },
    }));

    const shareResolved = shareTabWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG) as unknown as AskAnswerResolvedItem[];
    expect(shareResolved).toHaveLength(1);
    expect(shareResolved[0]).toMatchObject({
      sessionName: 'deck_allowed_main',
      toolUseId: 'toolu_allowed',
      disposition: 'answered',
    });

    // Reconnecting share socket gets filtered snapshot (only deck_allowed_main, non-incognito)
    const shareReconnectWs = new MockWs();
    bridgeAny.browserShareStates.set(shareReconnectWs, bridgeAny.browserShareStates.get(shareTabWs));
    bridge.handleBrowserConnection(shareReconnectWs as never, 'share-guest', db as never, false);
    const shareSnap = shareReconnectWs.parsedMessages().find((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG) as { items: AskAnswerResolvedItem[] } | undefined;
    expect(shareSnap?.items).toHaveLength(1);
    expect(shareSnap?.items[0]?.sessionName).toBe('deck_allowed_main');
    expect(shareSnap?.items[0]?.toolUseId).toBe('toolu_allowed');
  });

  it('preserves surfaced/isError in summary tool.result, ignores blank user.message, prevents stale question A from wiping question B LiveActivity wait, and blocks legacy snapshot pollution', async () => {
    const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-p0-counterexamples');
    const summarySubWs = new MockWs();
    const deviceB = new MockWs();
    bridge.handleBrowserConnection(summarySubWs as never, 'user-1', db as never, false);
    bridge.handleBrowserConnection(deviceB as never, 'user-1', db as never, true);

    daemonWs.emit('message', JSON.stringify({
      type: 'session_list',
      sessions: [
        { name: 'deck_s1', project: 'S1', state: 'idle' },
        { name: 'deck_s2_single', project: 'S2', state: 'idle' },
      ],
    }));
    await new Promise((resolve) => setTimeout(resolve, 15));
    summarySubWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.SUBSCRIBE,
      sessionName: 'deck_s1',
      mode: 'summary',
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 1. Summary mode preserves surfaced & isError flags on tool.result
    const baseTs = Date.now();
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'tool.result',
        eventId: 'tr-sum-surf',
        sessionId: 'deck_s1',
        ts: baseTs,
        payload: { toolCallId: 'toolu_sum_1', output: JSON.stringify({ status: 'ok', surfaced: true }) },
      },
    }));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'tool.result',
        eventId: 'tr-sum-err',
        sessionId: 'deck_s1',
        ts: baseTs + 1,
        payload: { toolCallId: 'toolu_sum_2', is_error: true, output: 'aborted' },
      },
    }));
    const sumEvents = summarySubWs.parsedMessages()
      .filter((m) => m.type === TIMELINE_MESSAGES.EVENT)
      .map((m) => m.event as Record<string, unknown>);
    expect(sumEvents[0]).toMatchObject({ summary: true, payload: expect.objectContaining({ surfaced: true }) });
    expect(sumEvents[1]).toMatchObject({ summary: true, payload: expect.objectContaining({ isError: true }) });

    // 2. Question A then Question B LiveActivity wait: delayed Question A resolution (ACK / user.message / tool.result) MUST NOT clear Question B!
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'ask.question',
        eventId: 'evt-qA',
        sessionId: 'deck_s1',
        ts: baseTs + 100,
        payload: { toolUseId: 'toolu_qA', questions: [{ question: 'Question A?', options: [{ label: 'Yes' }] }] },
      },
    }));
    recordPendingLiveActivityWait('srv-p0-counterexamples', 'deck_s1', {
      question: 'Question A?',
      waitToken: 'evt:evt-qA',
      toolUseId: 'toolu_qA',
      eventId: 'evt-qA',
    });

    // Browser starts answering A, then before ACK arrives, session asks Q-B
    deviceB.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_s1',
      toolUseId: 'toolu_qA',
      eventId: 'evt-qA',
      answer: 'Yes',
      commandId: 'cmd-qA-delayed',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));

    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'ask.question',
        eventId: 'evt-qB',
        sessionId: 'deck_s1',
        ts: baseTs + 110,
        payload: { toolUseId: 'toolu_qB', questions: [{ question: 'Question B?', options: [{ label: 'Go' }] }] },
      },
    }));
    recordPendingLiveActivityWait('srv-p0-counterexamples', 'deck_s1', {
      question: 'Question B?',
      waitToken: 'evt:evt-qB',
      toolUseId: 'toolu_qB',
      eventId: 'evt-qB',
    });

    // Delayed ACK & echo for Q-A must leave Q-B active!
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-qA-delayed',
      session: 'deck_s1',
      status: 'accepted',
    }));
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'user.message',
        eventId: 'u-qA-echo',
        sessionId: 'deck_s1',
        ts: baseTs + 120,
        payload: { text: 'Yes', askToolUseId: 'toolu_qA', askQuestionEventId: 'evt-qA' },
      },
    }));
    expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([
      expect.objectContaining({
        sessionName: 'deck_s1',
        waitToken: 'evt:evt-qB',
        questions: [expect.objectContaining({ question: 'Question B?' })],
      }),
    ]);
    // Matching Q-B clears wait cleanly
    expect(clearPendingLiveActivityWait('srv-p0-counterexamples', 'deck_s1', { waitToken: 'evt:evt-qA', toolUseId: 'toolu_qA', eventId: 'evt-qA' })).toBe(false);
    expect(clearPendingLiveActivityWait('srv-p0-counterexamples', 'deck_s1', { waitToken: 'evt:evt-qB', toolUseId: 'toolu_qB', eventId: 'evt-qB' })).toBe(true);

    // 3. Blank explicit user.message never broadcasts resolved
    const resolvedBeforeBlank = deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG).length;
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'user.message',
        eventId: 'u-blank-1',
        sessionId: 'deck_s1',
        ts: baseTs + 130,
        payload: { text: '   ', askToolUseId: 'toolu_qB', askQuestionEventId: 'evt-qB' },
      },
    }));
    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(resolvedBeforeBlank);

    // 4. Legacy ASK_ANSWER_COMMAND without IDs on ambiguous (2 open: qB + qC) or 0-question session must NOT pollute snapshot or broadcast 'legacy'
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'ask.question',
        eventId: 'evt-qC',
        sessionId: 'deck_s1',
        ts: baseTs + 140,
        payload: { toolUseId: 'toolu_qC', questions: [{ question: 'Question C?', options: [{ label: 'Later' }] }] },
      },
    }));
    const resolvedBeforeLegacy = deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG).length;
    deviceB.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_s1',
      answer: 'Ambiguous legacy',
      commandId: 'cmd-legacy-ambig',
    }));
    deviceB.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_s0_none',
      answer: 'Zero-open legacy',
      commandId: 'cmd-legacy-zero',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-legacy-ambig',
      session: 'deck_s1',
      status: 'accepted_legacy',
    }));
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-legacy-zero',
      session: 'deck_s0_none',
      status: 'accepted_legacy',
    }));
    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(resolvedBeforeLegacy);

    const lateReconnect = new MockWs();
    bridge.handleBrowserConnection(lateReconnect as never, 'user-1', db as never, false);
    const snap = lateReconnect.parsedMessages().find((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG) as { items: AskAnswerResolvedItem[] } | undefined;
    expect(snap?.items.some((item) => !item.toolUseId && !item.eventId)).toBe(false);

    // Strictly 1 open empty-toolUseId question on another session binds legacy ACK to its eventId
    daemonWs.emit('message', JSON.stringify({
      type: TIMELINE_MESSAGES.EVENT,
      event: {
        type: 'ask.question',
        eventId: 'evt-single-open',
        sessionId: 'deck_s2_single',
        ts: baseTs + 200,
        payload: { toolUseId: '', questions: [{ question: 'Single open?', options: [{ label: 'OK' }] }] },
      },
    }));
    deviceB.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_s2_single',
      answer: 'OK',
      commandId: 'cmd-legacy-single',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-legacy-single',
      session: 'deck_s2_single',
      status: 'accepted_legacy',
    }));
    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG && m.sessionName === 'deck_s2_single')).toEqual([
      expect.objectContaining({ sessionName: 'deck_s2_single', eventId: 'evt-single-open', answer: 'OK' }),
    ]);
  });

  it('forwards owner ASK_CANCEL_COMMAND on the priority path and broadcasts dismissed ONLY when askCancelOutcome is cancelled', async () => {
    const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-ask-cancel');
    const deviceA = new MockWs();
    const deviceB = new MockWs();
    bridge.handleBrowserConnection(deviceA as never, 'user-1', db as never, false);
    bridge.handleBrowserConnection(deviceB as never, 'user-1', db as never, true);

    // 1. Cancelled outcome broadcasts disposition: 'dismissed' (never 'answered').
    deviceA.emit('message', JSON.stringify({
      type: ASK_CANCEL_COMMAND,
      sessionName: 'deck_main_brain',
      toolUseId: 'toolu_cancel_ok',
      eventId: 'evt_cancel_ok',
      commandId: 'cmd-cancel-ok',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(daemonWs.parsedMessages()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_main_brain',
        toolUseId: 'toolu_cancel_ok',
        eventId: 'evt_cancel_ok',
        commandId: 'cmd-cancel-ok',
      }),
    ]));

    daemonWs.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-cancel-ok',
      session: 'deck_main_brain',
      status: 'accepted',
      [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      askToolUseId: 'toolu_cancel_ok',
      askQuestionEventId: 'evt_cancel_ok',
    }));

    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([
      expect.objectContaining({
        sessionName: 'deck_main_brain',
        toolUseId: 'toolu_cancel_ok',
        eventId: 'evt_cancel_ok',
        disposition: 'dismissed',
      }),
    ]);

    // 2. mismatch, no_pending, and failed/unconfirmed outcomes MUST NOT broadcast ASK_ANSWER_RESOLVED_MSG.
    for (const [cid, tid, status, outcome] of [
      ['cmd-cancel-mismatch', 'toolu_stale', 'accepted', ASK_CANCEL_OUTCOMES.MISMATCH],
      ['cmd-cancel-none', 'toolu_gone', 'accepted', ASK_CANCEL_OUTCOMES.NO_PENDING],
      ['cmd-cancel-timeout', 'toolu_unconfirmed', 'error', ASK_CANCEL_OUTCOMES.FAILED],
    ] as const) {
      deviceA.emit('message', JSON.stringify({
        type: ASK_CANCEL_COMMAND,
        sessionName: 'deck_main_brain',
        toolUseId: tid,
        commandId: cid,
      }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      daemonWs.emit('message', JSON.stringify({
        type: 'command.ack',
        commandId: cid,
        session: 'deck_main_brain',
        status,
        [ASK_CANCEL_OUTCOME_FIELD]: outcome,
        askToolUseId: tid,
      }));
    }
    expect(deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(1);
  });

  it('broadcasts MCP ask_user tool.result (completed & failed) via globalTaskHub and triggers silent push only for non-private sessions', async () => {
    const notifySpy = vi.spyOn(globalTaskHub, 'notifyAskAnswerResolved').mockResolvedValue(undefined);
    const pushMod = await import('../src/routes/push.js');
    const silentPushSpy = vi.spyOn(pushMod, 'dispatchAskResolvedSilentPush').mockResolvedValue(undefined);
    try {
      const { bridge, daemonWs } = await setupAuthenticatedBridge('srv-mcp-sync');

      // 1. Non-private MCP ask_user completes -> globalTaskHub + silent push both triggered.
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          type: 'ask.question',
          eventId: 'evt-mcp-pub-1',
          sessionId: 'deck_pub_brain',
          ts: 2000,
          payload: {
            toolUseId: 'toolu_mcp_pub_1',
            mcpAskUser: true,
            questions: [{ question: 'Deploy?', options: [{ label: 'Yes' }] }],
          },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          type: 'tool.result',
          eventId: 'res-mcp-pub-1',
          sessionId: 'deck_pub_brain',
          ts: 2001,
          payload: { toolCallId: 'toolu_mcp_pub_1', output: 'Yes' },
        },
      }));
      await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
      expect(notifySpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          serverId: 'srv-mcp-sync',
          ownerUserId: 'user-1',
          isPrivate: false,
          item: expect.objectContaining({
            sessionName: 'deck_pub_brain',
            toolUseId: 'toolu_mcp_pub_1',
            eventId: 'evt-mcp-pub-1',
            answer: 'Yes',
            disposition: 'answered',
          }),
        }),
      );
      expect(silentPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          serverId: 'srv-mcp-sync',
          sessionName: 'deck_pub_brain',
          toolUseId: 'toolu_mcp_pub_1',
          eventId: 'evt-mcp-pub-1',
        }),
        expect.anything(),
      );

      // 2. Failed MCP ask_user -> disposition: 'dismissed'.
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          type: 'ask.question',
          eventId: 'evt-mcp-fail-1',
          sessionId: 'deck_pub_brain',
          ts: 2002,
          payload: {
            toolUseId: 'toolu_mcp_fail_1',
            mcpAskUser: true,
            questions: [{ question: 'Cancel?', options: [{ label: 'No' }] }],
          },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          type: 'tool.result',
          eventId: 'res-mcp-fail-1',
          sessionId: 'deck_pub_brain',
          ts: 2003,
          payload: { toolCallId: 'toolu_mcp_fail_1', isError: true, output: 'cancelled' },
        },
      }));
      await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
      expect(notifySpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          isPrivate: false,
          item: expect.objectContaining({
            toolUseId: 'toolu_mcp_fail_1',
            disposition: 'dismissed',
          }),
        }),
      );

      // 3. Incognito/private session -> globalTaskHub notified with isPrivate: true, NO silent APNs push.
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          type: 'ask.question',
          eventId: 'evt-mcp-priv-1',
          sessionId: 'deck_priv_brain',
          ts: 2004,
          payload: {
            toolUseId: 'toolu_mcp_priv_1',
            mcpAskUser: true,
            incognito: true,
            questions: [{ question: 'Secret?', options: [{ label: 'OK' }] }],
          },
        },
      }));
      daemonWs.emit('message', JSON.stringify({
        type: TIMELINE_MESSAGES.EVENT,
        event: {
          type: 'tool.result',
          eventId: 'res-mcp-priv-1',
          sessionId: 'deck_priv_brain',
          ts: 2005,
          payload: { toolCallId: 'toolu_mcp_priv_1', incognito: true, output: 'OK' },
        },
      }));
      await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1));
      expect(notifySpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          isPrivate: true,
          item: expect.objectContaining({
            sessionName: 'deck_priv_brain',
            toolUseId: 'toolu_mcp_priv_1',
            disposition: 'answered',
          }),
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(silentPushSpy).not.toHaveBeenCalled();
    } finally {
      notifySpy.mockRestore();
      silentPushSpy.mockRestore();
    }
  });

  it('resolves blocking ask.question on ordinary human user.message with ts > askEventTs, ignores stale/non-human/async/idle/private-push cases, and isolates newer asks', async () => {
    const notifySpy = vi.spyOn(globalTaskHub, 'notifyAskAnswerResolved').mockResolvedValue(undefined);
    const pushMod = await import('../src/routes/push.js');
    const silentPushSpy = vi.spyOn(pushMod, 'dispatchAskResolvedSilentPush').mockResolvedValue(undefined);
    try {
      const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-ordinary-reply');
      const ownerWs = new MockWs();
      const shareWs = new MockWs();
      bridge.handleBrowserConnection(ownerWs as never, 'user-1', db as never, false);
      const bridgeAny = bridge as unknown as {
        browserShareStates: Map<unknown, unknown>;
        pendingLiveActivityQuestions: Map<string, Record<string, unknown>>;
      };
      bridgeAny.browserShareStates.set(shareWs, {
        userId: 'share-guest',
        target: { kind: 'main', serverId: 'srv-ordinary-reply', project: 'pub' },
        coveredSessionNames: ['deck_pub_brain', 'deck_priv_brain'],
        snapshot: {
          target: { kind: 'main', serverId: 'srv-ordinary-reply', project: 'pub' },
          effectiveRole: 'viewer',
          coveredSessionNames: ['deck_pub_brain', 'deck_priv_brain'],
          serverId: 'srv-ordinary-reply',
        },
        expiresAt: Date.now() + 60_000,
        lastCheckedAt: Date.now(),
        shareId: 'sh-ord-1',
      });
      bridge.handleBrowserConnection(shareWs as never, 'share-guest', db as never, false);

      const emitEvent = (event: Record<string, unknown>) => {
        daemonWs.emit('message', JSON.stringify({
          type: TIMELINE_MESSAGES.EVENT,
          event,
        }));
      };

      const baseTs = Date.now();
      // Seed: 1 blocking ask (Q1 at baseTs+100), 1 nonBlocking ask, 1 codex-async ask, 1 mcp_fallback ask, 1 missing-ts blocking ask, 1 newer blocking ask (Q2 at baseTs+300).
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-q1',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 100,
        payload: { toolUseId: 'toolu_q1', questions: [{ question: 'Deploy Q1?', options: [{ label: 'Yes' }] }] },
      });
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-async-flag',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 101,
        payload: { toolUseId: 'toolu_async_flag', nonBlocking: true, questions: [{ question: 'Async flag?' }] },
      });
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-codex-async',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 102,
        payload: { toolUseId: 'codex-async-question:abc', questions: [{ question: 'Codex async?' }] },
      });
      emitEvent({
        type: 'tool.call',
        eventId: 'evt-mcp-fb',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 103,
        payload: {
          tool: 'mcp_imcodes-memory_ask_user',
          toolCallId: 'toolu_mcp_fb',
          input: { questions: [{ question: 'Fallback async?' }] },
        },
      });
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-no-ts',
        sessionId: 'deck_pub_brain',
        payload: { toolUseId: 'toolu_no_ts', questions: [{ question: 'No ts?' }] },
      });
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-q2-newer',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 300,
        payload: { toolUseId: 'toolu_q2_newer', questions: [{ question: 'Newer Q2?' }] },
      });
      recordPendingLiveActivityWait('srv-ordinary-reply', 'deck_pub_brain', {
        question: 'Newer Q2?',
        waitToken: 'evt:evt-q2-newer',
        toolUseId: 'toolu_q2_newer',
        eventId: 'evt-q2-newer',
      });

      // Negative cases that MUST NOT emit ask.answer.resolved:
      // 1. Out-of-order user.message (ts < askEventTs and ts === askEventTs)
      emitEvent({ type: 'user.message', eventId: 'u-old', sessionId: 'deck_pub_brain', ts: baseTs + 99, payload: { text: 'old' } });
      emitEvent({ type: 'user.message', eventId: 'u-eq', sessionId: 'deck_pub_brain', ts: baseTs + 100, payload: { text: 'equal' } });
      // 2. Missing ts on user.message
      emitEvent({ type: 'user.message', eventId: 'u-nots', sessionId: 'deck_pub_brain', payload: { text: 'no ts' } });
      // 3. Blank text
      emitEvent({ type: 'user.message', eventId: 'u-blank', sessionId: 'deck_pub_brain', ts: baseTs + 200, payload: { text: '   ' } });
      // 4. Non-human origins (system, agent, automation, cron wrapper)
      emitEvent({ type: 'user.message', eventId: 'u-sys', sessionId: 'deck_pub_brain', ts: baseTs + 201, payload: { text: 'sys', messageOrigin: 'system' } });
      emitEvent({ type: 'user.message', eventId: 'u-agt', sessionId: 'deck_pub_brain', ts: baseTs + 202, payload: { text: 'agent', messageOrigin: 'agent' } });
      emitEvent({ type: 'user.message', eventId: 'u-auto', sessionId: 'deck_pub_brain', ts: baseTs + 203, payload: { text: 'auto', automation: true } });
      emitEvent({ type: 'user.message', eventId: 'u-cron', sessionId: 'deck_pub_brain', ts: baseTs + 204, payload: { text: `${CRON_CONTROL_PROTOCOL.OPEN_TAG}id="cron-1">tick${CRON_CONTROL_PROTOCOL.CLOSE_TAG}` } });

      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(0);
      expect(notifySpy).not.toHaveBeenCalled();
      expect(silentPushSpy).not.toHaveBeenCalled();
      // Invalid ordinary messages MUST NOT wipe Q2's pending Live Activity wait (neither memory nor wait store).
      expect(bridgeAny.pendingLiveActivityQuestions.get('deck_pub_brain')).toMatchObject({
        toolUseId: 'toolu_q2_newer',
        eventId: 'evt-q2-newer',
      });
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([
        expect.objectContaining({
          sessionName: 'deck_pub_brain',
          waitToken: 'evt:evt-q2-newer',
        }),
      ]);

      // Positive case: ordinary human reply at baseTs + 250 resolves ONLY Q1 (not async asks, not missing-ts ask, not newer Q2).
      emitEvent({
        type: 'user.message',
        eventId: 'u-human-q1',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 250,
        payload: { text: 'go ahead with option A' },
      });

      const resolvedAfterQ1 = ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG);
      expect(resolvedAfterQ1).toEqual([
        expect.objectContaining({
          sessionName: 'deck_pub_brain',
          toolUseId: 'toolu_q1',
          eventId: 'evt-q1',
          answer: 'go ahead with option A',
          disposition: 'answered',
        }),
      ]);
      await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
      expect(silentPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          serverId: 'srv-ordinary-reply',
          sessionName: 'deck_pub_brain',
          toolUseId: 'toolu_q1',
          eventId: 'evt-q1',
        }),
        expect.anything(),
      );
      // Newer Q2 Live Activity wait stays intact!
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([
        expect.objectContaining({
          sessionName: 'deck_pub_brain',
          waitToken: 'evt:evt-q2-newer',
        }),
      ]);

      // Subsequent human reply at baseTs + 260 does NOT re-broadcast already-resolved Q1 or touch Q2.
      emitEvent({
        type: 'user.message',
        eventId: 'u-human-repeat',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 260,
        payload: { text: 'one more note' },
      });
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(1);

      // Human reply at baseTs + 350 resolves Q2 AND clears Q2's pending Live Activity wait.
      emitEvent({
        type: 'user.message',
        eventId: 'u-human-q2',
        sessionId: 'deck_pub_brain',
        ts: baseTs + 350,
        payload: { text: 'yes for Q2' },
      });
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(2);
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)[1]).toMatchObject({
        toolUseId: 'toolu_q2_newer',
        eventId: 'evt-q2-newer',
        answer: 'yes for Q2',
        disposition: 'answered',
      });
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([]);

      // Fallback path: entry exists only in pendingLiveActivityQuestions (not knownAskQuestionsBySession).
      bridgeAny.pendingLiveActivityQuestions.set('deck_la_only', {
        sessionName: 'deck_la_only',
        toolUseId: 'toolu_la_only',
        eventId: 'evt-la-only',
        eventTs: baseTs + 400,
        waitToken: 'evt:evt-la-only',
        updatedAt: Date.now(),
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-la-only',
        sessionId: 'deck_la_only',
        ts: baseTs + 450,
        payload: { text: 'answered via normal chat' },
      });
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG && m.sessionName === 'deck_la_only')).toEqual([
        expect.objectContaining({
          sessionName: 'deck_la_only',
          toolUseId: 'toolu_la_only',
          eventId: 'evt-la-only',
          answer: 'answered via normal chat',
          disposition: 'answered',
        }),
      ]);
      expect(bridgeAny.pendingLiveActivityQuestions.has('deck_la_only')).toBe(false);
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(3));

      // Private/incognito session: owner gets resolved event, share socket does NOT, globalTaskHub gets isPrivate=true, silent push NEVER called.
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      shareWs.sent = [];
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-priv-ord',
        sessionId: 'deck_priv_brain',
        ts: baseTs + 500,
        payload: { toolUseId: 'toolu_priv_ord', incognito: true, questions: [{ question: 'Private?' }] },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-priv-ord',
        sessionId: 'deck_priv_brain',
        ts: baseTs + 550,
        payload: { text: 'private reply', incognito: true },
      });
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG && m.sessionName === 'deck_priv_brain')).toEqual([
        expect.objectContaining({
          sessionName: 'deck_priv_brain',
          toolUseId: 'toolu_priv_ord',
          eventId: 'evt-priv-ord',
          answer: 'private reply',
          disposition: 'answered',
        }),
      ]);
      expect(shareWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(0);
      await vi.waitFor(() => expect(notifySpy).toHaveBeenCalledTimes(1));
      expect(notifySpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ isPrivate: true }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(silentPushSpy).not.toHaveBeenCalled();
    } finally {
      notifySpy.mockRestore();
      silentPushSpy.mockRestore();
    }
  });

  it('excludes post-ask idle questions from ordinary replies, keeps equal-ts newer Q2 wait intact, and deduplicates eventId-only explicit answers against dual-ID asks', async () => {
    const notifySpy = vi.spyOn(globalTaskHub, 'notifyAskAnswerResolved').mockResolvedValue(undefined);
    const pushMod = await import('../src/routes/push.js');
    const silentPushSpy = vi.spyOn(pushMod, 'dispatchAskResolvedSilentPush').mockResolvedValue(undefined);
    try {
      const { bridge, daemonWs, db } = await setupAuthenticatedBridge('srv-r2-p0');
      const ownerWs = new MockWs();
      bridge.handleBrowserConnection(ownerWs as never, 'user-1', db as never, false);
      const bridgeAny = bridge as unknown as {
        pendingLiveActivityQuestions: Map<string, Record<string, unknown>>;
      };

      const emitEvent = (event: Record<string, unknown>) => {
        daemonWs.emit('message', JSON.stringify({
          type: TIMELINE_MESSAGES.EVENT,
          event,
        }));
      };
      const baseTs = Date.now();

      // P0 #1a: ask(qa, t) -> session.state(idle, t+1) -> user.message('next turn', t+2) => 0 resolved on WS, Hub, silent push.
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-qa-idle',
        sessionId: 'deck_idle_state',
        ts: baseTs,
        payload: { toolUseId: 'toolu_qa_idle', questions: [{ question: 'Pause QA?' }] },
      });
      emitEvent({
        type: 'session.state',
        eventId: 'st-qa-idle',
        sessionId: 'deck_idle_state',
        ts: baseTs + 1,
        payload: { state: 'idle' },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-qa-next',
        sessionId: 'deck_idle_state',
        ts: baseTs + 2,
        payload: { text: 'next turn' },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(0);
      expect(notifySpy).not.toHaveBeenCalled();
      expect(silentPushSpy).not.toHaveBeenCalled();

      // P0 #1b: ask(qb, t) -> control-plane session.idle (no ts) -> user.message('next turn', t+2) => 0 resolved.
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-qb-idle',
        sessionId: 'deck_idle_msg',
        ts: baseTs,
        payload: { toolUseId: 'toolu_qb_idle', questions: [{ question: 'Pause QB?' }] },
      });
      daemonWs.emit('message', JSON.stringify({
        type: 'session.idle',
        session: 'deck_idle_msg',
      }));
      emitEvent({
        type: 'user.message',
        eventId: 'u-qb-next',
        sessionId: 'deck_idle_msg',
        ts: baseTs + 2,
        payload: { text: 'next turn' },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toHaveLength(0);
      expect(notifySpy).not.toHaveBeenCalled();
      expect(silentPushSpy).not.toHaveBeenCalled();

      // P0 #1c: delayed old idle (t+2) must NOT mark newer ask (t+5) as sawPostAskIdle.
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-qc-after-idle',
        sessionId: 'deck_idle_order',
        ts: baseTs + 5,
        payload: { toolUseId: 'toolu_qc_after_idle', questions: [{ question: 'Newer than idle?' }] },
      });
      emitEvent({
        type: 'session.state',
        eventId: 'st-old-idle',
        sessionId: 'deck_idle_order',
        ts: baseTs + 2,
        payload: { state: 'idle' },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-qc-reply',
        sessionId: 'deck_idle_order',
        ts: baseTs + 6,
        payload: { text: 'answer newer ask' },
      });
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG && m.sessionName === 'deck_idle_order')).toEqual([
        expect.objectContaining({
          toolUseId: 'toolu_qc_after_idle',
          eventId: 'evt-qc-after-idle',
          answer: 'answer newer ask',
          disposition: 'answered',
        }),
      ]);
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));

      // P0 #1d: explicit answer after idle still resolves cleanly.
      ownerWs.sent = [];
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-qd-explicit',
        sessionId: 'deck_idle_explicit',
        ts: baseTs,
        payload: { toolUseId: 'toolu_qd_explicit', questions: [{ question: 'Explicit after idle?' }] },
      });
      emitEvent({
        type: 'session.state',
        eventId: 'st-qd-idle',
        sessionId: 'deck_idle_explicit',
        ts: baseTs + 1,
        payload: { state: 'idle' },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-qd-explicit',
        sessionId: 'deck_idle_explicit',
        ts: baseTs + 2,
        payload: { text: 'explicit yes', askQuestionEventId: 'evt-qd-explicit' },
      });
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([
        expect.objectContaining({
          toolUseId: 'toolu_qd_explicit',
          eventId: 'evt-qd-explicit',
          answer: 'explicit yes',
          disposition: 'answered',
        }),
      ]);
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));

      // P0 #2: Q1(t) -> Q2(t+5) -> ordinary human reply(t+5): resolves Q1 ONLY, keeps Q2 in memory + wait store with zero Q2 push.
      ownerWs.sent = [];
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-eq-q1',
        sessionId: 'deck_eq_ts',
        ts: baseTs,
        payload: { toolUseId: 'toolu_eq_q1', questions: [{ question: 'Q1?' }] },
      });
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-eq-q2',
        sessionId: 'deck_eq_ts',
        ts: baseTs + 5,
        payload: { toolUseId: 'toolu_eq_q2', questions: [{ question: 'Q2 equal ts?' }] },
      });
      recordPendingLiveActivityWait('srv-r2-p0', 'deck_eq_ts', {
        question: 'Q2 equal ts?',
        waitToken: 'evt:evt-eq-q2',
        toolUseId: 'toolu_eq_q2',
        eventId: 'evt-eq-q2',
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-eq-reply',
        sessionId: 'deck_eq_ts',
        ts: baseTs + 5,
        payload: { text: 'reply for Q1 only' },
      });
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([
        expect.objectContaining({
          sessionName: 'deck_eq_ts',
          toolUseId: 'toolu_eq_q1',
          eventId: 'evt-eq-q1',
          answer: 'reply for Q1 only',
          disposition: 'answered',
        }),
      ]);
      expect(silentPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({ toolUseId: 'toolu_eq_q1', eventId: 'evt-eq-q1' }),
        expect.anything(),
      );
      expect(bridgeAny.pendingLiveActivityQuestions.get('deck_eq_ts')).toMatchObject({
        toolUseId: 'toolu_eq_q2',
        eventId: 'evt-eq-q2',
      });
      expect(bridge.getLiveActivitySessionsSnapshot().pendingQuestions).toEqual([
        expect.objectContaining({
          sessionName: 'deck_eq_ts',
          waitToken: 'evt:evt-eq-q2',
        }),
      ]);

      // P0 #3a: dual-ID ask(qc, evt-qc) -> explicit eventId-only answer('original') -> ordinary 'unrelated' => EXACTLY 1 resolved.
      ownerWs.sent = [];
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-qc-dup',
        sessionId: 'deck_dual_id',
        ts: baseTs,
        payload: { toolUseId: 'toolu_qc_dup', questions: [{ question: 'Dual ID?' }] },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-qc-orig',
        sessionId: 'deck_dual_id',
        ts: baseTs + 1,
        payload: { text: 'original', askQuestionEventId: 'evt-qc-dup' },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-qc-unrelated',
        sessionId: 'deck_dual_id',
        ts: baseTs + 2,
        payload: { text: 'unrelated' },
      });
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([
        expect.objectContaining({
          sessionName: 'deck_dual_id',
          toolUseId: 'toolu_qc_dup',
          eventId: 'evt-qc-dup',
          answer: 'original',
          disposition: 'answered',
        }),
      ]);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(silentPushSpy).toHaveBeenCalledTimes(1);

      // P0 #3b: conflicting dual-ID explicit answer must NOT cross-bind or falsely close q2.
      ownerWs.sent = [];
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-c-1',
        sessionId: 'deck_conflict_id',
        ts: baseTs,
        payload: { toolUseId: 'toolu_c_1', questions: [{ question: 'C1?' }] },
      });
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-c-2',
        sessionId: 'deck_conflict_id',
        ts: baseTs + 1,
        payload: { toolUseId: 'toolu_c_2', questions: [{ question: 'C2?' }] },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-conflict',
        sessionId: 'deck_conflict_id',
        ts: baseTs + 2,
        payload: { text: 'conflict', askToolUseId: 'toolu_c_1', askQuestionEventId: 'evt-c-2' },
      });
      emitEvent({
        type: 'user.message',
        eventId: 'u-c2-real',
        sessionId: 'deck_conflict_id',
        ts: baseTs + 3,
        payload: { text: 'real answer for C2', askToolUseId: 'toolu_c_2' },
      });
      const conflictResolved = ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG);
      expect(conflictResolved).toHaveLength(2);
      expect(conflictResolved[0]).toMatchObject({
        toolUseId: 'toolu_c_1',
        eventId: 'evt-c-2',
        answer: 'conflict',
      });
      expect(conflictResolved[1]).toMatchObject({
        toolUseId: 'toolu_c_2',
        eventId: 'evt-c-2',
        answer: 'real answer for C2',
      });
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(2));

      // P0 #3c: out-of-order explicit answers (eventId-only, toolUseId-only, and dual-ID) arriving before ask.question
      // must keep original answer, avoid duplicate ordinary resolution, and leave zero Live Activity waits.
      // Positive control: a genuinely new ask with the same toolUseId but a DIFFERENT eventId must still register & resolve.
      const oooCases: Array<{
        label: string;
        sessionName: string;
        toolUseId: string;
        eventId: string;
        replyPayload: Record<string, unknown>;
      }> = [
        {
          label: 'eventId-only',
          sessionName: 'deck_ooo_event',
          toolUseId: 'toolu_ooo_evt',
          eventId: 'evt-ooo-evt',
          replyPayload: { text: 'ooo original', askQuestionEventId: 'evt-ooo-evt' },
        },
        {
          label: 'toolUseId-only',
          sessionName: 'deck_ooo_tool',
          toolUseId: 'toolu_ooo_tool',
          eventId: 'evt-ooo-tool',
          replyPayload: { text: 'ooo original', askToolUseId: 'toolu_ooo_tool' },
        },
        {
          label: 'dual-id',
          sessionName: 'deck_ooo_dual',
          toolUseId: 'toolu_ooo_dual',
          eventId: 'evt-ooo-dual',
          replyPayload: { text: 'ooo original', askToolUseId: 'toolu_ooo_dual', askQuestionEventId: 'evt-ooo-dual' },
        },
      ];
      for (const tc of oooCases) {
        ownerWs.sent = [];
        notifySpy.mockClear();
        silentPushSpy.mockClear();
        emitEvent({
          type: 'user.message',
          eventId: `u-${tc.label}-orig`,
          sessionId: tc.sessionName,
          ts: baseTs + 1,
          payload: tc.replyPayload,
        });
        emitEvent({
          type: 'ask.question',
          eventId: tc.eventId,
          sessionId: tc.sessionName,
          ts: baseTs,
          payload: { toolUseId: tc.toolUseId, questions: [{ question: `OOO ${tc.label}?` }] },
        });
        emitEvent({
          type: 'user.message',
          eventId: `u-${tc.label}-unrelated`,
          sessionId: tc.sessionName,
          ts: baseTs + 2,
          payload: { text: 'ooo unrelated' },
        });
        await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
        await new Promise((r) => setTimeout(r, 20));
        expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG), tc.label).toEqual([
          expect.objectContaining({
            sessionName: tc.sessionName,
            answer: 'ooo original',
            disposition: 'answered',
          }),
        ]);
        expect(notifySpy, tc.label).toHaveBeenCalledTimes(1);
        expect(silentPushSpy, tc.label).toHaveBeenCalledTimes(1);
        expect(bridgeAny.pendingLiveActivityQuestions.has(tc.sessionName), tc.label).toBe(false);
        expect(
          bridge.getLiveActivitySessionsSnapshot().pendingQuestions.filter((q) => q.sessionName === tc.sessionName),
          tc.label,
        ).toEqual([]);
      }

      // Positive control: same toolUseId paired with a DIFFERENT eventId is a genuinely new question and MUST register & resolve.
      ownerWs.sent = [];
      notifySpy.mockClear();
      silentPushSpy.mockClear();
      emitEvent({
        type: 'ask.question',
        eventId: 'evt-new-e2',
        sessionId: 'deck_ooo_dual',
        ts: baseTs + 10,
        payload: { toolUseId: 'toolu_ooo_dual', questions: [{ question: 'New E2?' }] },
      });
      expect(bridgeAny.pendingLiveActivityQuestions.get('deck_ooo_dual')).toMatchObject({
        toolUseId: 'toolu_ooo_dual',
        eventId: 'evt-new-e2',
      });
      expect(
        bridge.getLiveActivitySessionsSnapshot().pendingQuestions.filter((q) => q.sessionName === 'deck_ooo_dual'),
      ).toEqual([
        expect.objectContaining({
          sessionName: 'deck_ooo_dual',
          waitToken: 'evt:evt-new-e2',
        }),
      ]);
      emitEvent({
        type: 'user.message',
        eventId: 'u-new-e2-reply',
        sessionId: 'deck_ooo_dual',
        ts: baseTs + 11,
        payload: { text: 'answer new E2' },
      });
      await vi.waitFor(() => expect(silentPushSpy).toHaveBeenCalledTimes(1));
      expect(ownerWs.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([
        expect.objectContaining({
          sessionName: 'deck_ooo_dual',
          toolUseId: 'toolu_ooo_dual',
          eventId: 'evt-new-e2',
          answer: 'answer new E2',
          disposition: 'answered',
        }),
      ]);
      expect(bridgeAny.pendingLiveActivityQuestions.has('deck_ooo_dual')).toBe(false);
    } finally {
      notifySpy.mockRestore();
      silentPushSpy.mockRestore();
    }
  });
});
