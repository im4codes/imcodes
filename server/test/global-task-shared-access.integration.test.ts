import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import {
  GLOBAL_TASK_MODE_MSG,
  type GlobalTaskServerFrame,
} from '../../shared/global-task-mode.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  createServer,
  createUser,
  updateUserStatus,
  upsertDbSession,
} from '../src/db/queries.js';
import {
  getGlobalTaskSummaryForServerTask,
  listGlobalTaskSnapshotWithAccessForUser,
  resolveGlobalTaskAccessDetailsForUser,
  upsertGlobalTaskSummary,
} from '../src/db/global-task-summaries.js';
import { createOrUpdateShare, listActiveSharesForUser, revokeShare } from '../src/db/tab-sharing.js';
import { GlobalTaskHub } from '../src/services/global-task-hub.js';
import { randomHex } from '../src/security/crypto.js';
import logger from '../src/util/logger.js';

class MockClientWs extends EventEmitter {
  readyState = WebSocket.OPEN;
  frames: GlobalTaskServerFrame[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as GlobalTaskServerFrame);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

let db: Database;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterAll(async () => {
  await db.close();
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('Global Task Mode shared participant access & live hub (Real PG18)', () => {
  it('resolves server_shares & session_shares (role=participant) with zero SQL warnings, delivers snapshot + live UPSERT, and enforces ACL boundaries', async () => {
    const tag = randomHex(4);
    const now = Date.now();
    const warnSpy = vi.spyOn(logger, 'warn');

    const ownerId = `gt-owner-${tag}`;
    const srvParticipantId = `gt-srv-part-${tag}`;
    const sessParticipantId = `gt-sess-part-${tag}`;
    const outsiderId = `gt-outsider-${tag}`;
    const disabledOwnerId = `gt-dis-owner-${tag}`;
    const disabledGranteeId = `gt-dis-grantee-${tag}`;

    for (const uid of [ownerId, srvParticipantId, sessParticipantId, outsiderId, disabledOwnerId, disabledGranteeId]) {
      await createUser(db, uid);
    }
    await updateUserStatus(db, disabledOwnerId, 'disabled');
    await updateUserStatus(db, disabledGranteeId, 'disabled');

    const srvFullId = `gt-srv-full-${tag}`;
    const srvSessId = `gt-srv-sess-${tag}`;
    const srvControlledId = `gt-srv-ctrl-${tag}`;
    const srvDisabledOwnerId = `gt-srv-disown-${tag}`;

    await createServer(db, srvFullId, ownerId, 'Partner Device', `hash-full-${tag}`, undefined, NODE_ROLE.FULL);
    await createServer(db, srvSessId, ownerId, 'Project Host', `hash-sess-${tag}`, undefined, NODE_ROLE.FULL);
    await createServer(db, srvControlledId, ownerId, 'Controlled Node', `hash-ctrl-${tag}`, undefined, NODE_ROLE.CONTROLLED);
    await createServer(db, srvDisabledOwnerId, disabledOwnerId, 'Disabled Owner Box', `hash-do-${tag}`, undefined, NODE_ROLE.FULL);

    const brainFull = `deck_${tag}_full_brain`;
    const brainShared = `deck_${tag}_shared_proj`;
    const brainPrivate = `deck_${tag}_priv_proj`;
    const subSession = `deck_sub_${tag}_exec`;

    await upsertDbSession(db, `id-bf-${tag}`, srvFullId, brainFull, 'proj-full', 'brain', 'codex', '/tmp/p1', 'idle', 'Full Brain');
    await upsertDbSession(db, `id-sub-${tag}`, srvFullId, subSession, 'proj-full', 'sub_session', 'codex', '/tmp/p1', 'idle', 'Worker');
    await upsertDbSession(db, `id-bs-${tag}`, srvSessId, brainShared, 'proj-shared', 'brain', 'claude-code', '/tmp/p2', 'idle', 'Shared Proj');
    await upsertDbSession(db, `id-bp-${tag}`, srvSessId, brainPrivate, 'proj-priv', 'brain', 'claude-code', '/tmp/p3', 'idle', 'Private Proj');
    await upsertDbSession(db, `id-bc-${tag}`, srvControlledId, `deck_${tag}_ctrl`, 'ctrl', 'brain', 'codex', '/tmp/p4', 'idle', 'Ctrl');
    await upsertDbSession(db, `id-bd-${tag}`, srvDisabledOwnerId, `deck_${tag}_do`, 'dis', 'brain', 'codex', '/tmp/p5', 'idle', 'Dis');

    const tskFull = `tsk_full_${tag}`;
    const tskSharedDone = `tsk_sh_done_${tag}`;
    const tskSharedOpen = `tsk_sh_open_${tag}`;
    const tskPrivate = `tsk_priv_${tag}`;
    const tskCtrl = `tsk_ctrl_${tag}`;
    const tskDisOwn = `tsk_do_${tag}`;

    await upsertGlobalTaskSummary(db, {
      serverId: srvFullId,
      taskId: tskFull,
      projectName: 'proj-full',
      brainSession: brainFull,
      title: 'Full share active task',
      status: 'working',
      round: 1,
      checklist: { total: 2, implemented: 1, audited: 0 },
      updatedAt: now - 5_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: srvSessId,
      taskId: tskSharedDone,
      projectName: 'proj-shared',
      brainSession: brainShared,
      title: 'Shared project completed task',
      status: 'done',
      round: 1,
      checklist: { total: 1, implemented: 1, audited: 1 },
      startedAt: now - 20_000,
      endedAt: now - 10_000,
      updatedAt: now - 10_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: srvSessId,
      taskId: tskSharedOpen,
      projectName: 'proj-shared',
      brainSession: brainShared,
      title: 'Shared project active task',
      status: 'in_audit',
      round: 2,
      checklist: { total: 3, implemented: 2, audited: 1 },
      updatedAt: now - 2_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: srvSessId,
      taskId: tskPrivate,
      projectName: 'proj-priv',
      brainSession: brainPrivate,
      title: 'Private sibling task must stay hidden',
      status: 'working',
      round: 1,
      updatedAt: now - 1_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: srvControlledId,
      taskId: tskCtrl,
      projectName: 'ctrl',
      brainSession: `deck_${tag}_ctrl`,
      title: 'Controlled node task must stay hidden',
      status: 'working',
      round: 1,
      updatedAt: now - 1_000,
    });
    await upsertGlobalTaskSummary(db, {
      serverId: srvDisabledOwnerId,
      taskId: tskDisOwn,
      projectName: 'dis',
      brainSession: `deck_${tag}_do`,
      title: 'Disabled owner task must stay hidden',
      status: 'working',
      round: 1,
      updatedAt: now - 1_000,
    });

    // Seed real PG18 server_shares & session_shares, plus expired, revoked, controlled, and disabled-owner rows
    await createOrUpdateShare(db, {
      id: `sh-full-${tag}`,
      target: { kind: 'server', serverId: srvFullId },
      targetUserId: srvParticipantId,
      role: 'participant',
      createdBy: ownerId,
      now,
    });
    const expiredShare = await createOrUpdateShare(db, {
      id: `sh-exp-${tag}`,
      target: { kind: 'server', serverId: srvFullId },
      targetUserId: outsiderId,
      role: 'participant',
      createdBy: ownerId,
      expiresAt: now - 1_000,
      now: now - 10_000,
    });
    expect(expiredShare.id).toBe(`sh-exp-${tag}`);
    const revokedShare = await createOrUpdateShare(db, {
      id: `sh-rev-${tag}`,
      target: { kind: 'server', serverId: srvSessId },
      targetUserId: outsiderId,
      role: 'participant',
      createdBy: ownerId,
      now,
    });
    await revokeShare(db, { shareId: revokedShare.id, serverId: srvSessId, now: now + 1 });

    await createOrUpdateShare(db, {
      id: `sh-sess-${tag}`,
      target: { kind: 'main', serverId: srvSessId, sessionName: brainShared },
      targetUserId: sessParticipantId,
      role: 'participant',
      createdBy: ownerId,
      now,
    });
    await createOrUpdateShare(db, {
      id: `sh-ctrl-${tag}`,
      target: { kind: 'server', serverId: srvControlledId },
      targetUserId: srvParticipantId,
      role: 'participant',
      createdBy: ownerId,
      now,
    });
    await createOrUpdateShare(db, {
      id: `sh-disown-${tag}`,
      target: { kind: 'server', serverId: srvDisabledOwnerId },
      targetUserId: srvParticipantId,
      role: 'participant',
      createdBy: disabledOwnerId,
      now,
    });
    await createOrUpdateShare(db, {
      id: `sh-disgrantee-${tag}`,
      target: { kind: 'server', serverId: srvFullId },
      targetUserId: disabledGranteeId,
      role: 'participant',
      createdBy: ownerId,
      now,
    });

    // 1. Direct listActiveSharesForUser SQL check on PG18
    const activeForSrvPart = await listActiveSharesForUser(db, srvParticipantId, now);
    expect(activeForSrvPart.some((s) => s.id === `sh-full-${tag}` && s.role === 'participant')).toBe(true);
    expect(await listActiveSharesForUser(db, outsiderId, now)).toEqual([]);

    // 2. Snapshot + access resolution on PG18 for server_share participant
    const srvAccess = await resolveGlobalTaskAccessDetailsForUser(db, srvParticipantId, now);
    expect(srvAccess.accesses.map((a) => ({ id: a.server.id, accessScope: a.accessScope, shareRole: a.shareRole }))).toEqual([
      { id: srvFullId, accessScope: 'server_share', shareRole: 'participant' },
    ]);
    const srvSnap = await listGlobalTaskSnapshotWithAccessForUser(db, srvParticipantId);
    expect(srvSnap.snapshot.servers).toMatchObject([
      { id: srvFullId, name: 'Partner Device', accessScope: 'server_share', shareRole: 'participant', hasDirectShare: true },
    ]);
    expect(srvSnap.snapshot.brains.map((b) => b.sessionName)).toEqual([brainFull]);
    expect(srvSnap.snapshot.tasks.map((t) => ({ taskId: t.taskId, accessScope: t.accessScope, shareRole: t.shareRole }))).toEqual([
      { taskId: tskFull, accessScope: 'server_share', shareRole: 'participant' },
    ]);

    // 3. Snapshot + access resolution on PG18 for session_share participant (strictly scoped to brainShared)
    const sessSnap = await listGlobalTaskSnapshotWithAccessForUser(db, sessParticipantId);
    expect(sessSnap.snapshot.servers).toMatchObject([
      {
        id: srvSessId,
        name: 'Project Host',
        scope: 'sessions',
        accessScope: 'session_share',
        shareRole: 'participant',
        hasDirectShare: true,
        allowedBrainSessions: [brainShared],
        sessionRoles: { [brainShared]: 'participant' },
      },
    ]);
    expect(sessSnap.snapshot.brains.map((b) => b.sessionName)).toEqual([brainShared]);
    expect(sessSnap.snapshot.tasks.map((t) => t.taskId).sort()).toEqual([tskSharedDone, tskSharedOpen].sort());
    expect(sessSnap.snapshot.stats?.h24.completedCount).toBe(1);
    expect(JSON.stringify(sessSnap.snapshot)).not.toContain(tskPrivate);

    // 4. Outsider and disabled grantee get nothing
    expect((await listGlobalTaskSnapshotWithAccessForUser(db, outsiderId)).snapshot.tasks).toEqual([]);
    expect((await listGlobalTaskSnapshotWithAccessForUser(db, disabledGranteeId)).snapshot.tasks).toEqual([]);

    // 5. Live GlobalTaskHub flow on PG18: pre-connected user gains access via notifyAccessChanged + receives live UPSERT
    const hub = new GlobalTaskHub();
    const srvPartWs = new MockClientWs();
    const sessPartWs = new MockClientWs();
    await hub.handleConnection(srvPartWs as unknown as WebSocket, srvParticipantId, db);
    await hub.handleConnection(sessPartWs as unknown as WebSocket, sessParticipantId, db);

    // Also verify a connected socket that starts WITH ZERO shares gains tasks immediately on share creation!
    const lateUserId = `gt-late-${tag}`;
    await createUser(db, lateUserId);
    const lateWs = new MockClientWs();
    await hub.handleConnection(lateWs as unknown as WebSocket, lateUserId, db);
    expect((lateWs.frames[0] as Extract<GlobalTaskServerFrame, { type: typeof GLOBAL_TASK_MODE_MSG.SNAPSHOT }>).tasks).toEqual([]);

    await createOrUpdateShare(db, {
      id: `sh-late-${tag}`,
      target: { kind: 'server', serverId: srvFullId },
      targetUserId: lateUserId,
      role: 'participant',
      createdBy: ownerId,
      now: now + 5,
    });
    await hub.notifyAccessChanged(db, { userId: lateUserId, serverId: srvFullId });
    const lateSnapshots = lateWs.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.SNAPSHOT);
    expect(lateSnapshots.at(-1)?.tasks.map((t) => t.taskId)).toEqual([tskFull]);

    // Live notifyTaskUpdated for shared project task -> delivered to both lateUserId and sessParticipantId, while private task is NOT sent to sessParticipantId
    const tskSharedNew = `tsk_sh_live_${tag}`;
    await upsertGlobalTaskSummary(db, {
      serverId: srvSessId,
      taskId: tskSharedNew,
      projectName: 'proj-shared',
      brainSession: brainShared,
      title: 'Live participant project task',
      status: 'working',
      round: 1,
      updatedAt: now + 100,
    });
    const tskPrivNew = `tsk_priv_live_${tag}`;
    await upsertGlobalTaskSummary(db, {
      serverId: srvSessId,
      taskId: tskPrivNew,
      projectName: 'proj-priv',
      brainSession: brainPrivate,
      title: 'Live private task',
      status: 'working',
      round: 1,
      updatedAt: now + 100,
    });
    expect(await getGlobalTaskSummaryForServerTask(db, srvSessId, tskSharedNew)).toBeTruthy();

    await hub.notifyTaskUpdated(db, srvSessId, tskSharedNew);
    await hub.notifyTaskUpdated(db, srvSessId, tskPrivNew);

    const sessUpserts = sessPartWs.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT);
    expect(sessUpserts.map((f) => f.task.taskId)).toEqual([tskSharedNew]);
    expect(sessUpserts[0]?.task).toMatchObject({ accessScope: 'session_share', shareRole: 'participant' });

    const tskFullNew = `tsk_full_live_${tag}`;
    await upsertGlobalTaskSummary(db, {
      serverId: srvFullId,
      taskId: tskFullNew,
      projectName: 'proj-full',
      brainSession: brainFull,
      title: 'Live participant device task',
      status: 'ready_for_audit',
      round: 1,
      updatedAt: now + 200,
    });
    await hub.notifyTaskUpdated(db, srvFullId, tskFullNew);
    const srvPartUpserts = srvPartWs.frames.filter((f) => f.type === GLOBAL_TASK_MODE_MSG.UPSERT);
    expect(srvPartUpserts.map((f) => f.task.taskId)).toEqual([tskFullNew]);
    expect(srvPartUpserts[0]?.task).toMatchObject({ accessScope: 'server_share', shareRole: 'participant' });

    expect(warnSpy).not.toHaveBeenCalled();

    srvPartWs.close();
    sessPartWs.close();
    lateWs.close();
  });
});
