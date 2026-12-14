import { describe, expect, it, vi } from 'vitest';
import * as queries from '../src/db/queries.js';

function makeDb() {
  const db = {
    execute: vi.fn(async () => ({ changes: 1 })),
    query: vi.fn(async () => []),
    queryOne: vi.fn(async () => null),
    transaction: vi.fn(async (fn: (tx: any) => Promise<unknown>) => fn(db)),
  };
  return db as any;
}

describe('db queries contracts', () => {
  it('keeps newer synced preferences when requests complete out of timestamp order', async () => {
    let stored: string | null = null;
    const db = makeDb();
    db.queryOne.mockImplementation(async (sql: string) => sql.startsWith('SELECT value') && stored !== null ? { value: stored } : null);
    db.execute.mockImplementation(async (_sql: string, params: unknown[]) => { stored = params[2] as string; return { changes: 1 }; });
    const encode = (v: string[], t: number) => JSON.stringify(JSON.stringify({ v, t }));
    await queries.setUserPref(db, 'user-1', 'server_pinned', encode(['keep'], 20));
    await queries.setUserPref(db, 'user-1', 'server_pinned', encode([], 10));
    expect(stored).toBe(encode(['keep'], 20));
  });

  it('keeps controlled nodes out of full server listings while preserving legacy rows', async () => {
    const db = makeDb();
    db.query
      .mockResolvedValueOnce([
        { id: 'full-owned', node_role: 'full' },
        { id: 'controlled-owned', node_role: 'controlled' },
        { id: 'legacy-owned', node_role: null },
      ])
      .mockResolvedValueOnce([
        { id: 'controlled-team', node_role: 'controlled' },
        { id: 'legacy-team' },
      ]);

    await expect(queries.getFullServersByUserId(db, 'user-1')).resolves.toEqual([
      { id: 'full-owned', node_role: 'full' },
      { id: 'legacy-owned', node_role: null },
      { id: 'legacy-team' },
    ]);
  });

  it('does not touch any server data when the owner lock does not match', async () => {
    const db = makeDb();
    expect(await queries.deleteServer(db, 'srv-other', 'wrong-owner')).toBe(false);
    expect(db.transaction).toHaveBeenCalledOnce();
    expect(db.queryOne).toHaveBeenCalledWith(
      'SELECT id FROM servers WHERE id = $1 AND user_id = $2 FOR UPDATE', ['srv-other', 'wrong-owner'],
    );
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('bounds and classifies session text tail cache items', () => {
    const many = Array.from({ length: queries.SESSION_TEXT_TAIL_CACHE_LIMIT + 5 }, (_, index) => ({
      eventId: `evt-${index.toString().padStart(3, '0')}`,
      ts: index,
      type: index % 2 === 0 ? 'user.message' as const : 'assistant.text' as const,
      text: `message ${index}`,
    }));

    const merged = queries.mergeSessionTextTailCacheItems([many[3]!], many);
    expect(merged).toHaveLength(queries.SESSION_TEXT_TAIL_CACHE_LIMIT);
    expect(merged[0]?.eventId).toBe('evt-005');

    expect(queries.classifySessionTextTailEvent({
      sessionId: 'deck_alpha_brain',
      eventId: 'evt-a',
      ts: 10,
      type: 'assistant.text',
      source: ' jsonl ',
      confidence: ' high ',
      payload: { text: ' hello ', streaming: false },
    })).toEqual({
      sessionName: 'deck_alpha_brain',
      item: {
        eventId: 'evt-a',
        ts: 10,
        type: 'assistant.text',
        text: 'hello',
        source: 'jsonl',
        confidence: 'high',
      },
    });

    expect(queries.classifySessionTextTailEvent({
      sessionId: 'deck_alpha_brain',
      eventId: 'evt-stream',
      ts: 11,
      type: 'assistant.text',
      payload: { text: 'partial', streaming: true },
    })).toBeNull();

    expect(queries.collectSessionTextTailCacheItems('deck_alpha_brain', [
      { sessionId: 'deck_alpha_brain', eventId: 'evt-1', ts: 1, type: 'user.message', payload: { text: 'prompt' } },
      { sessionId: 'deck_other_brain', eventId: 'evt-2', ts: 2, type: 'user.message', payload: { text: 'ignored' } },
      null,
    ])).toEqual([{ eventId: 'evt-1', ts: 1, type: 'user.message', text: 'prompt' }]);
  });

  it('executes user, server, session, discussion, and preference wrappers', async () => {
    const db = makeDb();

    expect(await queries.createUser(db, 'user-1')).toMatchObject({ id: 'user-1', status: 'active' });
    await queries.getUserById(db, 'user-1');
    await queries.getUserByUsername(db, 'ada');
    await queries.listAllUsers(db);
    await queries.updateUserStatus(db, 'user-1', 'disabled');
    await queries.deleteUser(db, 'user-1');

    db.queryOne.mockResolvedValueOnce({ cnt: '2' });
    expect(await queries.countActiveAdmins(db)).toBe(2);
    db.queryOne.mockResolvedValueOnce({ value: 'dark' });
    expect(await queries.getSetting(db, 'theme')).toBe('dark');
    await queries.setSetting(db, 'theme', 'dark');
    db.query.mockResolvedValueOnce([{ key: 'a', value: '1' }, { key: 'b', value: '2' }]);
    expect(await queries.getAllSettings(db)).toEqual({ a: '1', b: '2' });

    await queries.upsertPlatformIdentity(db, 'pid-1', 'user-1', 'github', '42');
    await queries.getUserByPlatformId(db, 'github', '42');

    expect(await queries.createServer(db, 'srv-1', 'user-1', 'Alpha', 'hash', 'key-1')).toMatchObject({
      id: 'srv-1',
      user_id: 'user-1',
      status: 'offline',
      bound_with_key_id: 'key-1',
    });
    await queries.getServerById(db, 'srv-1');
    await queries.updateServerSharedContextRuntimeConfig(db, 'srv-1', 'user-1', {
      primaryContextModel: 'gpt-5.4',
      primaryContextPreset: 'balanced',
    });
    db.queryOne.mockResolvedValueOnce({
      shared_context_runtime_config: {
        modelSelectionMode: 'auto',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'MiniMax-M2.7',
        primaryContextPreset: 'Current Preset',
        memoryRecallMinScore: 0.62,
      },
    });
    const patched = await queries.patchServerSharedContextMemorySettings(
      db,
      'srv-1',
      'user-1',
      {
        modelSelectionMode: 'auto',
        primaryContextBackend: 'codex-sdk',
        primaryContextModel: 'gpt-6-luna',
      },
      { memoryRecallMinScore: 0.62 },
    );
    expect(db.queryOne).toHaveBeenLastCalledWith(
      expect.stringContaining('|| $2::jsonb'),
      [
        expect.any(String),
        JSON.stringify({ memoryRecallMinScore: 0.62 }),
        'srv-1',
        'user-1',
      ],
    );
    expect(patched).toMatchObject({
      modelSelectionMode: 'auto',
      primaryContextBackend: 'claude-code-sdk',
      primaryContextModel: 'MiniMax-M2.7',
      primaryContextPreset: 'Current Preset',
      memoryRecallMinScore: 0.62,
    });
    db.queryOne.mockResolvedValueOnce(null);
    await expect(
      queries.patchServerSharedContextMemorySettings(
        db,
        'srv-missing',
        'user-1',
        { primaryContextBackend: 'codex-sdk', primaryContextModel: 'gpt-6-luna' },
        { memoryRecallMinScore: 0.5 },
      ),
    ).resolves.toBeNull();
    await queries.updateServerHeartbeat(db, 'srv-1', '2026.5.11');
    await queries.updateServerHeartbeat(db, 'srv-1');
    await queries.updateServerStatus(db, 'srv-1', 'offline');
    await queries.updateProviderStatus(db, 'srv-1', 'codex-sdk', true);
    await queries.updateProviderStatus(db, 'srv-1', 'codex-sdk', false);
    await queries.clearProviderStatus(db, 'srv-1');
    await queries.updateProviderRemoteSessions(db, 'srv-1', 'codex-sdk', [{ id: 'remote-1' }]);
    expect(await queries.updateServerName(db, 'srv-1', 'user-1', 'Renamed')).toBe(true);
    expect(await queries.updateServerToken(db, 'srv-1', 'user-1', 'hash-2', 'Renamed', 'key-2')).toBe(true);
    db.queryOne.mockResolvedValueOnce({ id: 'srv-1' });
    expect(await queries.deleteServer(db, 'srv-1', 'user-1')).toBe(true);
    expect(db.execute).toHaveBeenCalledWith('DELETE FROM cron_jobs WHERE server_id = $1', ['srv-1']);
    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining('revoked_at = COALESCE(revoked_at, $2)'),
      ['srv-1', expect.any(Number)],
    );
    expect(db.execute).toHaveBeenCalledWith('UPDATE servers SET host_server_id = NULL WHERE host_server_id = $1', ['srv-1']);

    db.query.mockResolvedValueOnce([{ id: 'srv-1' }]).mockResolvedValueOnce([{ id: 'srv-1' }, { id: 'srv-2' }]);
    expect(await queries.getServersByUserId(db, 'user-1')).toEqual([{ id: 'srv-1' }, { id: 'srv-2' }]);

    await queries.upsertChannelBinding(db, 'bind-1', 'srv-1', 'slack', 'C1', 'session', 'deck_alpha_brain', 'bot-1');
    await queries.getChannelBinding(db, 'slack', 'C1', 'srv-1');
    await queries.findChannelBindingByPlatformChannel(db, 'slack', 'C1', 'bot-1');

    await queries.getDbSessionsByServer(db, 'srv-1');
    await queries.upsertDbSession(
      db,
      'sid-1',
      'srv-1',
      'deck_alpha_brain',
      'Alpha',
      'brain',
      'codex-sdk',
      '/work/alpha',
      'running',
      'Alpha Brain',
      '5.4',
      'transport',
      'openai',
      'remote-1',
      'Main session',
      'gpt-5.4',
      'gpt-5.4',
      'high',
      { supervision: { mode: 'supervised' } },
    );
    await queries.deleteDbSession(db, 'srv-1', 'deck_alpha_brain');
    await queries.updateSessionLabel(db, 'srv-1', 'deck_alpha_brain', 'Main');
    await queries.updateProjectName(db, 'srv-1', 'deck_alpha_brain', 'Renamed');
    await queries.updateSession(db, 'srv-1', 'deck_alpha_brain', {});
    await queries.updateSession(db, 'srv-1', 'deck_alpha_brain', {
      label: 'Main',
      description: 'desc',
      project_dir: '/work/renamed',
      requested_model: 'gpt-5.4',
      active_model: 'gpt-5.4',
      effort: 'medium',
      transport_config: { shell: '/bin/zsh' },
    });

    await queries.upsertQuickData(db, 'user-1', { history: ['h'], commands: ['c'], phrases: ['p'], sessionHistory: {} });
    await queries.getSubSessionsByServer(db, 'srv-1');
    await queries.getSubSessionByProviderSessionId(db, 'srv-1', 'remote-1');
    await queries.getSubSessionById(db, 'sub-1', 'srv-1');
    expect(await queries.createSubSession(
      db,
      'sub-1',
      'srv-1',
      'codex-sdk',
      '/bin/bash',
      '/work/alpha',
      'Helper',
      'cc-1',
      'gem-1',
      'deck_alpha_brain',
      'transport',
      'openai',
      'remote-1',
      'Helper desc',
      'preset-1',
      'gpt-5.4',
      'gpt-5.4',
      'medium',
      { cwd: '/work/alpha' },
    )).toMatchObject({ id: 'sub-1', parent_session: 'deck_alpha_brain' });
    await queries.updateSubSession(db, 'sub-1', 'srv-1', {});
    await queries.updateSubSession(db, 'sub-1', 'srv-1', {
      label: 'Helper 2',
      closed_at: null,
      gemini_session_id: 'gem-2',
      sort_order: 2,
      description: 'updated',
      cwd: '/work/other',
      cc_preset_id: 'preset-2',
      requested_model: 'gpt-5.4',
      active_model: 'gpt-5.4',
      effort: 'high',
      transport_config: { mode: 'safe' },
    });
    await queries.reorderSubSessions(db, 'srv-1', ['sub-2', 'sub-1']);
    await queries.deleteSubSession(db, 'sub-1', 'srv-1');

    await queries.getUserPref(db, 'user-1', 'shell');
    await queries.setUserPref(db, 'user-1', 'shell', '/bin/zsh');
    await queries.deleteUserPref(db, 'user-1', 'shell');

    await queries.getDiscussionsByServer(db, 'srv-1');
    await queries.getDiscussionById(db, 'disc-1', 'srv-1');
    await queries.upsertDiscussion(db, {
      id: 'disc-1',
      serverId: 'srv-1',
      topic: 'Topic',
      state: 'running',
      maxRounds: 2,
      currentRound: 1,
      totalRounds: 2,
      completedHops: 1,
      totalHops: 3,
      currentSpeaker: 'brain',
      participants: '[]',
      filePath: '/work/discussion.md',
      conclusion: 'done',
      fileContent: 'content',
      error: null,
      startedAt: 100,
      finishedAt: 200,
    });
    await queries.insertDiscussionRound(db, {
      id: 'round-1',
      discussionId: 'disc-1',
      serverId: 'srv-1',
      round: 1,
      speakerRole: 'brain',
      speakerAgent: 'codex-sdk',
      speakerModel: 'gpt-5.4',
      response: 'hello',
    });
    await queries.getDiscussionRounds(db, 'disc-1', 'srv-1');
    const commentSnapshot = {
      target: { kind: 'server' as const, serverId: 'srv-1' },
      effectiveRole: 'viewer' as const,
      historyCutoffAt: 100,
      nextCoverageRecheckAt: null,
      coveringShareIds: ['share-1'],
      primaryShareId: 'share-1',
      authorizedAt: 200,
    };
    db.queryOne.mockResolvedValueOnce({ id: 'comment-1', server_id: 'srv-1' });
    await queries.insertDiscussionComment(db, {
      id: 'comment-1',
      serverId: 'srv-1',
      threadId: 'disc-1',
      scope: { kind: 'server', serverId: 'srv-1' },
      createdByUserId: 'user-1',
      actorEnvelope: {
        actorUserId: 'user-1',
        actorDisplayName: 'User One',
        snapshot: commentSnapshot,
        primaryShareId: 'share-1',
        effectiveActorRole: 'viewer',
        actionId: 'action-1',
        origin: 'shared-server',
        authorizedAt: 200,
      },
      authorizationSnapshot: commentSnapshot,
      body: 'comment',
      createdAt: 300,
    });
    await queries.getDiscussionCommentsByThread(db, 'srv-1', 'disc-1');

    const run: queries.DbOrchestrationRun = {
      id: 'run-1',
      discussion_id: 'disc-1',
      server_id: 'srv-1',
      main_session: 'deck_alpha_brain',
      initiator_session: 'deck_alpha_brain',
      current_target_session: 'deck_alpha_worker',
      final_return_session: 'deck_alpha_brain',
      remaining_targets: '[]',
      mode_key: 'review',
      status: 'running',
      request_message_id: 'req-1',
      callback_message_id: null,
      context_ref: '{}',
      timeout_ms: 1000,
      result_summary: null,
      error: null,
      progress_snapshot: '{}',
      created_at: '2026-05-11T00:00:00Z',
      updated_at: '2026-05-11T00:00:01Z',
      completed_at: null,
    };
    await queries.upsertOrchestrationRun(db, run);
    await queries.getOrchestrationRunsByDiscussion(db, 'disc-1', 'srv-1');
    await queries.getOrchestrationRunById(db, 'run-1', 'srv-1');
    await queries.getActiveOrchestrationRuns(db, 'srv-1');
    await queries.getRecentOrchestrationRuns(db, 'srv-1', 5);
    await queries.getShareScopedOrchestrationRunsByDiscussion(db, 'disc-1', 'srv-1');
    await queries.getShareScopedOrchestrationRunById(db, 'run-1', 'srv-1');
    await queries.getShareScopedRecentOrchestrationRuns(db, 'srv-1', 5);
    await queries.writeAuditLog(db, 'audit-1', 'user-1', 'srv-1', 'server.rename', { ok: true }, '127.0.0.1');

    expect(db.execute).toHaveBeenCalled();
    expect(db.query).toHaveBeenCalled();
    expect(db.queryOne).toHaveBeenCalled();
  });

  it('parses JSON-backed query values and session text cache rows', async () => {
    const db = makeDb();

    db.queryOne.mockResolvedValueOnce({
      shared_context_runtime_config: JSON.stringify({
        primaryContextBackend: 'openai',
        primaryContextModel: 'gpt-5.4',
        primaryContextPreset: 'balanced',
        backupContextBackend: 'openai',
        backupContextModel: 'gpt-5.4-mini',
        backupContextPreset: 'cheap',
        memoryRecallMinScore: 0.72,
        memoryScoringWeights: { similarity: 0.5, recency: 0.3, frequency: 0.1, project: 0.1 },
        enablePersonalMemorySync: true,
      }),
    });
    expect(await queries.getServerSharedContextRuntimeConfig(db, 'srv-1')).toMatchObject({
      modelSelectionMode: 'manual',
      primaryContextModel: 'gpt-5.4',
      backupContextModel: 'gpt-5.4-mini',
      enablePersonalMemorySync: true,
    });

    db.queryOne.mockResolvedValueOnce({
      shared_context_runtime_config: JSON.stringify({
        modelSelectionMode: 'auto',
        primaryContextBackend: 'codex-sdk',
        primaryContextModel: 'gpt-6-luna',
      }),
    });
    expect(await queries.getServerSharedContextRuntimeConfig(db, 'srv-1')).toMatchObject({
      modelSelectionMode: 'auto',
      primaryContextBackend: 'codex-sdk',
      primaryContextModel: 'gpt-6-luna',
    });

    db.queryOne.mockResolvedValueOnce({ shared_context_runtime_config: { primaryContextModel: '  ' } });
    expect(await queries.getServerSharedContextRuntimeConfig(db, 'srv-1')).toBeNull();

    db.queryOne.mockResolvedValueOnce({ connected_providers: '{"codex-sdk":true}' });
    expect(await queries.getProviderStatus(db, 'srv-1')).toEqual({ 'codex-sdk': true });
    db.queryOne.mockResolvedValueOnce({ provider_remote_sessions: { 'codex-sdk': [{ id: 'remote-1' }] } });
    expect(await queries.getProviderRemoteSessions(db, 'srv-1')).toEqual({ 'codex-sdk': [{ id: 'remote-1' }] });

    db.queryOne.mockResolvedValueOnce({ data: '{"history":["h"],"commands":[],"phrases":[]}' });
    expect(await queries.getQuickData(db, 'user-1')).toMatchObject({ history: ['h'] });
    db.queryOne.mockResolvedValueOnce({ data: '{not json' });
    expect(await queries.getQuickData(db, 'user-1')).toEqual({ history: [], sessionHistory: {}, commands: [], phrases: [] });

    db.queryOne.mockResolvedValueOnce({
      events: JSON.stringify([{ eventId: 'evt-1', ts: 1, type: 'user.message', text: ' prompt ' }]),
    });
    expect(await queries.getSessionTextTailCache(db, 'srv-1', 'deck_alpha_brain')).toEqual([
      { eventId: 'evt-1', ts: 1, type: 'user.message', text: 'prompt' },
    ]);

    await queries.replaceSessionTextTailCache(db, 'srv-1', 'deck_alpha_brain', [
      { eventId: 'evt-2', ts: 2, type: 'assistant.text', text: 'answer' },
    ]);

    db.execute.mockClear();
    db.queryOne.mockClear();
    await queries.upsertSessionTextTailCacheEvent(db, 'srv-1', {
      sessionId: 'deck_alpha_brain',
      eventId: 'evt-3',
      ts: 3,
      type: 'assistant.text',
      payload: { text: 'final answer' },
    });
    await queries.upsertSessionTextTailCacheEvent(db, 'srv-1', {
      sessionId: 'deck_alpha_brain',
      eventId: 'evt-ignored',
      ts: 4,
      type: 'assistant.text',
      payload: { text: 'partial', streaming: true },
    });

    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(db.execute).toHaveBeenCalledTimes(1);
    const [upsertSql, upsertParams] = db.execute.mock.calls[0]!;
    expect(upsertSql).toContain('INSERT INTO session_text_tail_cache');
    expect(upsertSql).toContain('ON CONFLICT (server_id, session_name)');
    expect(upsertParams?.[0]).toBe('srv-1');
    expect(upsertParams?.[1]).toBe('deck_alpha_brain');
    expect(JSON.parse(upsertParams?.[2] as string)).toEqual({
      eventId: 'evt-3',
      ts: 3,
      type: 'assistant.text',
      text: 'final answer',
    });
    expect(upsertParams?.[3]).toBe(3);
    expect(upsertParams?.[4]).toBe(queries.SESSION_TEXT_TAIL_CACHE_LIMIT);
    expect(upsertParams?.[5]).toBe(queries.SESSION_TEXT_TAIL_TEXT_MAX_CHARS);
  });

  it('rejects stale conditional quick-data snapshots atomically so delayed puts cannot overwrite committed [B, A] replay', async () => {
    let row: { data: string; updated_at: number } | null = {
      data: JSON.stringify({ history: [], sessionHistory: {}, commands: [], phrases: [] }),
      updated_at: 1000,
    };
    const db = {
      execute: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('UPDATE user_quick_data') && row && row.updated_at === params[3] && row.data === params[4]) {
          row = { data: params[0] as string, updated_at: params[1] as number };
          return { changes: 1 };
        }
        return { changes: 0 };
      }),
      queryOne: vi.fn(async () => row),
      transaction: vi.fn(async (fn: (tx: any) => Promise<unknown>) => fn(db)),
    } as any;

    const initial = await queries.getQuickDataSnapshot(db, 'user-1');
    const replayed = {
      history: ['B', 'A'],
      sessionHistory: { s1: ['B', 'A'] },
      historyTimestamps: { B: 2000, A: 1000 },
      sessionHistoryTimestamps: { s1: { B: 2000, A: 1000 } },
      commands: [],
      phrases: [],
    };
    const replayRes = await queries.upsertQuickDataConditional(db, 'user-1', replayed, initial.version);
    expect(replayRes.ok).toBe(true);

    const staleTabB = {
      history: ['B'],
      sessionHistory: { s1: ['B'] },
      historyTimestamps: { B: 2000 },
      sessionHistoryTimestamps: { s1: { B: 2000 } },
      commands: [],
      phrases: [],
    };
    const delayedRes = await queries.upsertQuickDataConditional(db, 'user-1', staleTabB, initial.version);
    expect(delayedRes).toEqual({
      ok: false,
      current: {
        data: replayed,
        version: (replayRes as { ok: true; version: string }).version,
      },
    });
    expect(await queries.getQuickData(db, 'user-1')).toEqual(replayed);
  });

  it('returns commit-time monotonic transportConfigVersion via RETURNING updated_at for session, CAS, and sub-session writes', async () => {
    const db = makeDb();
    let seq = 1_000;
    db.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('RETURNING updated_at')) {
        seq += 1;
        return { updated_at: seq };
      }
      return null;
    });

    const mainRes = await queries.updateSession(db, 'srv-1', 'deck_alpha_brain', {
      transport_config: { supervision: { mode: 'supervised_audit' } },
    });
    expect(mainRes).toEqual({ updated: true, transportConfigVersion: 1_001 });
    expect(db.queryOne.mock.calls.at(-1)?.[0]).toContain('GREATEST(COALESCE(updated_at, 0) + 1');
    expect(db.queryOne.mock.calls.at(-1)?.[0]).toContain('RETURNING updated_at');

    const casRes = await queries.updateSessionTransportConfigCas(
      db,
      'srv-1',
      'deck_alpha_brain',
      1_001,
      { supervision: { mode: 'supervised_audit' } },
      { supervision: { mode: 'off' } },
    );
    expect(casRes).toEqual({ updated: true, transportConfigVersion: 1_002 });
    expect(db.queryOne.mock.calls.at(-1)?.[0]).toContain('GREATEST(COALESCE(updated_at, 0) + 1');
    expect(db.queryOne.mock.calls.at(-1)?.[0]).toContain('RETURNING updated_at');

    const subRes = await queries.updateSubSession(db, 'sub-1', 'srv-1', {
      transport_config: { supervision: { mode: 'off' } },
    });
    expect(subRes).toEqual({ updated: true, transportConfigVersion: 1_003 });
    expect(db.queryOne.mock.calls.at(-1)?.[0]).toContain('GREATEST(COALESCE(updated_at, 0) + 1');
    expect(db.queryOne.mock.calls.at(-1)?.[0]).toContain('RETURNING updated_at');
  });

  it('keeps sub-session updated_at monotonic when reorderSubSessions runs in the same millisecond between config updates', async () => {
    const db = makeDb();
    let persistedVersion = 1_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      db.queryOne.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE sub_sessions') && sql.includes('RETURNING updated_at')) {
          const candidateNow = Number(params?.[1] ?? 0);
          persistedVersion = Math.max(persistedVersion + 1, candidateNow);
          return { updated_at: persistedVersion };
        }
        return null;
      });
      db.execute.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('UPDATE sub_sessions SET sort_order = $1, updated_at = GREATEST')) {
          const candidateNow = Number(params?.[1] ?? 0);
          persistedVersion = Math.max(persistedVersion + 1, candidateNow);
          return { changes: 1 };
        }
        if (sql.includes('UPDATE sub_sessions SET sort_order = $1, updated_at = $2')) {
          persistedVersion = Number(params?.[1] ?? 0);
          return { changes: 1 };
        }
        return { changes: 1 };
      });

      const firstWrite = await queries.updateSubSession(db, 'sub-1', 'srv-1', {
        transport_config: { mode: 'first' },
      });
      expect(firstWrite).toEqual({ updated: true, transportConfigVersion: 1_001 });

      await queries.reorderSubSessions(db, 'srv-1', ['sub-1']);
      expect(db.execute.mock.calls.at(-1)?.[0]).toContain('GREATEST(COALESCE(updated_at, 0) + 1');
      expect(persistedVersion).toBeGreaterThanOrEqual(1_002);

      const secondWrite = await queries.updateSubSession(db, 'sub-1', 'srv-1', {
        transport_config: { mode: 'second' },
      });
      expect(secondWrite.updated).toBe(true);
      expect(secondWrite.transportConfigVersion).toBeGreaterThan(firstWrite.transportConfigVersion!);
      expect(secondWrite.transportConfigVersion).toBe(1_003);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('never overwrites existing sub_sessions.transport_config on sync conflict and surfaces RETURNING authority cleanly', async () => {
    const db = makeDb();

    await queries.createSubSession(
      db,
      'sub-sync-1',
      'srv-1',
      'qwen',
      null,
      '/proj',
      'Worker',
      null,
      null,
      'deck_proj_brain',
      'transport',
      'qwen',
      null,
      null,
      null,
      null,
      null,
      null,
      { customFlag: 'stale-A' },
    );
    const firstCallSql = String(db.queryOne.mock.calls.at(-1)?.[0] ?? '');
    expect(firstCallSql).toContain('transport_config = sub_sessions.transport_config');
    expect(firstCallSql).toContain('RETURNING *');
    expect(firstCallSql).not.toContain('$22');

    // Even when a caller tries passing older/newer timestamps via sync, ON CONFLICT preserves sub_sessions.transport_config unconditionally.
    db.queryOne.mockResolvedValueOnce({
      id: 'sub-sync-1',
      server_id: 'srv-1',
      transport_config: { customFlag: 'persisted-B' },
      updated_at: 2_000,
    });
    const res = await queries.upsertSubSessionWithResult(
      db,
      'sub-sync-1',
      'srv-1',
      'qwen',
      null,
      '/proj',
      'Worker',
      null,
      null,
      'deck_proj_brain',
      'transport',
      'qwen',
      null,
      null,
      null,
      null,
      null,
      null,
      { customFlag: 'uninvited-C' },
      null,
    );
    const secondCallSql = String(db.queryOne.mock.calls.at(-1)?.[0] ?? '');
    expect(secondCallSql).toContain('transport_config = sub_sessions.transport_config');
    expect(secondCallSql).not.toContain('$22');
    expect(res.confirmedTransport).toEqual({
      transportConfig: { customFlag: 'persisted-B' },
      transportConfigVersion: 2_000,
      quotaUpdatedAt: null,
      quotaEmpty: true,
      switchedOrReopened: false,
    });

    // When RETURNING returns null (row missing or unreturned), confirmedTransport stays null rather than fabricating from input.
    db.queryOne.mockResolvedValueOnce(null);
    const unconfirmed = await queries.upsertSubSessionWithResult(
      db,
      'sub-sync-missing',
      'srv-1',
      'qwen',
      null,
      '/proj',
      'Worker',
      null,
      null,
      'deck_proj_brain',
      'transport',
      'qwen',
      null,
      null,
      null,
      null,
      null,
      null,
      { customFlag: 'raw-unconfirmed' },
      null,
    );
    expect(unconfirmed.confirmedTransport).toBeNull();

    // Batch upsert uses RETURNING id, transport_config, updated_at and never accepts a version override column.
    db.query.mockResolvedValueOnce([
      { id: 'batch-1', transport_config: { customFlag: 'persisted-batch-B' }, updated_at: 3_000 },
    ]);
    const confirmedMap = await queries.createSubSessionsBatch(db, [
      {
        id: 'batch-1',
        serverId: 'srv-1',
        type: 'qwen',
        shellBin: null,
        cwd: '/proj',
        label: 'Batch 1',
        ccSessionId: null,
        transportConfig: { customFlag: 'stale-A' },
      },
      {
        id: 'batch-unreturned',
        serverId: 'srv-1',
        type: 'qwen',
        shellBin: null,
        cwd: '/proj',
        label: 'Batch Unreturned',
        ccSessionId: null,
        transportConfig: { customFlag: 'raw-unconfirmed' },
      },
    ]);
    const batchSql = String(db.query.mock.calls.at(-1)?.[0] ?? '');
    expect(batchSql).toContain('transport_config = sub_sessions.transport_config');
    expect(batchSql).toContain('RETURNING id, transport_config, updated_at');
    expect(batchSql).not.toContain('batch_input');
    expect(confirmedMap.get('batch-1')).toEqual({
      transportConfig: { customFlag: 'persisted-batch-B' },
      transportConfigVersion: 3_000,
      quotaUpdatedAt: null,
      quotaEmpty: true,
      switchedOrReopened: false,
    });
    expect(confirmedMap.has('batch-unreturned')).toBe(false);
  });
});
