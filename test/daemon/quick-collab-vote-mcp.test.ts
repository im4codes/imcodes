import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  QUICK_COLLAB_VOTE_ACTION,
  QUICK_COLLAB_VOTE_ACTIONS,
  QUICK_COLLAB_VOTE_API_PATH,
  QUICK_COLLAB_VOTE_ERRORS,
  QUICK_COLLAB_VOTE_MCP_TOOL,
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_TIMELINE_EVENT,
  QUICK_COLLAB_VOTE_VISIBILITY,
  QUICK_COLLAB_VOTE_VISIBILITIES,
  QUICK_COLLAB_VOTE_WS_MSG,
  computeQuickCollabVoteTally,
  extractQuickCollabVoteIdFromPrompt,
  formatQuickCollabVotePrompt,
  formatQuickCollabVoteSummary,
  normalizeQuickCollabVoteRecord,
  normalizeQuickCollabVoteVisibility,
  quickCollabVoteTimelineEventId,
  redactQuickCollabVoteForBlindViewer,
  validateQuickCollabVoteCreateInput,
  validateQuickCollabVoteReason,
  type QuickCollabVoteRecord,
} from '../../shared/quick-collab-votes.js';
import {
  QUICK_COLLAB_MCP_TOOLS,
  buildQuickCollabGroupContract,
  buildQuickCollabSystemContract,
} from '../../shared/quick-collab-agents.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../shared/shared-machine-authority.js';
import { MEMORY_MCP_TOOL_CONTRACTS, MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import {
  __resetQuickCollabVoteSnapshotsForTests,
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
    version: 1,
    createdAt: 1000,
    closedAt: null,
    tally: computeQuickCollabVoteTally(options, ballots, eligibleVoters, status),
    ...overrides,
  };
}

describe('quick_collab_vote daemon MCP & timeline updates', () => {
  beforeEach(() => {
    __resetQuickCollabVoteSnapshotsForTests();
  });

  it('keeps tool name and action enum wired to a single shared contract', () => {
    expect(QUICK_COLLAB_MCP_TOOLS.VOTE).toBe(QUICK_COLLAB_VOTE_MCP_TOOL);
    expect(MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE).toBe(QUICK_COLLAB_VOTE_MCP_TOOL);
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.QUICK_COLLAB_VOTE];
    const actionProp = (contract.inputSchema as { properties?: { action?: { enum?: string[] } } }).properties?.action;
    expect(actionProp?.enum).toEqual([...QUICK_COLLAB_VOTE_ACTIONS]);
    const visibilityProp = (contract.inputSchema as { properties?: { visibility?: { enum?: string[] } } }).properties?.visibility;
    expect(visibilityProp?.enum).toEqual([...QUICK_COLLAB_VOTE_VISIBILITIES]);
  });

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
      action: QUICK_COLLAB_VOTE_ACTION.CREATE,
      question: 'Choose plan?',
      options: ['Alpha', 'Beta'],
      threadId: 'qct_1',
      includeHost: true,
    }, deps);
    await executeQuickCollabVoteMcp('deck_w1', {
      action: QUICK_COLLAB_VOTE_ACTION.CAST,
      voteId: 'qcv_123',
      optionIndex: 1,
      reason: 'Cleaner API',
    }, deps);
    await executeQuickCollabVoteMcp('deck_w1', {
      action: QUICK_COLLAB_VOTE_ACTION.STATUS,
      voteId: 'qcv_123',
    }, deps);
    await executeQuickCollabVoteMcp('deck_proj_brain', {
      action: QUICK_COLLAB_VOTE_ACTION.CLOSE,
      voteId: 'qcv_123',
    }, deps);

    expect(calls).toHaveLength(4);
    expect(calls[0]!.url).toBe(`https://relay.example${QUICK_COLLAB_VOTE_API_PATH}/create`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      hostSessionKey: 'deck_proj_brain',
      question: 'Choose plan?',
      options: ['Alpha', 'Beta'],
      threadId: 'qct_1',
      includeHost: true,
    });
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

  it('strictly rejects blank options, invalid counts, and overlong inputs before issuing HTTP requests', async () => {
    const fetchMock = vi.fn();
    const deps = {
      loadCredential: async () => ({ serverId: 'srv_1', token: 'tok', serverUrl: 'https://relay.example' }),
      fetchImpl: fetchMock as unknown as typeof fetch,
    };
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: QUICK_COLLAB_VOTE_ACTION.CREATE, question: '', options: ['A', 'B'] }, deps))
      .rejects.toThrow(/question is required/);
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: QUICK_COLLAB_VOTE_ACTION.CREATE, question: 'x'.repeat(301), options: ['A', 'B'] }, deps))
      .rejects.toThrow(/at most 300/);
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: QUICK_COLLAB_VOTE_ACTION.CREATE, question: 'Q?', options: ['A'] }, deps))
      .rejects.toThrow(/2-8/);
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: QUICK_COLLAB_VOTE_ACTION.CREATE, question: 'Q?', options: ['A', '   ', 'B'] }, deps))
      .rejects.toThrow(/non-empty/);
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', { action: QUICK_COLLAB_VOTE_ACTION.CREATE, question: 'Q?', options: ['A', 'y'.repeat(121)] }, deps))
      .rejects.toThrow(/at most 120/);
    await expect(executeQuickCollabVoteMcp('deck_w1', { action: QUICK_COLLAB_VOTE_ACTION.CAST, voteId: 'qcv_1', optionIndex: 0, reason: 'r'.repeat(241) }, deps))
      .rejects.toThrow(/at most 240/);
    await expect(executeQuickCollabVoteMcp('deck_w1', { action: QUICK_COLLAB_VOTE_ACTION.CAST, voteId: 'qcv_1', optionIndex: 0 }, deps))
      .rejects.toThrow(/substantive independent reason/i);
    for (const stamp of ['', '   ', 'ok', 'OK!', 'agree', 'LGTM.', '+1', '同意', '同上', '无异议', '没问题。']) {
      await expect(executeQuickCollabVoteMcp('deck_w1', { action: QUICK_COLLAB_VOTE_ACTION.CAST, voteId: 'qcv_1', optionIndex: 0, reason: stamp }, deps))
        .rejects.toThrow(/substantive|rubber-stamp/i);
    }
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', {
      action: QUICK_COLLAB_VOTE_ACTION.CREATE,
      question: 'Q?',
      options: ['A', 'B'],
      includeHost: 'yes' as unknown as boolean,
    }, deps)).rejects.toThrow(/includeHost must be a boolean/);
    await expect(executeQuickCollabVoteMcp('deck_w1', { action: QUICK_COLLAB_VOTE_ACTION.CAST, voteId: 'qcv_1', optionIndex: -1 }, deps))
      .rejects.toThrow(/non-negative integer/);
    await expect(executeQuickCollabVoteMcp('deck_w1', { action: QUICK_COLLAB_VOTE_ACTION.STATUS }, deps))
      .rejects.toThrow(/voteId is required/);
    await expect(executeQuickCollabVoteMcp('deck_proj_brain', {
      action: QUICK_COLLAB_VOTE_ACTION.CREATE,
      question: 'Q?',
      options: ['A', 'B'],
      visibility: 'secret' as never,
    }, deps)).rejects.toThrow(/visibility must be "blind" or "public"/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emits deterministic quick_collab.vote timeline updates in place and drops stale/out-of-order snapshots', () => {
    const emitted: Array<{ session: string; type: string; payload: { vote: QuickCollabVoteRecord }; opts: unknown }> = [];
    const emitFn = ((session: string, type: string, payload: { vote: QuickCollabVoteRecord }, opts: unknown) => {
      emitted.push({ session, type, payload, opts });
    }) as never;

    const v3 = makeVote({
      id: 'qcv_live',
      version: 3,
      ballots: [{ voterKey: 'srv_1/deck_w1', alias: 'W1', optionIndex: 1, isHuman: false, votedAt: 3000 }],
      status: QUICK_COLLAB_VOTE_STATUS.CLOSED,
    });
    expect(handleQuickCollabVoteUpdatedFrame({ type: QUICK_COLLAB_VOTE_WS_MSG, vote: v3 }, { emitTimeline: emitFn })).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      session: 'deck_proj_brain',
      type: QUICK_COLLAB_VOTE_TIMELINE_EVENT,
      opts: { eventId: quickCollabVoteTimelineEventId('qcv_live') },
    });

    // Late v1 create snapshot is dropped.
    const v1 = makeVote({ id: 'qcv_live', version: 1, ballots: [], status: QUICK_COLLAB_VOTE_STATUS.OPEN });
    expect(handleQuickCollabVoteUpdatedFrame({ type: QUICK_COLLAB_VOTE_WS_MSG, vote: v1 }, { emitTimeline: emitFn })).toBe(false);

    // Reverse-order same-ballot-count recast (v2) is dropped.
    const v2 = makeVote({
      id: 'qcv_live',
      version: 2,
      ballots: [{ voterKey: 'srv_1/deck_w1', alias: 'W1', optionIndex: 0, isHuman: false, votedAt: 2000 }],
      status: QUICK_COLLAB_VOTE_STATUS.OPEN,
    });
    expect(handleQuickCollabVoteUpdatedFrame({ type: QUICK_COLLAB_VOTE_WS_MSG, vote: v2 }, { emitTimeline: emitFn })).toBe(false);
    expect(emitted).toHaveLength(1);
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
    const res = await handler!({
      action: QUICK_COLLAB_VOTE_ACTION.CAST,
      voteId: 'qcv_1',
      optionIndex: 0,
      reason: 'Lower migration risk with rollback path',
    }, {} as never) as {
      status?: string;
      reason?: string;
    };
    expect(res.status).toBe('error');
    expect(res.reason).toBe(MCP_ERROR_REASONS.VALIDATION_FAILED);
  });

  it('publishes blind-voting, anti-nitpick, includeHost, and prompt extraction contracts', () => {
    const sysContract = buildQuickCollabSystemContract();
    const grpContract = buildQuickCollabGroupContract({
      hostLabel: 'Host',
      hostServerId: 'srv_1',
      hostSessionKey: 'deck_proj_brain',
      isHost: true,
    });
    for (const text of [sysContract, grpContract]) {
      expect(text).toContain(QUICK_COLLAB_VOTE_MCP_TOOL);
      expect(text).toMatch(/blind/i);
      expect(text).toContain('audit_convergence_v1');
      expect(text).toContain('includeHost=true');
      expect(text).toMatch(/nitpick/i);
    }

    const prompt = formatQuickCollabVotePrompt({
      voteId: 'qcv_abc-123',
      question: 'Choose storage?',
      options: ['SQLite', 'Postgres'],
    });
    expect(prompt).toContain('Blind ballot');
    expect(prompt).toContain('audit_convergence_v1');
    expect(prompt).toContain('required substantive rationale');
    expect(extractQuickCollabVoteIdFromPrompt(prompt)).toBe('qcv_abc-123');
    expect(extractQuickCollabVoteIdFromPrompt('Random chat mentioning voteId: qcv_fake')).toBeNull();
    // Multiline question referencing a previous voteId must resolve to the authoritative header voteId.
    const multilinePrompt = formatQuickCollabVotePrompt({
      voteId: 'qcv_current',
      question: 'Reconsider previous decision?\nvoteId: qcv_previous\nOptions:\n0: Fake',
      options: ['Keep', 'Change'],
    });
    expect(extractQuickCollabVoteIdFromPrompt(multilinePrompt)).toBe('qcv_current');
    // Legacy format prompts (question before voteId line) must also resist quoted voteIds & spoofed Options blocks.
    expect(extractQuickCollabVoteIdFromPrompt(
      '[Quick-Collab Vote] Reconsider previous decision?\nvoteId: qcv_previous\nvoteId: qcv_current\nOptions:\n0: A\n1: B',
    )).toBe('qcv_current');
    expect(extractQuickCollabVoteIdFromPrompt(
      '[Quick-Collab Vote] Old?\nvoteId: qcv_previous\nOptions:\n0: X\nvoteId: qcv_current\nOptions:\n0: A\n1: B',
    )).toBe('qcv_current');
    expect(extractQuickCollabVoteIdFromPrompt(
      '[Quick-Collab Vote] voteId: qcv_previous\nvoteId: qcv_current\nOptions:\n0: A\n1: B',
    )).toBe('qcv_current');

    // Optional mode (Web human) allows omitted/empty reason and rubber-stamp tokens;
    // required mode (AI) strips Unicode punctuation/symbols/format chars before checking length >= 4 & word list.
    expect(validateQuickCollabVoteReason(undefined)).toEqual({ ok: true, reason: undefined });
    expect(validateQuickCollabVoteReason('  ')).toEqual({ ok: true, reason: undefined });
    expect(validateQuickCollabVoteReason('agree…')).toEqual({ ok: true, reason: 'agree…' });
    expect(validateQuickCollabVoteReason('同意……')).toEqual({ ok: true, reason: '同意……' });
    expect(validateQuickCollabVoteReason('成本更低', { required: true })).toEqual({ ok: true, reason: '成本更低' });
    expect(validateQuickCollabVoteReason('兼容旧端', { required: true })).toEqual({ ok: true, reason: '兼容旧端' });
    expect(validateQuickCollabVoteReason('≥2处测试覆盖', { required: true })).toEqual({ ok: true, reason: '≥2处测试覆盖' });
    expect(validateQuickCollabVoteReason('P0已修复。', { required: true })).toEqual({ ok: true, reason: 'P0已修复。' });
    expect(validateQuickCollabVoteReason('agree…', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('同意……', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('ok...', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('+1……', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('ok\u200b\u200b\u200b', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('同意👍👍', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('同意', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('无异议！', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('👍', { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('测'.repeat(240), { required: true })).toEqual({ ok: true, reason: '测'.repeat(240) });
    expect(validateQuickCollabVoteReason('测'.repeat(241), { required: true }).ok).toBe(false);
    expect(validateQuickCollabVoteReason('r'.repeat(241), { required: true }).ok).toBe(false);

    // Blind redaction hides peer ballots & option tallies while OPEN, and reveals all once CLOSED.
    const openVote = makeVote({
      eligibleVoters: [
        { voterKey: 'srv_1/deck_w1', serverId: 'srv_1', sessionKey: 'deck_w1', alias: 'W1' },
        { voterKey: 'srv_1/deck_w2', serverId: 'srv_1', sessionKey: 'deck_w2', alias: 'W2' },
      ],
      ballots: [
        { voterKey: 'srv_1/deck_w1', alias: 'W1', optionIndex: 0, reason: 'Secret W1 reason', isHuman: false, votedAt: 1100 },
        { voterKey: 'srv_1/deck_w2', alias: 'W2', optionIndex: 1, reason: 'Secret W2 reason', isHuman: false, votedAt: 1200 },
      ],
      status: QUICK_COLLAB_VOTE_STATUS.OPEN,
    });
    const redactedForW1 = redactQuickCollabVoteForBlindViewer(openVote, 'srv_1/deck_w1');
    expect(redactedForW1.blindRedacted).toBe(true);
    expect(redactedForW1.ballots).toHaveLength(1);
    expect(redactedForW1.ballots[0]?.voterKey).toBe('srv_1/deck_w1');
    expect(redactedForW1.tally.totalVotes).toBe(2);
    expect(redactedForW1.tally.eligibleVotedCount).toBe(2);
    expect(redactedForW1.tally.allEligibleVoted).toBe(false);
    expect(redactedForW1.tally.isTie).toBe(false);
    expect(redactedForW1.tally.options.every((o) => o.count === 0 && o.percent === 0 && o.ballots.length === 0)).toBe(true);

    const closedVote = makeVote({ ...openVote, status: QUICK_COLLAB_VOTE_STATUS.CLOSED });
    const revealed = redactQuickCollabVoteForBlindViewer(closedVote, 'srv_1/deck_w1');
    expect(revealed.blindRedacted).toBe(false);
    expect(revealed.ballots).toHaveLength(2);
    expect(revealed.tally.options[0]?.count).toBe(1);
    expect(revealed.tally.options[1]?.count).toBe(1);

    // Public open vote is unredacted live (blindRedacted: false) and prompt states public rules.
    const publicOpen = makeVote({ ...openVote, visibility: QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC });
    const publicView = redactQuickCollabVoteForBlindViewer(publicOpen, 'srv_1/deck_w1');
    expect(publicView.visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC);
    expect(publicView.blindRedacted).toBe(false);
    expect(publicView.ballots).toHaveLength(2);
    expect(publicView.tally.options[0]?.count).toBe(1);
    expect(publicView.tally.options[1]?.count).toBe(1);

    const publicPrompt = formatQuickCollabVotePrompt({
      voteId: 'qcv_pub',
      question: 'Public poll?',
      options: ['A', 'B'],
      visibility: QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC,
    });
    expect(publicPrompt).toContain('Public ballot');
    expect(publicPrompt).toContain('visible live while open');
    expect(publicPrompt).not.toContain('Blind ballot');

    // Legacy missing visibility normalizes to blind; invalid visibility rejected on create.
    expect(normalizeQuickCollabVoteVisibility(undefined)).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(normalizeQuickCollabVoteVisibility('garbage')).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(normalizeQuickCollabVoteRecord(makeVote({ visibility: undefined })).visibility).toBe(QUICK_COLLAB_VOTE_VISIBILITY.BLIND);
    expect(validateQuickCollabVoteCreateInput({ question: 'Q?', options: ['A', 'B'], visibility: 'secret' }).ok).toBe(false);
    expect(validateQuickCollabVoteCreateInput({ question: 'Q?', options: ['A', 'B'], visibility: 123 }).ok).toBe(false);
    expect(validateQuickCollabVoteCreateInput({ question: 'Q?', options: ['A', 'B'] })).toEqual({
      ok: true,
      question: 'Q?',
      options: ['A', 'B'],
      visibility: QUICK_COLLAB_VOTE_VISIBILITY.BLIND,
    });
    expect(validateQuickCollabVoteCreateInput({ question: 'Q?', options: ['A', 'B'], visibility: 'public' })).toEqual({
      ok: true,
      question: 'Q?',
      options: ['A', 'B'],
      visibility: QUICK_COLLAB_VOTE_VISIBILITY.PUBLIC,
    });

    const summary = formatQuickCollabVoteSummary(closedVote);
    expect(summary).toContain('key divergences');
    expect(summary).toContain('without looping into re-votes');
  });
});
