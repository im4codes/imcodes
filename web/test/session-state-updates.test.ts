import { describe, expect, it } from 'vitest';
import {
  applyPendingDaemonModelSwitches,
  collectSwitchedSubSessionModels,
  doesTimelineEventMatchSessionInstance,
  markSessionRunningIfNeeded,
  reconcilePendingDaemonModelSwitches,
  recordPendingDaemonModelSwitch,
  replaceAtIfChanged,
  resolveSubUsageUpdateDisplayModel,
  updateSessionIfChanged,
} from '../src/session-state-updates.js';
import type { SessionInfo } from '../src/types.js';

function makeSession(name: string, state: SessionInfo['state']): SessionInfo {
  return {
    name,
    project: 'deck',
    role: 'brain',
    agentType: 'codex-sdk',
    state,
  };
}

describe('session state update helpers', () => {
  it('returns the same sessions array when a running timeline event is already reflected', () => {
    const sessions = [
      makeSession('deck_main_brain', 'running'),
      makeSession('deck_other_brain', 'idle'),
    ];

    expect(markSessionRunningIfNeeded(sessions, 'deck_main_brain')).toBe(sessions);
  });

  it('returns the same sessions array when the timeline session is not in the list', () => {
    const sessions = [makeSession('deck_main_brain', 'idle')];

    expect(markSessionRunningIfNeeded(sessions, 'deck_missing_brain')).toBe(sessions);
  });

  it('only changes the target session when it transitions to running', () => {
    const idle = makeSession('deck_main_brain', 'idle');
    const other = makeSession('deck_other_brain', 'idle');
    const sessions = [idle, other];
    const result = markSessionRunningIfNeeded(sessions, 'deck_main_brain');

    expect(result).not.toBe(sessions);
    expect(result[0]).toEqual({ ...idle, state: 'running' });
    expect(result[1]).toBe(other);
  });
});


describe('updateSessionIfChanged (frames that repeat the record must not re-render the app)', () => {
  it('returns the SAME array when the rebuilt session equals the current one', () => {
    const sessions = [makeSession('a', 'idle'), makeSession('b', 'running')];
    expect(updateSessionIfChanged(sessions, 'a', (s) => ({ ...s, state: 'idle' }))).toBe(sessions);
    expect(updateSessionIfChanged(sessions, 'missing', (s) => ({ ...s, state: 'idle' }))).toBe(sessions);
  });

  it('treats an equal-but-new queue snapshot (fresh arrays/objects) as unchanged', () => {
    const sessions = [{ ...makeSession('a', 'running'), transportPendingMessages: ['x'], transportPendingMessageEntries: [{ clientMessageId: 'c1', text: 'x' }] } as SessionInfo];
    const same = updateSessionIfChanged(sessions, 'a', (s) => ({
      ...s, state: 'running',
      transportPendingMessages: ['x'],
      transportPendingMessageEntries: [{ clientMessageId: 'c1', text: 'x' }],
    } as SessionInfo));
    expect(same).toBe(sessions);
  });

  // Counterexample: a real change still produces a new array and a new record for ONLY that session.
  it('a real change replaces only that session and leaves siblings identical', () => {
    const sessions = [makeSession('a', 'idle'), makeSession('b', 'idle')];
    const next = updateSessionIfChanged(sessions, 'a', (s) => ({ ...s, state: 'running' }));
    expect(next).not.toBe(sessions);
    expect(next[0]!.state).toBe('running');
    expect(next[1]).toBe(sessions[1]);
    const queued = updateSessionIfChanged(next, 'a', (s) => ({ ...s, transportPendingMessages: ['hello'] } as SessionInfo));
    expect(queued).not.toBe(next);
    expect((queued[0] as SessionInfo & { transportPendingMessages?: string[] }).transportPendingMessages).toEqual(['hello']);
  });
});

describe('replaceAtIfChanged', () => {
  it('keeps the list when the replacement is structurally equal, replaces one slot otherwise', () => {
    const list = [{ id: 1, state: 'idle', queue: ['a'] }, { id: 2, state: 'idle', queue: [] as string[] }];
    expect(replaceAtIfChanged(list, 0, { id: 1, state: 'idle', queue: ['a'] })).toBe(list);
    const next = replaceAtIfChanged(list, 0, { id: 1, state: 'running', queue: ['a'] });
    expect(next).not.toBe(list);
    expect(next[0]!.state).toBe('running');
    expect(next[1]).toBe(list[1]);
  });
});

describe('sub-session model switch usage and cache reconciliation', () => {
  it('prefers daemon model-switch usage.update over stale subSessions metadata in either arrival order', () => {
    const staleSub = {
      activeModel: 'gpt-6.2-sol',
      requestedModel: 'gpt-6.2-sol',
      modelDisplay: 'gpt-6.2-sol',
    };
    // Daemon `/model` switch emits usage.update with `{ model, contextWindow }` and no token counts:
    expect(
      resolveSubUsageUpdateDisplayModel(
        { model: 'gpt-6.2-astra', contextWindow: 258_000 },
        staleSub,
        'gpt-6.2-sol',
      ),
    ).toBe('gpt-6.2-astra');

    // Custom BYOK model names work equally:
    expect(
      resolveSubUsageUpdateDisplayModel(
        { model: 'deepseek-v3', contextWindow: 128_000 },
        staleSub,
        'gpt-6.2-sol',
      ),
    ).toBe('deepseek-v3');

    // Normal provider telemetry carrying token counts still respects authoritative sub metadata:
    expect(
      resolveSubUsageUpdateDisplayModel(
        { inputTokens: 1200, cacheTokens: 300, model: 'claude-opus-4-8' },
        { activeModel: 'opus[1M]', requestedModel: 'opus[1M]' },
        'claude-opus-4-8',
      ),
    ).toBe('opus[1M]');
  });

  it('detects authoritative sub-session model switches without disturbing unchanged sessions', () => {
    const first = collectSwitchedSubSessionModels(new Map(), [
      { sessionName: 'deck_sub_a', activeModel: 'gpt-6.2-sol', requestedModel: 'gpt-6.2-sol' },
      { sessionName: 'deck_sub_b', activeModel: 'opus[1M]', requestedModel: 'opus[1M]' },
    ]);
    expect(first.changed.size).toBe(0);

    const second = collectSwitchedSubSessionModels(first.nextTracked, [
      { sessionName: 'deck_sub_a', activeModel: 'gpt-6.2-astra', requestedModel: 'gpt-6.2-astra' },
      { sessionName: 'deck_sub_b', activeModel: 'opus[1M]', requestedModel: 'opus[1M]' },
    ]);
    expect([...second.changed.entries()]).toEqual([['deck_sub_a', 'gpt-6.2-astra']]);
    expect(second.changed.has('deck_sub_b')).toBe(false);
  });

  it('tracks pending daemon model switch overrides until authoritative metadata catches up or instance changes', () => {
    const sub = {
      sessionName: 'deck_sub_byok1',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 1,
      type: 'codex-sdk',
      activeModel: 'gpt-6.2-sol',
      requestedModel: 'gpt-6.2-sol',
      modelDisplay: 'gpt-6.2-sol',
    };

    const recorded = recordPendingDaemonModelSwitch(new Map(), 'deck_sub_byok1', 'gpt-6.2-astra', sub);
    expect(recorded.get('deck_sub_byok1')).toEqual({
      model: 'gpt-6.2-astra',
      sessionInstanceId: 'inst-1',
      runtimeEpoch: 1,
    });

    const overlaid = applyPendingDaemonModelSwitches([sub], recorded);
    expect(overlaid[0]).toMatchObject({
      activeModel: 'gpt-6.2-astra',
      requestedModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
    });

    // Stale frame on the same instance must NOT clear pending override
    const stillPending = reconcilePendingDaemonModelSwitches(recorded, [], [sub]);
    expect(stillPending.get('deck_sub_byok1')?.model).toBe('gpt-6.2-astra');

    // Converges cleanly once authoritative metadata arrives
    const converged = reconcilePendingDaemonModelSwitches(
      stillPending,
      [],
      [{ ...sub, activeModel: 'gpt-6.2-astra', requestedModel: 'gpt-6.2-astra', modelDisplay: 'gpt-6.2-astra' }],
    );
    expect(converged.size).toBe(0);

    // Instance replacement also clears stale pending override
    const replaced = reconcilePendingDaemonModelSwitches(
      stillPending,
      [],
      [{ ...sub, sessionInstanceId: 'inst-2' }],
    );
    expect(replaced.size).toBe(0);
  });

  it('rejects timeline events from mismatched sessionInstanceId/runtimeEpoch while preserving missing-field compatibility', () => {
    const target = { sessionInstanceId: 'inst-2', runtimeEpoch: 2 };
    expect(doesTimelineEventMatchSessionInstance({ sessionInstanceId: 'inst-2', runtimeEpoch: 2 }, target)).toBe(true);
    expect(doesTimelineEventMatchSessionInstance({ sessionInstanceId: 'inst-2', runtimeEpoch: '2' }, target)).toBe(true);
    expect(doesTimelineEventMatchSessionInstance({ sessionInstanceId: 'inst-1', runtimeEpoch: 1 }, target)).toBe(false);
    expect(doesTimelineEventMatchSessionInstance({ sessionInstanceId: 'inst-1' }, target)).toBe(false);
    expect(doesTimelineEventMatchSessionInstance({ runtimeEpoch: 1 }, target)).toBe(false);
    // Legacy frames omitting instance metadata stay compatible
    expect(doesTimelineEventMatchSessionInstance({}, target)).toBe(true);
    expect(doesTimelineEventMatchSessionInstance({ sessionInstanceId: 'inst-1' }, { sessionInstanceId: null, runtimeEpoch: null })).toBe(true);

    // recordPendingDaemonModelSwitch ignores mismatched instance events
    const sub = {
      sessionName: 'deck_sub_byok1',
      sessionInstanceId: 'inst-2',
      runtimeEpoch: 2,
      activeModel: 'gpt-6.2-astra',
      requestedModel: 'gpt-6.2-astra',
      modelDisplay: 'gpt-6.2-astra',
    };
    const rejected = recordPendingDaemonModelSwitch(
      new Map(),
      'deck_sub_byok1',
      'gpt-6.2-sol',
      sub,
      { sessionInstanceId: 'inst-1', runtimeEpoch: 1 },
    );
    expect(rejected.size).toBe(0);
  });
});
