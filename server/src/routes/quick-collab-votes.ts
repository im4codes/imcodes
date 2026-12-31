import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import { authenticateDaemonServer, daemonAuthFailure } from '../security/daemon-auth.js';
import { resolveCollabCallerContext } from '../security/collab-access.js';
import { SERVER_ID_HEADER } from '../../../shared/http-header-names.js';
import { SHARED_MACHINE_AUTHORITY_HEADER } from '../../../shared/shared-machine-authority.js';
import {
  QUICK_COLLAB_ERRORS,
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_MESSAGE_STATUS,
  QUICK_COLLAB_NOTIFY_KINDS,
  QUICK_COLLAB_TARGET_KINDS,
  isQuickCollabSubSessionKey,
} from '../../../shared/quick-collab-agents.js';
import {
  QUICK_COLLAB_VOTE_ERRORS,
  QUICK_COLLAB_VOTE_STATUS,
  QUICK_COLLAB_VOTE_WS_MSG,
  computeQuickCollabVoteTally,
  formatQuickCollabVotePrompt,
  formatQuickCollabVoteSummary,
  normalizeQuickCollabVoteVisibility,
  quickCollabVoteOwnerKey,
  quickCollabVoteVoterKey,
  quickCollabVoteWakeupBatchId,
  redactQuickCollabVoteForBlindViewer,
  validateQuickCollabVoteCreateInput,
  validateQuickCollabVoteReason,
  type QuickCollabVoteBallot,
  type QuickCollabVoteRecord,
  type QuickCollabVoteStatus,
  type QuickCollabVoteUpdatedFrame,
  type QuickCollabVoteVisibility,
  type QuickCollabVoteVoter,
} from '../../../shared/quick-collab-votes.js';
import logger from '../util/logger.js';
import {
  authorizeQuickCollabSession,
  deliverQuickCollabMessageOnPod,
  ensureActiveQuickCollabThread,
  executeQuickCollabSendBatch,
  getQuickCollabRuntimeDeps,
  resolveMcpQuickCollabCaller,
  setQuickCollabVoteNotifyHandler,
} from './quick-collab.js';

interface QuickCollabVoteRow {
  id: string;
  thread_id: string | null;
  user_id: string;
  host_server_id: string;
  host_session_key: string;
  question: string;
  options_json: string;
  eligible_voters_json: string;
  ballots_json: string;
  status: QuickCollabVoteStatus;
  visibility?: QuickCollabVoteVisibility | string | null;
  winner_index: number | null;
  version?: number | string | null;
  created_at: number | string;
  closed_at: number | string | null;
}

type VoteCaller =
  | {
      mode: 'daemon';
      serverId: string;
      userId: string;
      sessionKey: string;
      parentSession: string | null;
      now: number;
    }
  | {
      mode: 'web';
      userId: string;
      now: number;
    };

function toNum(value: number | string | null | undefined): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function safeJsonArray<T>(raw: string | null | undefined): T[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function rowToVoteRecord(row: QuickCollabVoteRow): QuickCollabVoteRecord {
  const options = safeJsonArray<string>(row.options_json);
  const eligibleVoters = safeJsonArray<QuickCollabVoteVoter>(row.eligible_voters_json);
  const ballots = safeJsonArray<QuickCollabVoteBallot>(row.ballots_json);
  const status: QuickCollabVoteStatus = row.status === QUICK_COLLAB_VOTE_STATUS.CLOSED
    ? QUICK_COLLAB_VOTE_STATUS.CLOSED
    : QUICK_COLLAB_VOTE_STATUS.OPEN;
  const visibility = normalizeQuickCollabVoteVisibility(row.visibility);
  const tally = computeQuickCollabVoteTally(options, ballots, eligibleVoters, status);
  const rawVersion = row.version === null || row.version === undefined ? 1 : toNum(row.version);
  return {
    id: row.id,
    threadId: row.thread_id,
    hostServerId: row.host_server_id,
    hostSessionKey: row.host_session_key,
    question: row.question,
    options,
    eligibleVoters,
    ballots,
    status,
    visibility,
    winnerIndex: row.winner_index === null || row.winner_index === undefined ? tally.winnerIndex : toNum(row.winner_index),
    version: rawVersion > 0 ? Math.floor(rawVersion) : 1,
    createdAt: toNum(row.created_at),
    closedAt: row.closed_at === null || row.closed_at === undefined ? null : toNum(row.closed_at),
    tally,
  };
}

/**
 * Authorize daemon callers (including participant sub-sessions whose parentSession
 * matches the delegated authoritativeRootSession) while keeping the actual
 * session key for voter / host matching.
 */
async function resolveVoteCaller(
  c: Context<{ Bindings: Env; Variables: { userId: string } }>,
  requestedSessionKey?: string,
): Promise<{ ok: true; caller: VoteCaller } | { ok: false; response: Response }> {
  const deps = getQuickCollabRuntimeDeps();
  const hasDaemonHeader = Boolean(c.req.header(SERVER_ID_HEADER)?.trim());
  if (hasDaemonHeader) {
    const authResult = await authenticateDaemonServer(c as never, null);
    if (!authResult.ok) return { ok: false, response: daemonAuthFailure(c as never, authResult) };
    const now = deps.now();
    const resolved = await resolveCollabCallerContext(c.env.DB, {
      sourceServerId: authResult.auth.serverId,
      authUserId: authResult.auth.userId,
      authorityToken: c.req.header(SHARED_MACHINE_AUTHORITY_HEADER),
      signingKey: c.env.JWT_SIGNING_KEY,
      now,
    });
    if (!resolved.ok) {
      return {
        ok: false,
        response: c.json({ error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN, message: resolved.message }, resolved.status),
      };
    }
    const candidateKey = (requestedSessionKey ?? '').trim();
    if (!candidateKey || candidateKey.length > QUICK_COLLAB_LIMITS.MAX_SESSION_KEY_CHARS) {
      return {
        ok: false,
        response: c.json({ error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST, message: 'sessionKey is required' }, 400),
      };
    }
    let parentSession: string | null = null;
    if (resolved.authorityKind === 'participant' && resolved.authoritativeRootSession) {
      if (candidateKey !== resolved.authoritativeRootSession) {
        const sessionAuth = await authorizeQuickCollabSession(
          c.env.DB,
          resolved.actingUserId,
          authResult.auth.serverId,
          candidateKey,
          now,
        );
        if (!sessionAuth.ok || sessionAuth.info.parentSession !== resolved.authoritativeRootSession) {
          return {
            ok: false,
            response: c.json(
              { error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN, message: 'Cannot act on behalf of another session' },
              403,
            ),
          };
        }
        parentSession = sessionAuth.info.parentSession;
      }
    }
    return {
      ok: true,
      caller: {
        mode: 'daemon',
        serverId: authResult.auth.serverId,
        userId: resolved.actingUserId,
        sessionKey: candidateKey,
        parentSession,
        now,
      },
    };
  }

  let webAuthed = false;
  const middlewareRes = await requireAuth()(c as never, async () => {
    webAuthed = true;
  });
  if (!webAuthed) {
    return {
      ok: false,
      response: middlewareRes ?? c.json({ error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN }, 401),
    };
  }
  const userId = c.get('userId');
  if (!userId) {
    return { ok: false, response: c.json({ error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN }, 401) };
  }
  return { ok: true, caller: { mode: 'web', userId, now: deps.now() } };
}

function sendVoteFrameLocal(vote: QuickCollabVoteRecord): boolean {
  const deps = getQuickCollabRuntimeDeps();
  const bridge = deps.getBridge(vote.hostServerId);
  const frame: QuickCollabVoteUpdatedFrame = {
    type: QUICK_COLLAB_VOTE_WS_MSG,
    vote,
  };
  bridge.tryBroadcastToBrowsers(frame as unknown as Record<string, unknown>);
  return bridge.trySendQuickCollabFrame(frame as unknown as Record<string, unknown>);
}

export async function deliverQuickCollabVoteUpdatedOnPod(
  db: Database,
  voteId: string,
  hostServerId: string,
): Promise<boolean> {
  const row = await db.queryOne<QuickCollabVoteRow>(
    `SELECT *
       FROM quick_collab_votes
      WHERE id = $1
        AND host_server_id = $2
      LIMIT 1`,
    [voteId, hostServerId],
  );
  if (!row) return false;
  return sendVoteFrameLocal(rowToVoteRecord(row));
}

async function broadcastQuickCollabVoteUpdated(
  db: Database,
  vote: QuickCollabVoteRecord,
): Promise<void> {
  const deps = getQuickCollabRuntimeDeps();
  sendVoteFrameLocal(vote);
  await deps.publishNotify(db, {
    kind: QUICK_COLLAB_NOTIFY_KINDS.VOTE_UPDATED,
    messageId: `qcv_upd_${randomUUID()}`,
    serverId: vote.hostServerId,
    hostSessionKey: vote.hostSessionKey,
    voteId: vote.id,
    ...(vote.threadId ? { threadId: vote.threadId } : {}),
  }).catch(() => false);
}

type VoteRecordWithOwner = QuickCollabVoteRecord & { userIdRef: string };

function withOwnerRef(row: QuickCollabVoteRow): VoteRecordWithOwner {
  return { ...rowToVoteRecord(row), userIdRef: row.user_id };
}

async function insertVoteHostWakeupTx(
  tx: Pick<Database, 'queryOne'>,
  vote: VoteRecordWithOwner,
  now: number,
  options?: { closedByOwner?: boolean },
): Promise<string | null> {
  const messageId = `qcm_${randomUUID()}`;
  const batchId = quickCollabVoteWakeupBatchId(vote.id);
  const body = formatQuickCollabVoteSummary(vote, options);
  const hostServer = await tx.queryOne<{ name: string }>(
    'SELECT name FROM servers WHERE id = $1 LIMIT 1',
    [vote.hostServerId],
  );
  const inserted = await tx.queryOne<{ id: string }>(
    `INSERT INTO quick_collab_messages (
       id, correlation_id, thread_id, batch_id, wake_host_on_reply, turn_seq, user_id,
       origin_server_id, origin_server_name, origin_session_key, origin_alias,
       target_server_id, target_session_key, target_kind, target_alias,
       body, status, hop_count, expires_at, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, FALSE, 1, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1, $16, $17, $17)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      messageId,
      `vote:${vote.id}`,
      vote.threadId,
      batchId,
      vote.userIdRef,
      vote.hostServerId,
      hostServer?.name ?? vote.hostServerId,
      vote.hostSessionKey,
      'quick-collab-vote',
      vote.hostServerId,
      vote.hostSessionKey,
      isQuickCollabSubSessionKey(vote.hostSessionKey)
        ? QUICK_COLLAB_TARGET_KINDS.SUB
        : QUICK_COLLAB_TARGET_KINDS.MAIN,
      vote.hostSessionKey,
      body,
      QUICK_COLLAB_MESSAGE_STATUS.PENDING,
      now + QUICK_COLLAB_LIMITS.OFFLINE_TTL_MS,
      now,
    ],
  );
  return inserted?.id ?? null;
}

async function deliverVoteWakeup(
  db: Database,
  messageId: string | null,
  hostServerId: string,
  now: number,
): Promise<void> {
  if (!messageId) return;
  const deps = getQuickCollabRuntimeDeps();
  const delivered = await deliverQuickCollabMessageOnPod(db, messageId, hostServerId, now).catch((err) => {
    logger.warn({ err, messageId, hostServerId }, 'Failed to deliver quick-collab vote wakeup locally');
    return false;
  });
  if (!delivered) {
    await deps.publishNotify(db, {
      kind: QUICK_COLLAB_NOTIFY_KINDS.DELIVER,
      messageId,
      serverId: hostServerId,
    }).catch(() => false);
  }
}

setQuickCollabVoteNotifyHandler(async (db, voteId, serverId) => {
  await deliverQuickCollabVoteUpdatedOnPod(db, voteId, serverId);
});

export const quickCollabVoteRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();

quickCollabVoteRoutes.post('/create', async (c) => {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const isDaemon = Boolean(c.req.header(SERVER_ID_HEADER)?.trim());
  const now = getQuickCollabRuntimeDeps().now();

  let userId: string;
  let hostServerId: string;
  let hostSessionKey: string;

  if (isDaemon) {
    const requestedHost = typeof body?.hostSessionKey === 'string'
      ? body.hostSessionKey
      : (typeof body?.sessionKey === 'string' ? body.sessionKey : '');
    const resolved = await resolveMcpQuickCollabCaller(c as never, requestedHost);
    if (!resolved.ok) return resolved.response;
    userId = resolved.actingUserId;
    hostServerId = resolved.serverId;
    hostSessionKey = resolved.hostSessionKey;
  } else {
    const authRes = await resolveVoteCaller(c);
    if (!authRes.ok) return authRes.response;
    userId = authRes.caller.userId;
    hostServerId = typeof body?.hostServerId === 'string' ? body.hostServerId.trim() : '';
    hostSessionKey = typeof body?.hostSessionKey === 'string' ? body.hostSessionKey.trim() : '';
    const hostAuth = await authorizeQuickCollabSession(c.env.DB, userId, hostServerId, hostSessionKey, now, {
      allowMissingHost: true,
    });
    if (!hostAuth.ok) return c.json({ error: hostAuth.error, message: hostAuth.message }, hostAuth.status);
  }

  const validated = validateQuickCollabVoteCreateInput({
    question: body?.question,
    options: body?.options,
    visibility: body?.visibility,
  });
  if (!validated.ok) {
    return c.json({ error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST, message: validated.message }, 400);
  }
  if (body?.includeHost !== undefined && typeof body.includeHost !== 'boolean') {
    return c.json({ error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST, message: 'includeHost must be a boolean' }, 400);
  }
  const includeHost = body?.includeHost === true;
  const { question, options, visibility } = validated;

  const requestedThreadId = typeof body?.threadId === 'string' && body.threadId.trim()
    ? body.threadId.trim()
    : undefined;
  const threadRes = await ensureActiveQuickCollabThread(
    c.env.DB,
    userId,
    hostServerId,
    hostSessionKey,
    requestedThreadId,
    now,
  );
  if (!threadRes.ok) return c.json({ error: threadRes.error, message: threadRes.message }, threadRes.status);

  const voteId = `qcv_${randomUUID()}`;
  const promptBody = formatQuickCollabVotePrompt({ voteId, question, options, visibility });
  let insertedVoteRow: QuickCollabVoteRow | null = null;

  // Reuse executeQuickCollabSendBatch({ all: true }) so active-member filtering,
  // authorization, thread FOR UPDATE lock, vote insertion, and prompt message inserts
  // happen atomically against the exact same active member snapshot.
  const sendRes = await executeQuickCollabSendBatch(c.env.DB, {
    userId,
    hostServerId,
    hostSessionKey,
    messageBody: promptBody,
    all: true,
    wakeHostOnReply: false,
    requestedThreadId: threadRes.thread.thread_id,
    now,
    beforeInsertMessages: async (tx, { threadId, originAlias, targets }) => {
      const seenKeys = new Set<string>();
      const eligibleVoters: QuickCollabVoteVoter[] = [];
      for (const t of targets) {
        const voterKey = quickCollabVoteVoterKey(t.serverId, t.sessionKey);
        if (seenKeys.has(voterKey)) continue;
        seenKeys.add(voterKey);
        eligibleVoters.push({
          voterKey,
          serverId: t.serverId,
          sessionKey: t.sessionKey,
          alias: t.alias,
          isHuman: false,
        });
      }
      if (includeHost) {
        const hostVoterKey = quickCollabVoteVoterKey(hostServerId, hostSessionKey);
        if (!seenKeys.has(hostVoterKey)) {
          seenKeys.add(hostVoterKey);
          eligibleVoters.push({
            voterKey: hostVoterKey,
            serverId: hostServerId,
            sessionKey: hostSessionKey,
            alias: originAlias || hostSessionKey,
            isHuman: false,
          });
        }
      }
      insertedVoteRow = await tx.queryOne<QuickCollabVoteRow>(
        `INSERT INTO quick_collab_votes (
           id, thread_id, user_id, host_server_id, host_session_key,
           question, options_json, eligible_voters_json, ballots_json,
           status, winner_index, version, created_at, closed_at, visibility
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '[]', $9, NULL, 1, $10, NULL, $11)
         RETURNING *`,
        [
          voteId,
          threadId,
          userId,
          hostServerId,
          hostSessionKey,
          question,
          JSON.stringify(options),
          JSON.stringify(eligibleVoters),
          QUICK_COLLAB_VOTE_STATUS.OPEN,
          now,
          visibility,
        ],
      );
      if (!insertedVoteRow) {
        throw new Error('Failed to insert quick-collab vote row');
      }
    },
  });

  if (!sendRes.ok) {
    if (sendRes.error === QUICK_COLLAB_ERRORS.TARGET_NOT_FOUND) {
      return c.json({
        error: QUICK_COLLAB_VOTE_ERRORS.NO_ELIGIBLE_VOTERS,
        message: 'No active group members configured in this window',
      }, 400);
    }
    return c.json({ error: sendRes.error, message: sendRes.message }, sendRes.status);
  }
  if (!insertedVoteRow) {
    return c.json({ error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST, message: 'Vote creation failed' }, 500);
  }

  // Re-read the persisted vote row after prompt dispatch so concurrent fast ballots
  // are never overwritten by an older v1 frame.
  const latestRow = await c.env.DB.queryOne<QuickCollabVoteRow>(
    'SELECT * FROM quick_collab_votes WHERE id = $1 LIMIT 1',
    [voteId],
  );
  const vote = rowToVoteRecord(latestRow ?? insertedVoteRow);
  await broadcastQuickCollabVoteUpdated(c.env.DB, vote);
  const responseVote = isDaemon && vote.status === QUICK_COLLAB_VOTE_STATUS.OPEN
    ? redactQuickCollabVoteForBlindViewer(vote, quickCollabVoteVoterKey(hostServerId, hostSessionKey))
    : vote;
  return c.json({ vote: responseVote }, 201);
});

quickCollabVoteRoutes.get('/:id', async (c) => {
  const voteId = c.req.param('id')?.trim() ?? '';
  const callerSessionKey = c.req.query('sessionKey') ?? c.req.query('hostSessionKey') ?? undefined;
  const authRes = await resolveVoteCaller(c, callerSessionKey);
  if (!authRes.ok) return authRes.response;

  const row = await c.env.DB.queryOne<QuickCollabVoteRow>(
    'SELECT * FROM quick_collab_votes WHERE id = $1 LIMIT 1',
    [voteId],
  );
  if (!row) return c.json({ error: QUICK_COLLAB_VOTE_ERRORS.NOT_FOUND }, 404);
  if (row.user_id !== authRes.caller.userId) {
    return c.json({ error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN }, 403);
  }
  const vote = rowToVoteRecord(row);
  if (authRes.caller.mode === 'daemon') {
    const key = quickCollabVoteVoterKey(authRes.caller.serverId, authRes.caller.sessionKey);
    const isHost = authRes.caller.serverId === vote.hostServerId && authRes.caller.sessionKey === vote.hostSessionKey;
    const isEligible = vote.eligibleVoters.some((v) => v.voterKey === key);
    if (!isHost && !isEligible) {
      return c.json({ error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN }, 403);
    }
    if (vote.status === QUICK_COLLAB_VOTE_STATUS.OPEN) {
      return c.json({ vote: redactQuickCollabVoteForBlindViewer(vote, key) });
    }
  }
  return c.json({ vote });
});

quickCollabVoteRoutes.post('/:id/cast', async (c) => {
  const voteId = c.req.param('id')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const requestedSessionKey = typeof body?.voterSessionKey === 'string'
    ? body.voterSessionKey
    : (typeof body?.sessionKey === 'string' ? body.sessionKey : (typeof body?.hostSessionKey === 'string' ? body.hostSessionKey : undefined));
  const authRes = await resolveVoteCaller(c, requestedSessionKey);
  if (!authRes.ok) return authRes.response;

  const optionIndex = body?.optionIndex;

  const txResult = await c.env.DB.transaction(async (tx) => {
    const row = await tx.queryOne<QuickCollabVoteRow>(
      'SELECT * FROM quick_collab_votes WHERE id = $1 FOR UPDATE',
      [voteId],
    );
    if (!row) return { ok: false as const, status: 404 as const, error: QUICK_COLLAB_VOTE_ERRORS.NOT_FOUND };
    if (row.user_id !== authRes.caller.userId) {
      return { ok: false as const, status: 403 as const, error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN };
    }

    const eligibleVoters = safeJsonArray<QuickCollabVoteVoter>(row.eligible_voters_json);
    let voterKey: string;
    let alias: string;
    let isHuman: boolean;
    if (authRes.caller.mode === 'web') {
      voterKey = quickCollabVoteOwnerKey(authRes.caller.userId);
      alias = 'Owner';
      isHuman = true;
    } else {
      voterKey = quickCollabVoteVoterKey(authRes.caller.serverId, authRes.caller.sessionKey);
      const isHost = authRes.caller.serverId === row.host_server_id && authRes.caller.sessionKey === row.host_session_key;
      const member = eligibleVoters.find((v) => v.voterKey === voterKey);
      // Authorize member/host BEFORE disclosing vote_closed (409), reason (400), or option bounds (400).
      if (!member && !isHost) {
        return { ok: false as const, status: 403 as const, error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN };
      }
      alias = member?.alias ?? authRes.caller.sessionKey;
      isHuman = false;
    }

    if (row.status !== QUICK_COLLAB_VOTE_STATUS.OPEN) {
      return { ok: false as const, status: 409 as const, error: QUICK_COLLAB_VOTE_ERRORS.CLOSED };
    }
    const reasonRes = validateQuickCollabVoteReason(body?.reason, {
      required: authRes.caller.mode === 'daemon',
    });
    if (!reasonRes.ok) {
      return {
        ok: false as const,
        status: 400 as const,
        error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST,
        message: reasonRes.message,
      };
    }
    const reason = reasonRes.reason;
    if (typeof optionIndex !== 'number' || !Number.isInteger(optionIndex)) {
      return { ok: false as const, status: 400 as const, error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST };
    }
    const options = safeJsonArray<string>(row.options_json);
    if (optionIndex < 0 || optionIndex >= options.length) {
      return { ok: false as const, status: 400 as const, error: QUICK_COLLAB_VOTE_ERRORS.INVALID_REQUEST };
    }
    const existingBallots = safeJsonArray<QuickCollabVoteBallot>(row.ballots_json);

    const nextBallot: QuickCollabVoteBallot = {
      voterKey,
      alias,
      optionIndex,
      ...(reason ? { reason } : {}),
      isHuman,
      votedAt: authRes.caller.now,
    };
    const nextBallots = [
      ...existingBallots.filter((b) => b.voterKey !== voterKey),
      nextBallot,
    ];
    const openTally = computeQuickCollabVoteTally(options, nextBallots, eligibleVoters, QUICK_COLLAB_VOTE_STATUS.OPEN);
    const shouldClose = openTally.allEligibleVoted;
    const nextStatus: QuickCollabVoteStatus = shouldClose
      ? QUICK_COLLAB_VOTE_STATUS.CLOSED
      : QUICK_COLLAB_VOTE_STATUS.OPEN;
    const finalTally = shouldClose
      ? computeQuickCollabVoteTally(options, nextBallots, eligibleVoters, nextStatus)
      : openTally;
    const closedAt = shouldClose ? authRes.caller.now : null;

    const updatedRow = await tx.queryOne<QuickCollabVoteRow>(
      `UPDATE quick_collab_votes
          SET ballots_json = $1,
              status = $2,
              winner_index = $3,
              closed_at = $4,
              version = version + 1
        WHERE id = $5
        RETURNING *`,
      [
        JSON.stringify(nextBallots),
        nextStatus,
        shouldClose ? finalTally.winnerIndex : null,
        closedAt,
        voteId,
      ],
    );
    const voteWithOwner = withOwnerRef(updatedRow!);
    const wakeupMessageId = shouldClose
      ? await insertVoteHostWakeupTx(tx, voteWithOwner, authRes.caller.now, { closedByOwner: false })
      : null;
    return {
      ok: true as const,
      vote: rowToVoteRecord(updatedRow!),
      voterKey,
      wakeupMessageId,
    };
  });

  if (!txResult.ok) {
    return c.json({
      error: txResult.error,
      ...('message' in txResult && txResult.message ? { message: txResult.message } : {}),
    }, txResult.status);
  }
  await broadcastQuickCollabVoteUpdated(c.env.DB, txResult.vote);
  await deliverVoteWakeup(c.env.DB, txResult.wakeupMessageId, txResult.vote.hostServerId, authRes.caller.now);
  const responseVote = authRes.caller.mode === 'daemon' && txResult.vote.status === QUICK_COLLAB_VOTE_STATUS.OPEN
    ? redactQuickCollabVoteForBlindViewer(txResult.vote, txResult.voterKey)
    : txResult.vote;
  return c.json({ vote: responseVote });
});

quickCollabVoteRoutes.post('/:id/close', async (c) => {
  const voteId = c.req.param('id')?.trim() ?? '';
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const requestedSessionKey = typeof body?.hostSessionKey === 'string'
    ? body.hostSessionKey
    : (typeof body?.sessionKey === 'string' ? body.sessionKey : undefined);
  const authRes = await resolveVoteCaller(c, requestedSessionKey);
  if (!authRes.ok) return authRes.response;

  const txResult = await c.env.DB.transaction(async (tx) => {
    const row = await tx.queryOne<QuickCollabVoteRow>(
      'SELECT * FROM quick_collab_votes WHERE id = $1 FOR UPDATE',
      [voteId],
    );
    if (!row) return { ok: false as const, status: 404 as const, error: QUICK_COLLAB_VOTE_ERRORS.NOT_FOUND };
    if (row.user_id !== authRes.caller.userId) {
      return { ok: false as const, status: 403 as const, error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN };
    }
    if (authRes.caller.mode === 'daemon') {
      const isHost = authRes.caller.serverId === row.host_server_id && authRes.caller.sessionKey === row.host_session_key;
      if (!isHost) {
        return { ok: false as const, status: 403 as const, error: QUICK_COLLAB_VOTE_ERRORS.FORBIDDEN };
      }
    }
    if (row.status === QUICK_COLLAB_VOTE_STATUS.CLOSED) {
      return { ok: true as const, vote: rowToVoteRecord(row), didClose: false, wakeupMessageId: null };
    }

    const options = safeJsonArray<string>(row.options_json);
    const eligibleVoters = safeJsonArray<QuickCollabVoteVoter>(row.eligible_voters_json);
    const ballots = safeJsonArray<QuickCollabVoteBallot>(row.ballots_json);
    const finalTally = computeQuickCollabVoteTally(options, ballots, eligibleVoters, QUICK_COLLAB_VOTE_STATUS.CLOSED);

    const updatedRow = await tx.queryOne<QuickCollabVoteRow>(
      `UPDATE quick_collab_votes
          SET status = $1,
              winner_index = $2,
              closed_at = $3,
              version = version + 1
        WHERE id = $4
        RETURNING *`,
      [QUICK_COLLAB_VOTE_STATUS.CLOSED, finalTally.winnerIndex, authRes.caller.now, voteId],
    );
    const voteWithOwner = withOwnerRef(updatedRow!);
    const wakeupMessageId = authRes.caller.mode === 'web'
      ? await insertVoteHostWakeupTx(tx, voteWithOwner, authRes.caller.now, { closedByOwner: true })
      : null;
    return {
      ok: true as const,
      vote: rowToVoteRecord(updatedRow!),
      didClose: true,
      wakeupMessageId,
    };
  });

  if (!txResult.ok) {
    return c.json({
      error: txResult.error,
      ...('message' in txResult && txResult.message ? { message: txResult.message } : {}),
    }, txResult.status);
  }
  if (txResult.didClose) {
    await broadcastQuickCollabVoteUpdated(c.env.DB, txResult.vote);
    await deliverVoteWakeup(c.env.DB, txResult.wakeupMessageId, txResult.vote.hostServerId, authRes.caller.now);
  }
  return c.json({ vote: txResult.vote });
});
