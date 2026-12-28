import { describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_ERRORS,
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_VOTE_WS_MSG,
  computeQuickCollabVoteTally,
  quickCollabVoteTimelineEventId,
  type QuickCollabVoteRecord,
} from '../../shared/quick-collab-votes.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  executeQuickCollabVoteMcp,
  handleQuickCollabVoteUpdatedFrame,
} from '../../src/daemon/quick-collab-vote-mcp.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';

function makeVote(overrides?: Partial<QuickCollabVoteRecord>): QuickCollabVoteRecord {
  const options = overrides?.options ?? ['Alpha', 'Beta'];
  const ballots = overrides?.ballots ?? [];
  const eligibleVoters = overrides?.eligibleVoters ?? [
    { voterKey: 'srv_1/deck_w1', serverId: 'srv_1', sessionKey: 'deck_w1', alias: 'W1' },
  ];
  const status = overrides?.status ?? QUICK_COLLAB_VOTE_STATUS.OPEN;
  return {
    id: 'qcv_123',
    threadId: 'qct_1',
    hostServerId: 'srv_1',
    hostSessionKey: 'deck_proj_brain',
    question: 'Choose plan?',
    options,
    eligibleVoters,
    ballots,
    status,
    winnerIndex: null,
    createdAt: 1000,
    closedAt: null,
    tally: computeQuickCollabVoteTally(options, ballots, eligibleVoters, status),
    ...overrides,
  };
}

describe('quick_collab_vote daemon MCP & timeline updates', () => {
  it('dispatches create, cast, status, and close actions with daemon auth and authority headers', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
    const vote = makeVote();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ vote }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const deps = {
      loadCredential: async () => ({ serverId: 'srv_1', token: 'tok_secret', serverUrl: 'https://relay.example' }),
      fetchImpl: fetchMock as unknown as typeof fetch,
      sharedMachineAuthority: 'signed-authority-token',
    };

    await executeQuickCollabVoteMcp('deck_proj_brain', {
      action: 'create',
      question: 'Choose plan?',
      options: ['Alpha', 'Beta'],
      threadId: 'qct_1',
    }, deps);
    await executeQuickCollabVoteMcp('deck_w1', {
      action: 'cast',
      voteId: 'qcv_123',
      optionIndex: 1,
      reason: 'Cleaner API',
    }, deps);
    await executeQuickCollabVoteMcp('deck_w1', {
      action: 'status',
      voteId: 'qcv_123',
    }, deps);
    await executeQuickCollabVoteMcp('deck_proj_brain', {
      action: 'close',
      voteId: 'qcv_123',
    }, deps);

    expect(calls).toHaveLength(4);
    expect(calls[0]!.url).toBe(`https://relay.example${QUICK_COLLAB_VOTE_API_PATH}/create`);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers[SERVER_ID_HEADER]).toBe('srv_1');
    expect(calls[0]!.headers[SHARED_MACHINE_AUTHORITY_HEADER]).toBe('signed-authority-token');

    expect(calls[1]!.url).toBe(`https://relay.example${QUICK_COLLAB_VOTE_API_PATH}/qcv_123/cast`);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      voterSessionKey: 'deck_w1',
      optionIndex: 1,
      reason: 'Cleaner API',
    });

    expect(calls[2]!.url).toBe(`https://relay.example${QUICK_COLLAB_VOTE_API_PATH}/qcv_123?sessionKey=deck_w1`);
    expect(calls[2]!.method).toBe('GET');

    expect(calls[3]!.url).toBe(`https://relay.example${QUICK_COLLAB_VOTE_API_PATH}/qcv_123/close`);
    expect(JSON.parse(calls[3]!.body!)).toEqual({ hostSessionKey: 'deck_proj_brain' });
  });

  it('rejects invalid local arguments before issuing HTTP requests', async () => {
    const fetchMock = vi.fn();
    const deps = {
      loadCredential: async () => ({ serverId: 'srv_1', token: 'tok', serverUrl: 'https://relay.example' }),
      fetchImpl: fetchMock as unknown as typeof fetch,
    };
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: 'create', question: '', options: ['A', 'B'] }, deps))
      .rejects.toThrow(/question is required/);
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: 'create', question: 'Q?', options: ['A'] }, deps))
      .rejects.toThrow(/options must have/);
    await expect(executeQuickCollabVoteMcp('deck_w1', { action: 'cast', voteId: 'qcv_1', optionIndex: -1 }, deps))
      .rejects.toThrow(/non-negative integer/);
    await expect(executeQuickCollabVoteMcp('deck_w1', { action: 'status' }, deps))
      .rejects.toThrow(/voteId is required/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emits deterministic quick_collab.vote timeline updates in place', () => {
    const emitted: Array<{ session: string; type: string; payload: unknown; opts: unknown }> = [];
    const vote = makeVote({ id: 'qcv_live' });
    const handled = handleQuickCollabVoteUpdatedFrame(
      { type: QUICK_COLLAB_VOTE_WS_MSG, vote },
      {
        emitTimeline: ((session: string, type: string, payload: unknown, opts: unknown) => {
          emitted.push({ session, type, payload, opts });
        }) as never,
      },
    );
    expect(handled).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      session: 'deck_proj_brain',
      type: QUICK_COLLAB_VOTE_TIMELINE_EVENT,
      payload: { vote, displayOnly: true, memoryExcluded: true },
      opts: { eventId: quickCollabVoteTimelineEventId('qcv_live') },
    });
    expect(handleQuickCollabVoteUpdatedFrame({ type: 'other' })).toBe(false);
  });

  it('wires quick_collab_vote into createMemoryMcpToolHandlers and maps error codes', async () => {
    const handlers = createMemoryMcpToolHandlers(
      {
        sessionName: 'deck_proj_brain',
        projectName: 'proj',
        sessionId: 'sess_1',
        role: 'brain',
      },
      {
        quickCollabDeps: {
          daemonDeps: {
            loadCredential: async () => ({ serverId: 'srv_1', token: 'tok', serverUrl: 'https://relay.example' }),
            fetchImpl: (async () => new Response(JSON.stringify({
              error: QUICK_COLLAB_VOTE_ERRORS.CLOSED,
              message: 'Vote already closed',
            }), { status: 409, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch,
          },
        },
      },
    );
    const handler = handlers[MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE];
    expect(typeof handler).toBe('function');
    const res = await handler!({ action: 'cast', voteId: 'qcv_1', optionIndex: 0 }, {} as never) as {
      status?: string;
      reason?: string;
    };
    expect(res.status).toBe('error');
    expect(res.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
  });
});
