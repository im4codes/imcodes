import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const MIGRATION_180_PATH = fileURLToPath(
  new URL('../src/db/migrations/180_ask_question_resolutions.sql', import.meta.url),
);
import {
  ASK_ANSWER_ACK_CAPABILITY_V1,
  ASK_ANSWER_ACK_ERRORS,
  ASK_ANSWER_COMMAND,
  ASK_ANSWER_DELIVERY,
  ASK_ANSWER_QUESTION_BINDING_CAPABILITY_V1,
  ASK_ANSWER_RESOLVED_MSG,
  ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
  ASK_ANSWER_RESOLVED_SYNC_MSG,
  ASK_CANCEL_COMMAND,
  ASK_CANCEL_OUTCOMES,
  ASK_CANCEL_OUTCOME_FIELD,
} from '../../shared/ask-answer.js';
import { P2P_MSG } from '../../shared/p2p-messages.js';
import { createDatabase } from '../src/db/client.js';
import { splitSqlStatements } from '../src/db/sql-lexer.js';
import { sha256Hex } from '../src/security/crypto.js';
import {
  ASK_QUESTION_RESOLUTION_MAX_AGE_MS,
  ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER,
  loadAskQuestionResolutionsForServer,
  mergeHydratedAskQuestionResolutions,
  pruneAskQuestionResolutionsForServer,
  replaceAskQuestionResolutionKey,
  resetAskQuestionResolutionPruneStateForTesting,
  toBoundedAskResolutionTrackKey,
  upsertAskQuestionResolution,
  type ResolvedAskQuestionMapEntry,
} from '../src/ws/ask-question-resolution-store.js';
import { WsBridge } from '../src/ws/bridge.js';

interface StoredRow {
  server_id: string;
  session_name: string;
  track_key: string;
  tool_use_id: string | null;
  event_id: string | null;
  question_event_id_hash: string | null;
  answer: string | null;
  disposition: 'answered' | 'dismissed';
  is_private: boolean;
  resolved_at: number;
  updated_at: number;
}

class InMemoryResolutionDb {
  rows = new Map<string, StoredRow>();
  queryCalls: Array<{ sql: string; params: unknown[] }> = [];
  failLoads = false;

  private rowKey(serverId: string, sessionName: string, trackKey: string): string {
    return `${serverId}\0${sessionName}\0${trackKey}`;
  }

  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    this.queryCalls.push({ sql, params });
    if (sql.includes('INSERT INTO ask_question_resolutions')) {
      const [
        server_id,
        session_name,
        track_key,
        tool_use_id,
        event_id,
        question_event_id_hash,
        answer,
        disposition,
        is_private,
        resolved_at,
        updated_at,
      ] = params as [
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        'answered' | 'dismissed',
        boolean,
        number,
        number,
      ];
      const key = this.rowKey(server_id, session_name, track_key);
      const existing = this.rows.get(key);
      if (!existing) {
        this.rows.set(key, {
          server_id,
          session_name,
          track_key,
          tool_use_id,
          event_id,
          question_event_id_hash,
          answer,
          disposition,
          is_private: Boolean(is_private),
          resolved_at,
          updated_at,
        });
      } else {
        const nextDisposition = existing.disposition === 'answered' ? 'answered' : disposition;
        const nextResolvedAt = existing.disposition === 'answered' && disposition === 'answered'
          ? Math.min(existing.resolved_at, resolved_at)
          : (existing.disposition === 'answered' ? existing.resolved_at : resolved_at);
        this.rows.set(key, {
          server_id,
          session_name,
          track_key,
          tool_use_id: tool_use_id && tool_use_id.length > 0 ? tool_use_id : existing.tool_use_id,
          event_id: event_id && event_id.length > 0 ? event_id : existing.event_id,
          question_event_id_hash: question_event_id_hash && question_event_id_hash.length > 0
            ? question_event_id_hash
            : existing.question_event_id_hash,
          answer: answer && answer.length > 0 ? answer : existing.answer,
          disposition: nextDisposition,
          is_private: existing.is_private || Boolean(is_private),
          resolved_at: nextResolvedAt,
          updated_at: Math.max(existing.updated_at, updated_at),
        });
      }
      return { changes: 1 };
    }
    if (sql.includes('DELETE FROM ask_question_resolutions')) {
      const [serverId, cutoffMs, maxRows] = params as [string, number, number];
      let changes = 0;
      const survivors: Array<[string, StoredRow]> = [];
      for (const [k, row] of this.rows.entries()) {
        if (row.server_id !== serverId) continue;
        if (row.resolved_at < cutoffMs) {
          this.rows.delete(k);
          changes += 1;
        } else {
          survivors.push([k, row]);
        }
      }
      survivors.sort((a, b) => (
        b[1].resolved_at - a[1].resolved_at
        || b[1].updated_at - a[1].updated_at
        || a[1].session_name.localeCompare(b[1].session_name)
        || a[1].track_key.localeCompare(b[1].track_key)
      ));
      for (const [k] of survivors.slice(maxRows)) {
        this.rows.delete(k);
        changes += 1;
      }
      return { changes };
    }
    return { changes: 0 };
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    this.queryCalls.push({ sql, params });
    if (sql.includes('FROM ask_question_resolutions')) {
      if (this.failLoads) throw new Error('db_temporarily_unavailable');
      const [serverId, cutoffMs, limit] = params as [string, number, number];
      const matches = [...this.rows.values()]
        .filter((row) => row.server_id === serverId && row.resolved_at >= cutoffMs)
        .sort((a, b) => (
          b.resolved_at - a.resolved_at
          || b.updated_at - a.updated_at
          || a.session_name.localeCompare(b.session_name)
          || a.track_key.localeCompare(b.track_key)
        ))
        .slice(0, limit)
        .map((row) => ({ ...row }));
      return matches as unknown as T[];
    }
    return [];
  }

  async queryOne(sql: string, params: unknown[] = []) {
    if (sql.includes('FROM servers')) {
      const serverId = String(params[0] ?? 'srv-1');
      return {
        id: serverId,
        user_id: 'user-1',
        name: 'dev-box',
        token_hash: sha256Hex('secret-token'),
        owner_status: 'active',
        node_role: 'full',
        revoked_at: null,
      };
    }
    return null;
  }

  async exec() {}
  async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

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

async function setupBridge(serverId: string, db: InMemoryResolutionDb) {
  const bridge = WsBridge.get(serverId);
  const daemonWs = new MockWs();
  bridge.handleDaemonConnection(daemonWs as never, db as never, { JWT_SIGNING_KEY: 'test-key' } as never);
  daemonWs.emit('message', JSON.stringify({
    type: 'auth',
    token: 'secret-token',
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
  return { bridge, daemonWs };
}

describe('ask-question-resolution-store & migration 180', () => {
  afterEach(() => {
    WsBridge.getAll().clear();
    resetAskQuestionResolutionPruneStateForTesting();
    vi.restoreAllMocks();
  });

  it('ships idempotent zero-downtime migration 180_ask_question_resolutions.sql', () => {
    const sql = readFileSync(MIGRATION_180_PATH, 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS ask_question_resolutions');
    expect(sql).toContain('PRIMARY KEY (server_id, session_name, track_key)');
    expect(sql).toContain('is_private');
    expect(sql).toContain('question_event_id_hash');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ask_question_resolutions_server_resolved_at');
  });

  it('preserves answered over dismissed, non-empty fields, questionEventIdHash, and fail-closed is_private on conflict', async () => {
    const db = new InMemoryResolutionDb();
    const oversizedEventId = `evt_${'x'.repeat(600)}`;
    const now = 1_700_000_000_000;

    await upsertAskQuestionResolution(
      db as never,
      'srv-store',
      'toolu_1',
      {
        sessionName: 'deck_a_brain',
        toolUseId: 'toolu_1',
        eventId: oversizedEventId,
        answer: 'Option A',
        disposition: 'answered',
        resolvedAt: now - 5_000,
      },
      false,
      { nowMs: now, forcePrune: true },
    );

    // Later stale dismissed write with missing answer and isPrivate=true must keep answered + answer + toolUseId AND upgrade privacy to true.
    await upsertAskQuestionResolution(
      db as never,
      'srv-store',
      'toolu_1',
      {
        sessionName: 'deck_a_brain',
        toolUseId: 'toolu_1',
        eventId: oversizedEventId,
        disposition: 'dismissed',
        resolvedAt: now,
      },
      true,
      { nowMs: now + 1000, forcePrune: true },
    );

    // Subsequent public write must never downgrade is_private back to false.
    await upsertAskQuestionResolution(
      db as never,
      'srv-store',
      'toolu_1',
      {
        sessionName: 'deck_a_brain',
        toolUseId: 'toolu_1',
        eventId: oversizedEventId,
        answer: 'Option B',
        disposition: 'answered',
        resolvedAt: now - 2_000,
      },
      false,
      { nowMs: now + 2000, forcePrune: true },
    );

    const loaded = await loadAskQuestionResolutionsForServer(db as never, 'srv-store', { nowMs: now + 2000 });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.incognito).toBe(true);
    expect(loaded[0]!.item.disposition).toBe('answered');
    expect(loaded[0]!.item.toolUseId).toBe('toolu_1');
    expect(loaded[0]!.item.eventId).toBe(oversizedEventId);
    expect(loaded[0]!.item.questionEventIdHash).toMatch(/^qevt_[0-9a-f]{32}$/);
    expect(loaded[0]!.item.answer).toBe('Option B');
    expect(loaded[0]!.item.resolvedAt).toBe(now - 5_000);
  });

  it('prunes expired rows and enforces per-server row cap, returning oldest-to-newest order', async () => {
    const db = new InMemoryResolutionDb();
    const now = 1_700_000_000_000;

    // Expired row (>14d old)
    await upsertAskQuestionResolution(
      db as never,
      'srv-cap',
      'expired',
      { sessionName: 'deck_cap_brain', toolUseId: 'expired', disposition: 'dismissed', resolvedAt: now - ASK_QUESTION_RESOLUTION_MAX_AGE_MS - 1 },
      false,
      { nowMs: now, pruneIntervalMs: 60_000 },
    );
    for (let i = 0; i < 6; i += 1) {
      await upsertAskQuestionResolution(
        db as never,
        'srv-cap',
        `t-${i}`,
        { sessionName: 'deck_cap_brain', toolUseId: `t-${i}`, disposition: 'answered', answer: `ans-${i}`, resolvedAt: now - (6 - i) * 1000 },
        false,
        { nowMs: now, maxRows: 4, pruneIntervalMs: 60_000 },
      );
    }

    await pruneAskQuestionResolutionsForServer(db as never, 'srv-cap', { nowMs: now, maxRows: 4 });
    const loaded = await loadAskQuestionResolutionsForServer(db as never, 'srv-cap', { nowMs: now, limit: ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER });
    expect(loaded.map((r) => r.trackKey)).toEqual(['t-2', 't-3', 't-4', 't-5']);
  });

  it('persists answered + cancelled resolutions across WsBridge restart and filters is_private from non-owner/share sockets', async () => {
    const db = new InMemoryResolutionDb();
    const { bridge: bridge1, daemonWs: daemon1 } = await setupBridge('srv-restart', db);
    const deviceA = new MockWs();
    bridge1.handleBrowserConnection(deviceA as never, 'user-1', db as never, false);

    // 1. Answer a public question
    deviceA.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_pub_brain',
      toolUseId: 'toolu_pub_1',
      eventId: 'evt_pub_1',
      answer: 'Ship it',
      commandId: 'cmd-pub-1',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    daemon1.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-pub-1',
      session: 'deck_pub_brain',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.QUEUED,
      askToolUseId: 'toolu_pub_1',
      askQuestionEventId: 'evt_pub_1',
    }));

    // 2. Cancel a public question
    deviceA.emit('message', JSON.stringify({
      type: ASK_CANCEL_COMMAND,
      sessionName: 'deck_pub_brain',
      toolUseId: 'toolu_cancel_1',
      eventId: 'evt_cancel_1',
      commandId: 'cmd-cancel-1',
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    daemon1.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-cancel-1',
      session: 'deck_pub_brain',
      status: 'accepted',
      [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      askToolUseId: 'toolu_cancel_1',
      askQuestionEventId: 'evt_cancel_1',
    }));

    // 3. Persist a private (incognito) resolution directly into DB
    await upsertAskQuestionResolution(
      db as never,
      'srv-restart',
      'toolu_priv_1',
      {
        sessionName: 'deck_priv_brain',
        toolUseId: 'toolu_priv_1',
        eventId: 'evt_priv_1',
        answer: 'Top secret',
        disposition: 'answered',
        resolvedAt: Date.now(),
      },
      true,
      { forcePrune: true },
    );

    // Wait for async fire-and-forget writes to settle
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Simulate pod restart / redeploy by clearing all in-memory WsBridge instances
    WsBridge.getAll().clear();
    const { bridge: bridge2 } = await setupBridge('srv-restart', db);

    // Owner socket connects after restart -> receives BOTH public (answered + cancelled) AND private
    const ownerDeviceB = new MockWs();
    bridge2.handleBrowserConnection(ownerDeviceB as never, 'user-1', db as never, true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const ownerSnapshots = ownerDeviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
    expect(ownerSnapshots.length).toBeGreaterThanOrEqual(1);
    const ownerItems = ownerSnapshots[ownerSnapshots.length - 1]!.items as Array<Record<string, unknown>>;
    expect(ownerItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionName: 'deck_pub_brain', toolUseId: 'toolu_pub_1', answer: 'Ship it', disposition: 'answered' }),
      expect.objectContaining({ sessionName: 'deck_pub_brain', toolUseId: 'toolu_cancel_1', disposition: 'dismissed' }),
      expect.objectContaining({ sessionName: 'deck_priv_brain', toolUseId: 'toolu_priv_1', answer: 'Top secret', disposition: 'answered' }),
    ]));

    // Non-owner / shared socket requesting sync MUST NOT receive is_private rows
    const guestDevice = new MockWs();
    bridge2.handleBrowserConnection(guestDevice as never, 'other-user', db as never, false);
    guestDevice.emit('message', JSON.stringify({ type: ASK_ANSWER_RESOLVED_SYNC_MSG }));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const guestSnapshots = guestDevice.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
    expect(guestSnapshots.length).toBeGreaterThanOrEqual(1);
    const guestItems = guestSnapshots[guestSnapshots.length - 1]!.items as Array<Record<string, unknown>>;
    expect(guestItems.some((item) => item.toolUseId === 'toolu_pub_1')).toBe(true);
    expect(guestItems.some((item) => item.toolUseId === 'toolu_cancel_1')).toBe(true);
    expect(guestItems.some((item) => item.toolUseId === 'toolu_priv_1')).toBe(false);
  });

  it('retries hydration on the next sync after a transient DB load failure', async () => {
    const db = new InMemoryResolutionDb();
    db.failLoads = true;
    await upsertAskQuestionResolution(
      db as never,
      'srv-retry',
      'toolu_retry_1',
      {
        sessionName: 'deck_retry_brain',
        toolUseId: 'toolu_retry_1',
        answer: 'Recovered',
        disposition: 'answered',
        resolvedAt: Date.now(),
      },
      false,
      { forcePrune: true },
    );

    const { bridge } = await setupBridge('srv-retry', db);
    const device = new MockWs();
    bridge.handleBrowserConnection(device as never, 'user-1', db as never, false);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(device.parsedMessages().some((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG)).toBe(false);

    // DB recovers; next foreground sync retries hydration and serves the row.
    db.failLoads = false;
    device.emit('message', JSON.stringify({ type: ASK_ANSWER_RESOLVED_SYNC_MSG }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    const snapshots = device.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.items).toEqual([
      expect.objectContaining({
        sessionName: 'deck_retry_brain',
        toolUseId: 'toolu_retry_1',
        answer: 'Recovered',
        disposition: 'answered',
      }),
    ]);

    // Live broadcast still works cleanly alongside persistence.
    expect(device.parsedMessages().some((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toBe(false);
  });

  it('bounds DB track_key with qevt_ hash for multi-KB incompressible eventId-only questions and survives restart hydration', async () => {
    const db = new InMemoryResolutionDb();
    const hugeEventId = `evt_${randomBytes(3000).toString('base64url')}`;
    expect(Buffer.byteLength(hugeEventId, 'utf8')).toBeGreaterThan(3900);

    const boundedKey = toBoundedAskResolutionTrackKey(`event:${hugeEventId}`, {
      eventId: hugeEventId,
    });
    expect(boundedKey).toMatch(/^eventHash:qevt_[0-9a-f]{32}$/);
    expect(Buffer.byteLength(boundedKey, 'utf8')).toBeLessThanOrEqual(64);

    await upsertAskQuestionResolution(
      db as never,
      'srv-huge',
      `event:${hugeEventId}`,
      {
        sessionName: 'deck_huge_brain',
        eventId: hugeEventId,
        answer: 'Large ID answer',
        disposition: 'answered',
        resolvedAt: Date.now(),
      },
      false,
      { forcePrune: true },
    );
    expect([...db.rows.values()][0]!.track_key).toBe(boundedKey);
    expect([...db.rows.values()][0]!.event_id).toBe(hugeEventId);

    const { bridge } = await setupBridge('srv-huge', db);
    const device = new MockWs();
    bridge.handleBrowserConnection(device as never, 'user-1', db as never, false);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const snapshots = device.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
    expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.items).toEqual([
      expect.objectContaining({
        sessionName: 'deck_huge_brain',
        eventId: hugeEventId,
        answer: 'Large ID answer',
        disposition: 'answered',
      }),
    ]);
  });

  it('keeps distinct same-toolUseId different-eventId questions isolated across WsBridge live, ALREADY_ANSWERED, and restart hydration', async () => {
    const db = new InMemoryResolutionDb();
    const { bridge: b1, daemonWs: d1 } = await setupBridge('srv-dual-ws', db);
    const deviceA = new MockWs();
    b1.handleBrowserConnection(deviceA as never, 'user-1', db as never, false);

    // Answer (tu-same, evt-1)
    deviceA.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_dual_brain',
      toolUseId: 'tu-same',
      eventId: 'evt-1',
      answer: 'one',
      commandId: 'cmd-d1',
    }));
    await new Promise((r) => setTimeout(r, 10));
    d1.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-d1',
      session: 'deck_dual_brain',
      status: 'accepted',
      delivery: ASK_ANSWER_DELIVERY.QUEUED,
      askToolUseId: 'tu-same',
      askQuestionEventId: 'evt-1',
    }));

    // Cancel (tu-same, evt-2)
    deviceA.emit('message', JSON.stringify({
      type: ASK_CANCEL_COMMAND,
      sessionName: 'deck_dual_brain',
      toolUseId: 'tu-same',
      eventId: 'evt-2',
      commandId: 'cmd-d2',
    }));
    await new Promise((r) => setTimeout(r, 10));
    d1.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-d2',
      session: 'deck_dual_brain',
      status: 'accepted',
      [ASK_CANCEL_OUTCOME_FIELD]: ASK_CANCEL_OUTCOMES.CANCELLED,
      askToolUseId: 'tu-same',
      askQuestionEventId: 'evt-2',
    }));

    // ALREADY_ANSWERED error for a THIRD distinct event (tu-same, evt-3) MUST NOT replay evt-1's answer!
    deviceA.sent = [];
    deviceA.emit('message', JSON.stringify({
      type: ASK_ANSWER_COMMAND,
      sessionName: 'deck_dual_brain',
      toolUseId: 'tu-same',
      eventId: 'evt-3',
      answer: 'three',
      commandId: 'cmd-d3',
    }));
    await new Promise((r) => setTimeout(r, 10));
    d1.emit('message', JSON.stringify({
      type: 'command.ack',
      commandId: 'cmd-d3',
      session: 'deck_dual_brain',
      status: 'error',
      error: ASK_ANSWER_ACK_ERRORS.ALREADY_ANSWERED,
      askToolUseId: 'tu-same',
      askQuestionEventId: 'evt-3',
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(deviceA.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([]);

    // Restart hydration returns BOTH distinct entries cleanly.
    WsBridge.getAll().clear();
    const { bridge: b2 } = await setupBridge('srv-dual-ws', db);
    const deviceB = new MockWs();
    b2.handleBrowserConnection(deviceB as never, 'user-1', db as never, false);
    await new Promise((r) => setTimeout(r, 25));
    const snaps = deviceB.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
    expect(snaps).toHaveLength(1);
    const items = snaps[0]!.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionName: 'deck_dual_brain', toolUseId: 'tu-same', eventId: 'evt-1', answer: 'one', disposition: 'answered' }),
      expect.objectContaining({ sessionName: 'deck_dual_brain', toolUseId: 'tu-same', eventId: 'evt-2', disposition: 'dismissed' }),
    ]));
    expect(items.find((i) => i.eventId === 'evt-2')?.answer).toBeUndefined();
  });

  it('merges placeholder tool.call and canonical ask.question in either arrival order so tool-only tool.result settles & persists, while keeping distinct ask.question events ambiguous', async () => {
    for (const order of ['tool-then-ask', 'ask-then-tool'] as const) {
      WsBridge.getAll().clear();
      const db = new InMemoryResolutionDb();
      const { bridge, daemonWs: daemon } = await setupBridge(`srv-merge-${order}`, db);
      const browser = new MockWs();
      bridge.handleBrowserConnection(browser as never, 'user-1', db as never, false);
      await new Promise((r) => setTimeout(r, 20));
      browser.sent = [];

      const toolCallEvent = {
        type: 'timeline.event',
        event: {
          eventId: `tc-${order}`,
          sessionId: 'deck_merge_brain',
          type: 'tool.call',
          ts: 1_700_000_001_000,
          payload: {
            tool: 'AskUserQuestion',
            toolCallId: `tu-merge-${order}`,
            input: { questions: [{ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }] },
          },
        },
      };
      const askQuestionEvent = {
        type: 'timeline.event',
        event: {
          eventId: `aq-${order}`,
          sessionId: 'deck_merge_brain',
          type: 'ask.question',
          ts: 1_700_000_001_010,
          payload: {
            toolUseId: `tu-merge-${order}`,
            questions: [{ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }],
          },
        },
      };

      if (order === 'tool-then-ask') {
        daemon.emit('message', JSON.stringify(toolCallEvent));
        daemon.emit('message', JSON.stringify(askQuestionEvent));
      } else {
        daemon.emit('message', JSON.stringify(askQuestionEvent));
        daemon.emit('message', JSON.stringify(toolCallEvent));
      }
      daemon.emit('message', JSON.stringify({
        type: 'timeline.event',
        event: {
          eventId: `tr-${order}`,
          sessionId: 'deck_merge_brain',
          type: 'tool.result',
          ts: 1_700_000_001_020,
          payload: {
            toolCallId: `tu-merge-${order}`,
            output: 'User has answered your questions: "Pick?"="A"',
          },
        },
      }));
      await new Promise((r) => setTimeout(r, 25));

      const resolvedBroadcasts = browser.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG);
      expect(resolvedBroadcasts).toHaveLength(1);
      expect(resolvedBroadcasts[0]).toMatchObject({
        sessionName: 'deck_merge_brain',
        toolUseId: `tu-merge-${order}`,
        eventId: `aq-${order}`,
        answer: 'User has answered your questions: "Pick?"="A"',
        disposition: 'answered',
      });

      // Restart hydration returns the persisted canonical dual-ID resolution.
      WsBridge.getAll().clear();
      const { bridge: restarted } = await setupBridge(`srv-merge-${order}`, db);
      const deviceB = new MockWs();
      restarted.handleBrowserConnection(deviceB as never, 'user-1', db as never, false);
      await new Promise((r) => setTimeout(r, 25));
      const snap = deviceB.parsedMessages().find((m) => m.type === ASK_ANSWER_RESOLVED_SNAPSHOT_MSG);
      expect(snap?.items).toEqual([
        expect.objectContaining({
          sessionName: 'deck_merge_brain',
          toolUseId: `tu-merge-${order}`,
          eventId: `aq-${order}`,
          answer: 'User has answered your questions: "Pick?"="A"',
          disposition: 'answered',
        }),
      ]);
    }

    // Two genuinely distinct ask.question events sharing one toolUseId MUST remain separate and unguessed on a tool-only tool.result.
    WsBridge.getAll().clear();
    const db2 = new InMemoryResolutionDb();
    const { bridge: bAmb, daemonWs: dAmb } = await setupBridge('srv-amb-two-asks', db2);
    const browserAmb = new MockWs();
    bAmb.handleBrowserConnection(browserAmb as never, 'user-1', db2 as never, false);
    await new Promise((r) => setTimeout(r, 20));
    browserAmb.sent = [];

    dAmb.emit('message', JSON.stringify({
      type: 'timeline.event',
      event: {
        eventId: 'aq-amb-1',
        sessionId: 'deck_amb_brain',
        type: 'ask.question',
        ts: 1_700_000_002_000,
        payload: { toolUseId: 'tu-amb', questions: [{ question: 'First?', options: [{ label: 'One' }] }] },
      },
    }));
    dAmb.emit('message', JSON.stringify({
      type: 'timeline.event',
      event: {
        eventId: 'aq-amb-2',
        sessionId: 'deck_amb_brain',
        type: 'ask.question',
        ts: 1_700_000_002_010,
        payload: { toolUseId: 'tu-amb', questions: [{ question: 'Second?', options: [{ label: 'Two' }] }] },
      },
    }));
    dAmb.emit('message', JSON.stringify({
      type: 'timeline.event',
      event: {
        eventId: 'tr-amb',
        sessionId: 'deck_amb_brain',
        type: 'tool.result',
        ts: 1_700_000_002_020,
        payload: { toolCallId: 'tu-amb', output: 'User has answered your questions: "First?"="One"' },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    expect(browserAmb.parsedMessages().filter((m) => m.type === ASK_ANSWER_RESOLVED_MSG)).toEqual([]);
    expect(db2.rows.size).toBe(0);
  });

  const pgBinDir = [
    '/usr/lib/postgresql/16/bin',
    '/usr/lib/postgresql/17/bin',
    '/usr/lib/postgresql/15/bin',
    '/opt/homebrew/bin',
    '/opt/homebrew/opt/postgresql@16/bin',
    '/usr/local/bin',
  ].find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')) && existsSync(join(d, 'psql')));

  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'applies 180_ask_question_resolutions.sql idempotently on real PostgreSQL and handles concurrent writers + multi-KB incompressible eventId + pruning',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-pg16-180-'));
      const pgDataDir = join(pgRoot, 'pgdata');
      const pgSockDir = join(pgRoot, 'pgsock');
      const pgLog = join(pgRoot, 'pg.log');
      mkdirSync(pgSockDir, { recursive: true });
      const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
      const sql180 = readFileSync(MIGRATION_180_PATH, 'utf8');
      const stmts = splitSqlStatements(sql180);

      execFileSync(join(binDir, 'initdb'), ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
        stdio: 'pipe',
        env: pgEnv,
      });
      execFileSync(
        join(binDir, 'pg_ctl'),
        ['-D', pgDataDir, '-l', pgLog, '-w', '-o', `-k ${pgSockDir} -h ''`, 'start'],
        { stdio: 'pipe', env: pgEnv },
      );

      const dbUrl = `postgres://postgres@localhost/postgres?host=${encodeURIComponent(pgSockDir)}`;
      const db = createDatabase(dbUrl);
      try {
        // Apply twice to prove idempotency.
        for (const stmt of stmts) {
          await db.execute(stmt.raw);
        }
        for (const stmt of stmts) {
          await db.execute(stmt.raw);
        }

        const now = Date.now();
        // Concurrent writers racing answered vs stale dismissed vs private flag on the SAME dual-ID question.
        await Promise.all([
          upsertAskQuestionResolution(
            db,
            'srv-pg',
            'tu-race',
            { sessionName: 'deck_pg_brain', toolUseId: 'tu-race', eventId: 'evt-race', answer: 'Winner', disposition: 'answered', resolvedAt: now - 100 },
            false,
            { nowMs: now, pruneIntervalMs: 60_000 },
          ),
          upsertAskQuestionResolution(
            db,
            'srv-pg',
            'tu-race',
            { sessionName: 'deck_pg_brain', toolUseId: 'tu-race', eventId: 'evt-race', disposition: 'dismissed', resolvedAt: now },
            true,
            { nowMs: now + 5, pruneIntervalMs: 60_000 },
          ),
          upsertAskQuestionResolution(
            db,
            'srv-pg',
            'tu-race',
            { sessionName: 'deck_pg_brain', toolUseId: 'tu-race', eventId: 'evt-race', disposition: 'dismissed', resolvedAt: now + 10 },
            false,
            { nowMs: now + 10, pruneIntervalMs: 60_000 },
          ),
        ]);

        // Multi-KB incompressible eventId-only row (would break btree PK if unhashed).
        const hugeEventId = `evt_${randomBytes(3200).toString('base64url')}`;
        expect(Buffer.byteLength(hugeEventId, 'utf8')).toBeGreaterThan(4200);
        await upsertAskQuestionResolution(
          db,
          'srv-pg',
          `event:${hugeEventId}`,
          { sessionName: 'deck_pg_brain', eventId: hugeEventId, answer: 'Huge PG Answer', disposition: 'answered', resolvedAt: now + 20 },
          false,
          { nowMs: now + 20, pruneIntervalMs: 60_000 },
        );

        // Expired row + overflow rows to verify real SQL pruning.
        await upsertAskQuestionResolution(
          db,
          'srv-pg',
          'tu-old',
          { sessionName: 'deck_pg_brain', toolUseId: 'tu-old', disposition: 'dismissed', resolvedAt: now - ASK_QUESTION_RESOLUTION_MAX_AGE_MS - 1000 },
          false,
          { nowMs: now, pruneIntervalMs: 60_000 },
        );
        await pruneAskQuestionResolutionsForServer(db, 'srv-pg', { nowMs: now + 30, maxRows: 2 });

        const rows = await loadAskQuestionResolutionsForServer(db, 'srv-pg', { nowMs: now + 30 });
        expect(rows).toHaveLength(2);
        const raced = rows.find((r) => r.trackKey === 'pair:r:tu-race|r:evt-race')!;
        expect(raced.item.disposition).toBe('answered');
        expect(raced.item.answer).toBe('Winner');
        expect(raced.item.eventId).toBe('evt-race');
        expect(raced.incognito).toBe(true);

        const huge = rows.find((r) => r.item.eventId === hugeEventId)!;
        expect(huge.trackKey).toMatch(/^eventHash:qevt_[0-9a-f]{32}$/);
        expect(huge.item.answer).toBe('Huge PG Answer');

        // Same toolUseId paired with two DIFFERENT eventIds MUST stay separate rows in PG and after hydration.
        await upsertAskQuestionResolution(
          db,
          'srv-dual-pg',
          'tu-shared',
          { sessionName: 'deck_dual_brain', toolUseId: 'tu-shared', eventId: 'evt-q1', answer: 'one', disposition: 'answered', resolvedAt: now },
          false,
          { nowMs: now, pruneIntervalMs: 60_000 },
        );
        await upsertAskQuestionResolution(
          db,
          'srv-dual-pg',
          'tu-shared',
          { sessionName: 'deck_dual_brain', toolUseId: 'tu-shared', eventId: 'evt-q2', disposition: 'dismissed', resolvedAt: now + 5 },
          false,
          { nowMs: now + 5, pruneIntervalMs: 60_000 },
        );
        const dualRows = await loadAskQuestionResolutionsForServer(db, 'srv-dual-pg', { nowMs: now + 10 });
        expect(dualRows).toHaveLength(2);
        const hydratedDual = new Map<string, ResolvedAskQuestionMapEntry>();
        mergeHydratedAskQuestionResolutions(hydratedDual, dualRows);
        expect(hydratedDual.size).toBe(2);
        const items = [...hydratedDual.values()].map((e) => e.item);
        expect(items).toEqual(expect.arrayContaining([
          expect.objectContaining({ toolUseId: 'tu-shared', eventId: 'evt-q1', answer: 'one', disposition: 'answered' }),
          expect.objectContaining({ toolUseId: 'tu-shared', eventId: 'evt-q2', disposition: 'dismissed' }),
        ]));
        expect(items.find((i) => i.eventId === 'evt-q2')?.answer).toBeUndefined();

        // Single-ID row promoted to dual-ID replaces the old key without leaving duplicate rows.
        await upsertAskQuestionResolution(
          db,
          'srv-promote',
          'event:evt-q3',
          { sessionName: 'deck_dual_brain', eventId: 'evt-q3', answer: 'three', disposition: 'answered', resolvedAt: now },
          false,
          { nowMs: now, pruneIntervalMs: 60_000 },
        );
        await replaceAskQuestionResolutionKey(
          db,
          'srv-promote',
          'event:evt-q3',
          toBoundedAskResolutionTrackKey('', { toolUseId: 'tu-q3', eventId: 'evt-q3' }),
          { sessionName: 'deck_dual_brain', toolUseId: 'tu-q3', eventId: 'evt-q3', answer: 'three', disposition: 'answered', resolvedAt: now },
          false,
          { nowMs: now + 1, pruneIntervalMs: 60_000 },
        );
        const promotedRows = await loadAskQuestionResolutionsForServer(db, 'srv-promote', { nowMs: now + 5 });
        expect(promotedRows).toHaveLength(1);
        expect(promotedRows[0]!.trackKey).toBe('pair:r:tu-q3|r:evt-q3');
        expect(promotedRows[0]!.item.answer).toBe('three');
      } finally {
        await db.close();
        try {
          execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
            stdio: 'pipe',
            env: pgEnv,
          });
        } catch { /* ignore */ }
        rmSync(pgRoot, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
