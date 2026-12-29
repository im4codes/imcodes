import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OPENCODE_BUILTIN_PROVIDER_ID,
  warmupOpenCodeEmbeddedCatalog,
} from '../../src/agent/providers/opencode-catalog-warmup.js';
import {
  compareOpenCodeSessionSnapshots,
  inspectOpenCodeSqliteSessionsDetailed,
} from '../../src/agent/providers/opencode-cli.js';
import { OpenCodeV1CliProvider } from '../../src/agent/providers/opencode-v1-compat.js';
import { OpenCodeSdkProvider } from '../../src/agent/providers/opencode-sdk.js';

function createClock() {
  let current = 1_000;
  return {
    now: () => current,
    sleep: async (ms: number, signal: AbortSignal) => {
      if (signal.aborted) return;
      current += ms;
    },
  };
}

describe('opencode-catalog-warmup', () => {
  it('waits past cached local provider (ollama) until built-in opencode provider and model register', async () => {
    const clock = createClock();
    const ac = new AbortController();
    let call = 0;
    const providerList = vi.fn(async () => {
      call += 1;
      if (call < 3) return { data: [{ id: 'ollama' }] };
      return { data: [{ id: 'ollama' }, { id: OPENCODE_BUILTIN_PROVIDER_ID }] };
    });
    const modelList = vi.fn(async () => {
      if (call < 3) return { data: [{ providerID: 'ollama' }] };
      return { data: [{ providerID: 'ollama' }, { providerID: OPENCODE_BUILTIN_PROVIDER_ID }] };
    });

    await warmupOpenCodeEmbeddedCatalog(
      { provider: { list: providerList }, model: { list: modelList } },
      {
        directory: '/tmp/proj',
        maxWaitMs: 4_000,
        pollMs: 25,
        graceMs: 1_500,
        signal: ac.signal,
        env: {},
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(providerList).toHaveBeenCalledTimes(3);
    expect(modelList).toHaveBeenCalledTimes(3);
    expect(clock.now() - 1_000).toBe(50);
  });

  it('exits immediately on first non-empty snapshot when OPENCODE_DISABLE_FREE_MODELS is 1 or true', async () => {
    for (const rawValue of ['1', 'true', 'TRUE', ' true ']) {
      const clock = createClock();
      const ac = new AbortController();
      const providerList = vi.fn(async () => ({ data: [{ id: 'ollama' }] }));
      const modelList = vi.fn(async () => ({ data: [{ providerID: 'ollama' }] }));

      await warmupOpenCodeEmbeddedCatalog(
        { provider: { list: providerList }, model: { list: modelList } },
        {
          directory: '/tmp/proj',
          maxWaitMs: 4_000,
          pollMs: 25,
          graceMs: 1_500,
          signal: ac.signal,
          env: { OPENCODE_DISABLE_FREE_MODELS: rawValue },
          now: clock.now,
          sleep: clock.sleep,
        },
      );

      expect(providerList).toHaveBeenCalledTimes(1);
      expect(clock.now()).toBe(1_000);
    }
  });

  it('bounds wait to graceMs when built-in opencode never registers (e.g. disabled in custom config)', async () => {
    const clock = createClock();
    const ac = new AbortController();
    const providerList = vi.fn(async () => ({ data: [{ id: 'ollama' }] }));
    const modelList = vi.fn(async () => ({ data: [{ providerID: 'ollama' }] }));

    await warmupOpenCodeEmbeddedCatalog(
      { provider: { list: providerList }, model: { list: modelList } },
      {
        directory: '/tmp/proj',
        maxWaitMs: 4_000,
        pollMs: 10,
        graceMs: 40,
        signal: ac.signal,
        env: {},
        now: clock.now,
        sleep: clock.sleep,
      },
    );

    expect(clock.now() - 1_000).toBe(40);
    expect(clock.now() - 1_000).toBeLessThan(4_000);
  });

  it('stops cleanly on AbortSignal and breaks fail-open on RPC errors', async () => {
    const ac = new AbortController();
    const providerList = vi.fn(async () => {
      ac.abort();
      return { data: [] };
    });
    const modelList = vi.fn(async () => ({ data: [] }));
    await warmupOpenCodeEmbeddedCatalog(
      { provider: { list: providerList }, model: { list: modelList } },
      {
        directory: '/tmp/proj',
        maxWaitMs: 4_000,
        pollMs: 5,
        graceMs: 40,
        signal: ac.signal,
        env: {},
      },
    );
    expect(providerList).toHaveBeenCalledTimes(1);

    const acErr = new AbortController();
    const failingList = vi.fn(async () => {
      throw new Error('host RPC unavailable');
    });
    await warmupOpenCodeEmbeddedCatalog(
      { provider: { list: failingList }, model: { list: modelList } },
      {
        directory: '/tmp/proj',
        maxWaitMs: 4_000,
        pollMs: 5,
        graceMs: 40,
        signal: acErr.signal,
        env: {},
      },
    );
    expect(failingList).toHaveBeenCalledTimes(1);
  });

  it('bounds slow/pending RPCs by maxWaitMs, aborts mid-RPC immediately, avoids extra polls at graceMs, and absorbs late rejections', async () => {
    vi.useFakeTimers();
    try {
      // 1. Slow/unresolved RPC stops strictly at maxWaitMs without hanging; late rejection absorbed cleanly.
      let rejectLate!: (err: Error) => void;
      const pendingSlow = new Promise<{ data: Array<{ id: string }> }>((_, reject) => {
        rejectLate = reject;
      });
      const ac1 = new AbortController();
      const slowCalls = vi.fn(() => pendingSlow);
      const modelOk = vi.fn(async () => ({ data: [] }));
      let settled1 = false;
      const p1 = warmupOpenCodeEmbeddedCatalog(
        { provider: { list: slowCalls }, model: { list: modelOk } },
        {
          directory: '/tmp/proj',
          maxWaitMs: 30,
          pollMs: 10,
          graceMs: 100,
          signal: ac1.signal,
          env: {},
        },
      ).then(() => { settled1 = true; });
      await vi.advanceTimersByTimeAsync(29);
      expect(settled1).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await p1;
      expect(settled1).toBe(true);
      expect(slowCalls).toHaveBeenCalledTimes(1);
      // Late rejection after deadline must not trigger unhandledRejection.
      rejectLate(new Error('late failure after deadline'));
      await Promise.resolve();
      await Promise.resolve();

      // 2. AbortSignal cancels mid-RPC immediately at 10ms without waiting for 180ms RPC or maxWaitMs.
      let resolveLate2!: (val: { data: Array<{ id: string }> }) => void;
      const pendingAbort = new Promise<{ data: Array<{ id: string }> }>((resolve) => {
        resolveLate2 = resolve;
      });
      const ac2 = new AbortController();
      const abortCalls = vi.fn(() => pendingAbort);
      let settled2 = false;
      const p2 = warmupOpenCodeEmbeddedCatalog(
        { provider: { list: abortCalls }, model: { list: modelOk } },
        {
          directory: '/tmp/proj',
          maxWaitMs: 4_000,
          pollMs: 10,
          graceMs: 100,
          signal: ac2.signal,
          env: {},
        },
      ).then(() => { settled2 = true; });
      await vi.advanceTimersByTimeAsync(10);
      expect(settled2).toBe(false);
      ac2.abort();
      await p2;
      expect(settled2).toBe(true);
      expect(abortCalls).toHaveBeenCalledTimes(1);
      resolveLate2({ data: [{ id: OPENCODE_BUILTIN_PROVIDER_ID }] });
      await Promise.resolve();

      // 3. First poll returns Ollama-only non-empty; graceMs === pollMs === 30 -> exits at 30ms with ONLY 1 RPC call (no 2nd poll!).
      const ac3 = new AbortController();
      const providerGrace = vi.fn(async () => ({ data: [{ id: 'ollama' }] }));
      const modelGrace = vi.fn(async () => ({ data: [{ providerID: 'ollama' }] }));
      let settled3 = false;
      const p3 = warmupOpenCodeEmbeddedCatalog(
        { provider: { list: providerGrace }, model: { list: modelGrace } },
        {
          directory: '/tmp/proj',
          maxWaitMs: 4_000,
          pollMs: 30,
          graceMs: 30,
          signal: ac3.signal,
          env: {},
        },
      ).then(() => { settled3 = true; });
      await vi.advanceTimersByTimeAsync(30);
      await p3;
      expect(settled3).toBe(true);
      expect(providerGrace).toHaveBeenCalledTimes(1);
      expect(modelGrace).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('compareOpenCodeSessionSnapshots', () => {
  it('ranks messageCount > latestMessageTime > timeUpdated', () => {
    // Equal messageCount: newer latestMessageTime beats larger metadata timeUpdated.
    expect(compareOpenCodeSessionSnapshots(
      { messageCount: 1, latestMessageTime: 2_000, timeUpdated: 2_000 },
      { messageCount: 1, latestMessageTime: 1_000, timeUpdated: 9_999_999_999_999 },
    )).toBeGreaterThan(0);

    // Equal messageCount === 0 (latestMessageTime === 0): timeUpdated breaks tie.
    expect(compareOpenCodeSessionSnapshots(
      { messageCount: 0, latestMessageTime: 0, timeUpdated: 5_000 },
      { messageCount: 0, latestMessageTime: 0, timeUpdated: 2_000 },
    )).toBeGreaterThan(0);

    // Equal messageCount & equal latestMessageTime: timeUpdated breaks tie.
    expect(compareOpenCodeSessionSnapshots(
      { messageCount: 2, latestMessageTime: 3_000, timeUpdated: 4_500 },
      { messageCount: 2, latestMessageTime: 3_000, timeUpdated: 4_000 },
    )).toBeGreaterThan(0);

    // Strictly larger messageCount still outranks both timestamps.
    expect(compareOpenCodeSessionSnapshots(
      { messageCount: 2, latestMessageTime: 100, timeUpdated: 100 },
      { messageCount: 1, latestMessageTime: 9_999_999, timeUpdated: 9_999_999 },
    )).toBeGreaterThan(0);
  });
});

describe('OpenCodeV1CliProvider.inspectSessionSnapshot', () => {
  it('separates latestMessageTime from session metadata timeUpdated with safe fallbacks', async () => {
    const provider = new OpenCodeV1CliProvider();
    const setClient = (client: unknown) => {
      (provider as any).client = client;
    };

    // 1. Metadata touch far in the future, stale message at 1000 -> latestMessageTime = 1000.
    setClient({
      session: {
        get: vi.fn(async () => ({ data: { id: 'ses-1', time: { created: 100, updated: 9_999_999_999_999 } } })),
        messages: vi.fn(async () => ({ data: [{ info: { time: { created: 1_000 } } }] })),
      },
    });
    expect(await provider.inspectSessionSnapshot('ses-1', '/tmp')).toEqual({
      exists: true,
      timeUpdated: 9_999_999_999_999,
      messageCount: 1,
      latestMessageTime: 1_000,
    });

    // 2. Empty message list -> latestMessageTime = 0, messageCount = 0.
    setClient({
      session: {
        get: vi.fn(async () => ({ data: { id: 'ses-empty', time: { created: 100, updated: 5_000 } } })),
        messages: vi.fn(async () => ({ data: [] })),
      },
    });
    expect(await provider.inspectSessionSnapshot('ses-empty', '/tmp')).toEqual({
      exists: true,
      timeUpdated: 5_000,
      messageCount: 0,
      latestMessageTime: 0,
    });

    // 3. Messages without timestamps -> falls back latestMessageTime = timeUpdated.
    setClient({
      session: {
        get: vi.fn(async () => ({ data: { id: 'ses-no-ts', time: { created: 100, updated: 6_000 } } })),
        messages: vi.fn(async () => ({ data: [{ info: {} }] })),
      },
    });
    expect(await provider.inspectSessionSnapshot('ses-no-ts', '/tmp')).toEqual({
      exists: true,
      timeUpdated: 6_000,
      messageCount: 1,
      latestMessageTime: 6_000,
    });

    // 4. session.messages throws -> falls back latestMessageTime = timeUpdated.
    setClient({
      session: {
        get: vi.fn(async () => ({ data: { id: 'ses-err', time: { created: 100, updated: 7_000 } } })),
        messages: vi.fn(async () => {
          throw new Error('boom');
        }),
      },
    });
    expect(await provider.inspectSessionSnapshot('ses-err', '/tmp')).toEqual({
      exists: true,
      timeUpdated: 7_000,
      messageCount: 0,
      latestMessageTime: 7_000,
    });
  });
});

describe('F6-class equal-count metadata-touch collision & SQLite busy timeout', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('picks embedded over v2 and v1 when messageCount ties (1 vs 1, 0 model-switched rows) and metadata timeUpdated is inflated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-opencode-snap-'));
    dirs.push(dir);
    const dbFile = join(dir, 'opencode-sdk.db');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbFile);
    const embMsgTime = Date.now() + 5_000;
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
      'ses-coll',
      dir,
      embMsgTime,
      embMsgTime,
    );
    // Exactly 1 user message in embedded (simulating OPENCODE_DISABLE_FREE_MODELS=1 with 0 model-switched rows).
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'msg_emb_only',
      'ses-coll',
      'user',
      0,
      embMsgTime,
      embMsgTime,
      JSON.stringify({ type: 'user', text: 'latest embedded message' }),
    );
    db.close();

    // Confirm detailed SQLite reader inspects the DB cleanly with timeout support.
    const detailed = await inspectOpenCodeSqliteSessionsDetailed('ses-coll', [dbFile]);
    expect(detailed.hadReadError).toBe(false);
    expect(detailed.snapshots).toHaveLength(1);
    expect(detailed.snapshots[0]?.messageCount).toBe(1);
    expect(detailed.snapshots[0]?.latestMessageTime).toBe(embMsgTime);

    const provider = new OpenCodeSdkProvider();
    (provider as any).databasePath = dbFile;

    // v2 copy: 1 stale message at 1000, inflated metadata time.updated = 9_999_999_999_999
    const embBeatsV2 = await (provider as any).isEmbeddedCopyMoreCompleteThanV2(
      {
        message: {
          list: vi.fn(async () => ({
            data: [{ id: 'stale-v2-1', time: { created: 1_000 } }],
          })),
        },
      },
      { id: 'ses-coll', time: { created: 1_000, updated: 9_999_999_999_999 } },
      'ses-coll',
    );
    expect(embBeatsV2).toBe(true);

    // v1 copy: 1 stale message at 1000, inflated metadata timeUpdated = 9_999_999_999_999
    (provider as any).v1Delegate = {
      inspectSessionSnapshot: vi.fn(async () => ({
        exists: true,
        messageCount: 1,
        timeUpdated: 9_999_999_999_999,
        latestMessageTime: 1_000,
      })),
    };
    const owner = await (provider as any).resolveV1VsEmbeddedOwner('ses-coll', { cwd: dir });
    expect(owner).toBe('embedded');
  });
});
