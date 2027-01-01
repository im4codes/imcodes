/**
 * Integration tests for `mergeSessionListEntry` — the merge step that turns
 * a daemon `session_list` broadcast entry into the web's `SessionInfo`.
 *
 * Regression scope: the "Auto dropdown 自动跳回关闭状态" bug. Symptoms as
 * reported by the user (with screenshot): user enables supervised via the
 * Auto dropdown; the UI flashes back to "off" within ~1s even though the
 * PATCH succeeded and the daemon eventually persists the supervision
 * snapshot. Root cause: a stale daemon `session_list` broadcast arrives
 * between the optimistic UI update and the authoritative post-PATCH
 * broadcast, with `transportConfig` either empty `{}` or carrying
 * unrelated keys without `supervision`. The prior code coalesced with
 * `??`, treating `{}` and `{ k: v }` as truthy and wiping supervision.
 *
 * These tests live at the web integration boundary (post-refactor extract
 * of app.tsx's inline setSessions mapper) so the full merge contract is
 * verified end-to-end, not only the inner `mergeTransportConfigPreservingSupervision`.
 */
import { describe, expect, it } from 'vitest';
import {
  SUPERVISION_MODE,
  SUPERVISION_TRANSPORT_CONFIG_KEY,
  type SessionSupervisionSnapshot,
} from '@shared/supervision-config.js';
import {
  isNavigableMainSession,
  isSubSessionName,
  isWorkerSessionName,
  mergeSessionListEntry,
  parseMainSessionName,
  resolveSharedSessionProject,
  type IncomingSessionListEntry,
} from '../src/session-list-merge.js';
import type { SessionInfo } from '../src/types.js';

const BASE_INCOMING: IncomingSessionListEntry = {
  name: 'deck_proj_brain',
  project: 'proj',
  role: 'brain',
  agentType: 'codex-sdk',
  state: 'idle',
  runtimeType: 'transport',
};

const SUPERVISED_SNAPSHOT: SessionSupervisionSnapshot = {
  mode: SUPERVISION_MODE.SUPERVISED,
  backend: 'codex-sdk',
  model: 'gpt-5.3-codex-spark',
  timeoutMs: 12_000,
  promptVersion: 'supervision_decision_v1',
  maxParseRetries: 1,
};

function makeExisting(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    name: 'deck_proj_brain',
    project: 'proj',
    role: 'brain',
    agentType: 'codex-sdk',
    state: 'idle',
    runtimeType: 'transport',
    transportConfig: {
      [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
    },
    ...overrides,
  };
}

describe('mergeSessionListEntry — supervision preservation', () => {
  it('does not resurrect the old provider model from a sparse restart projection', () => {
    const merged = mergeSessionListEntry({ ...BASE_INCOMING, agentType: 'agy-sdk' }, makeExisting({
      requestedModel: 'gpt-6.1-sol', activeModel: 'gpt-6.1-sol', modelDisplay: 'gpt-6.1-sol',
    }));
    expect(merged.requestedModel).toBeUndefined();
    expect(merged.activeModel).toBeUndefined();
    expect(merged.modelDisplay).toBeUndefined();
  });
  it('accepts a new authoritative shared mode and preserves it when an older sparse snapshot omits it', () => {
    const projected = mergeSessionListEntry({
      ...BASE_INCOMING,
      sessionInstanceId: 'instance-new',
      runtimeEpoch: 'epoch-new',
      supervisionMode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    }, makeExisting({ supervisionMode: SUPERVISION_MODE.OFF }));
    expect(projected.supervisionMode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);

    const sparse = mergeSessionListEntry({
      ...BASE_INCOMING,
      sessionInstanceId: 'instance-new',
      runtimeEpoch: 'epoch-new',
    }, projected);
    expect(sparse.supervisionMode).toBe(SUPERVISION_MODE.SUPERVISED_AUDIT);
  });
  it('keeps daemon-provided error reason for error session list entries and clears it on recovery', () => {
    const errored = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'error',
      error: 'Restart loop detected: more than 3 restarts within 5 minutes',
    }, undefined);

    expect(errored.error).toBe('Restart loop detected: more than 3 restarts within 5 minutes');

    const recovered = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'idle',
    }, errored);

    expect(recovered.state).toBe('idle');
    expect(recovered.error).toBeNull();
  });

  it('preserves user-enabled supervision when daemon broadcasts an empty transportConfig', () => {
    const existing = makeExisting();

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      transportConfig: {},
    }, existing);

    expect(merged.transportConfig).toEqual({
      [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
    });
  });

  it('preserves supervision when broadcast omits the field entirely (undefined transportConfig)', () => {
    const existing = makeExisting();

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      // no transportConfig key at all — common in lean heartbeat snapshots
    }, existing);

    expect(merged.transportConfig).toEqual({
      [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
    });
  });

  it('preserves supervision while layering unrelated broadcast keys on top', () => {
    const existing = makeExisting();

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      transportConfig: { ccPreset: 'MiniMax', someServerOnlyKey: 'x' },
    }, existing);

    expect(merged.transportConfig).toMatchObject({
      ccPreset: 'MiniMax',
      someServerOnlyKey: 'x',
      [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
    });
  });

  it('preserves and updates qwen preset metadata from session_list broadcasts', () => {
    const existing = makeExisting({
      agentType: 'qwen',
      ccPreset: 'OldPreset',
      qwenModel: 'old-model',
    });

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'qwen',
      ccPreset: 'MiniMax',
      qwenModel: 'MiniMax-M2.7',
    }, existing);

    expect(merged.ccPreset).toBe('MiniMax');
    expect(merged.qwenModel).toBe('MiniMax-M2.7');

    const preserved = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'qwen',
    }, merged);

    expect(preserved.ccPreset).toBe('MiniMax');
    expect(preserved.qwenModel).toBe('MiniMax-M2.7');
  });

  it('replaces supervision with the broadcast value when daemon sends an authoritative snapshot', () => {
    const existing = makeExisting();
    const incomingOffSnapshot: SessionSupervisionSnapshot = {
      mode: SUPERVISION_MODE.OFF,
    } as SessionSupervisionSnapshot;

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      transportConfig: { [SUPERVISION_TRANSPORT_CONFIG_KEY]: incomingOffSnapshot },
    }, existing);

    expect(
      (merged.transportConfig as Record<string, unknown>)[SUPERVISION_TRANSPORT_CONFIG_KEY],
    ).toMatchObject({ mode: SUPERVISION_MODE.OFF });
  });

  it('returns null when neither side has transportConfig (no supervision to defend)', () => {
    const merged = mergeSessionListEntry(BASE_INCOMING, makeExisting({ transportConfig: null }));
    expect(merged.transportConfig).toBeNull();
  });

  it('full lifecycle: optimistic enable → stale empty broadcast → authoritative broadcast', () => {
    // Step 1: UI has no supervision yet.
    let state: SessionInfo = makeExisting({ transportConfig: null });

    // Step 2: user flips Auto → supervised. app.tsx's onTransportConfigSaved path
    // writes this to state optimistically (simulated here).
    state = {
      ...state,
      transportConfig: {
        [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
      },
    };

    // Step 3: a stale session_list broadcast from the daemon lands between
    // PATCH dispatch and the daemon's own upsert — transportConfig is `{}`.
    state = mergeSessionListEntry({ ...BASE_INCOMING, transportConfig: {} }, state);
    expect(state.transportConfig).toEqual({
      [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
    });

    // Step 4: the authoritative broadcast arrives with the persisted snapshot.
    state = mergeSessionListEntry({
      ...BASE_INCOMING,
      transportConfig: { [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT },
    }, state);
    expect(state.transportConfig).toEqual({
      [SUPERVISION_TRANSPORT_CONFIG_KEY]: SUPERVISED_SNAPSHOT,
    });

    // Step 5: user disables supervision → server PATCH → daemon broadcasts
    // { mode: 'off' }. That IS authoritative; merge must honor it.
    state = mergeSessionListEntry({
      ...BASE_INCOMING,
      transportConfig: { [SUPERVISION_TRANSPORT_CONFIG_KEY]: { mode: SUPERVISION_MODE.OFF } },
    }, state);
    expect(
      (state.transportConfig as Record<string, unknown>)[SUPERVISION_TRANSPORT_CONFIG_KEY],
    ).toMatchObject({ mode: SUPERVISION_MODE.OFF });
  });
});

describe('mergeSessionListEntry — general field behavior', () => {
  it('preserves an authoritative idle marker through the session-list refresh after a stale-turn ack', () => {
    const observedAt = 1_790_504_500_000;
    const existing = makeExisting({ authoritativeIdleAt: observedAt, state: 'idle' });

    const refreshedIdle = mergeSessionListEntry({ ...BASE_INCOMING, state: 'idle' }, existing);
    expect(refreshedIdle.authoritativeIdleAt).toBe(observedAt);

    const refreshedRunning = mergeSessionListEntry({ ...BASE_INCOMING, state: 'running' }, refreshedIdle);
    expect(refreshedRunning.authoritativeIdleAt).toBeUndefined();
  });

  it('copies incoming non-supervision fields across', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      label: 'Main Brain',
      modelDisplay: 'gpt-5.4',
      planLabel: 'Pro',
    }, makeExisting({ label: 'old', modelDisplay: 'old-model' }));

    expect(merged.label).toBe('Main Brain');
    expect(merged.modelDisplay).toBe('gpt-5.4');
    expect(merged.planLabel).toBe('Pro');
  });

  it('applies shared thinking switches and retains the last known value across sparse broadcasts', () => {
    let current=makeExisting({effort:'high',sharedState:{effectiveRole:'participant',status:'active'}});
    for(const effort of ['max','xhigh','medium'] as const) {
      current=mergeSessionListEntry({...BASE_INCOMING,effort},current);
      expect(current.effort).toBe(effort);
      current=mergeSessionListEntry(BASE_INCOMING,current);
      expect(current.effort).toBe(effort);
    }
  });

  it('falls back to existing for fields omitted by the broadcast', () => {
    const merged = mergeSessionListEntry(BASE_INCOMING, makeExisting({
      label: 'Main Brain',
      modelDisplay: 'gpt-5.4',
      effort: 'high',
      contextNamespace: { scope: 'personal', projectId: 'repo-existing' },
      contextNamespaceDiagnostics: ['namespace:existing'],
    }));

    expect(merged.label).toBe('Main Brain');
    expect(merged.modelDisplay).toBe('gpt-5.4');
    expect(merged.effort).toBe('high');
    expect(merged.contextNamespace).toEqual({ scope: 'personal', projectId: 'repo-existing' });
    expect(merged.contextNamespaceDiagnostics).toEqual(['namespace:existing']);
  });

  it('copies incoming context namespace for project-scoped memory tools', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      contextNamespace: { scope: 'personal', projectId: 'repo-current' },
      contextNamespaceDiagnostics: ['namespace:explicit'],
    }, makeExisting({
      contextNamespace: { scope: 'personal', projectId: 'repo-old' },
      contextNamespaceDiagnostics: ['namespace:old'],
    }));

    expect(merged.contextNamespace).toEqual({ scope: 'personal', projectId: 'repo-current' });
    expect(merged.contextNamespaceDiagnostics).toEqual(['namespace:explicit']);
  });

  it('preserves codex quota display when a transient broadcast omits or nulls it', () => {
    const existing = makeExisting({
      agentType: 'codex',
      planLabel: 'Pro',
      quotaLabel: '5h 22% 1h10m 4/6 14:40',
      quotaUsageLabel: 'legacy usage text',
      quotaMeta: {
        primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      },
    });

    const omitted = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'codex',
    }, existing);
    expect(omitted.planLabel).toBe('Pro');
    expect(omitted.quotaLabel).toBe('5h 22% 1h10m 4/6 14:40');
    expect(omitted.quotaUsageLabel).toBe('legacy usage text');
    expect(omitted.quotaMeta?.primary?.usedPercent).toBe(22);

    const nulled = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'codex',
      planLabel: null,
      quotaLabel: null,
      quotaUsageLabel: null,
      quotaMeta: null,
    }, existing);
    expect(nulled.planLabel).toBe('Pro');
    expect(nulled.quotaLabel).toBe('5h 22% 1h10m 4/6 14:40');
    expect(nulled.quotaUsageLabel).toBe('legacy usage text');
    expect(nulled.quotaMeta?.primary?.usedPercent).toBe(22);
  });

  it('preserves claude-code-sdk quota when a transient session_list omits it (no flicker)', () => {
    const existing = makeExisting({
      agentType: 'claude-code-sdk',
      planLabel: 'Max',
      quotaLabel: '5h 14% 4h27m 5/31 00:40 · 7d 45% 2d19h 6/2 16:00',
      quotaMeta: {
        primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 45, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
      },
    });
    // A buildSessionList pass where the /api/oauth/usage poll was null (idle /
    // 30-min throttle / transient): the daemon omits quota. The footer must keep
    // the last value, not flicker blank.
    const merged = mergeSessionListEntry({ ...BASE_INCOMING, agentType: 'claude-code-sdk' }, existing);
    expect(merged.quotaLabel).toBe('5h 14% 4h27m 5/31 00:40 · 7d 45% 2d19h 6/2 16:00');
    expect(merged.quotaMeta?.primary?.usedPercent).toBe(14);
    expect(merged.quotaMeta?.secondary?.usedPercent).toBe(45);
  });

  it('allows non-codex quota display to clear when daemon reports no quota', () => {
    const existing = makeExisting({
      agentType: 'qwen',
      planLabel: 'Free',
      quotaLabel: '1,000/day',
      quotaUsageLabel: 'today 5/1000',
      quotaMeta: {
        primary: { usedPercent: 5, windowDurationMins: 1440, resetsAt: 1_800_000_000 },
      },
    });

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'qwen',
      planLabel: null,
      quotaLabel: null,
      quotaUsageLabel: null,
      quotaMeta: null,
    }, existing);

    expect(merged.planLabel).toBeUndefined();
    expect(merged.quotaLabel).toBeUndefined();
    expect(merged.quotaUsageLabel).toBeUndefined();
    expect(merged.quotaMeta).toBeUndefined();
  });

  it('preserves and infers transport runtime type when a partial broadcast omits runtimeType', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      runtimeType: undefined,
      agentType: 'copilot-sdk',
    }, makeExisting({ agentType: 'copilot-sdk', runtimeType: 'transport' }));

    expect(merged.runtimeType).toBe('transport');
  });

  it('preserves pending messages when daemon reports a terminal state without structured queue evidence', () => {
    const existing = makeExisting({
      state: 'running',
      transportPendingMessages: ['pending one'],
      transportPendingMessageEntries: [{ clientMessageId: 'id-1', text: 'pending one' }],
    });

    const merged = mergeSessionListEntry({ ...BASE_INCOMING, state: 'idle' }, existing);

    expect(merged.transportPendingMessages).toEqual(['pending one']);
    expect(merged.transportPendingMessageEntries).toEqual([{ clientMessageId: 'id-1', text: 'pending one' }]);
  });

  it('keeps the existing pending queue on running state when broadcast omits it', () => {
    const existing = makeExisting({
      state: 'running',
      transportPendingMessages: ['pending one'],
      transportPendingMessageEntries: [{ clientMessageId: 'id-1', text: 'pending one' }],
    });

    const merged = mergeSessionListEntry({ ...BASE_INCOMING, state: 'running' }, existing);

    expect(merged.transportPendingMessages).toEqual(['pending one']);
    expect(merged.transportPendingMessageEntries).toEqual([{ clientMessageId: 'id-1', text: 'pending one' }]);
  });

  it('ignores legacy queued snapshots even when the daemon session state is idle', () => {
    const existing = makeExisting({
      state: 'running',
      transportPendingMessages: ['stale pending'],
      transportPendingMessageEntries: [{ clientMessageId: 'id-stale', text: 'stale pending' }],
    });

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'idle',
      transportPendingMessages: ['pending one'],
      transportPendingMessageEntries: [{ clientMessageId: 'id-1', text: 'pending one' }],
    }, existing);

    expect(merged.transportPendingMessages).toEqual(['stale pending']);
    expect(merged.transportPendingMessageEntries).toEqual([{ clientMessageId: 'id-stale', text: 'stale pending' }]);
  });

  it('ignores legacy empty arrays instead of clearing the existing queue', () => {
    const existing = makeExisting({
      state: 'running',
      transportPendingMessages: ['pending one'],
      transportPendingMessageEntries: [{ clientMessageId: 'id-1', text: 'pending one' }],
    });

    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'running',
      transportPendingMessages: [],
      transportPendingMessageEntries: [],
    }, existing);

    expect(merged.transportPendingMessages).toEqual(['pending one']);
    expect(merged.transportPendingMessageEntries).toEqual([{ clientMessageId: 'id-1', text: 'pending one' }]);
  });
});

describe('session navigation visibility', () => {
  it('parses main brain and worker session names without losing underscored project slugs', () => {
    expect(parseMainSessionName('deck_my_proj_brain')).toEqual({
      project: 'my_proj',
      role: 'brain',
    });
    expect(parseMainSessionName('deck_my_proj_w12')).toEqual({
      project: 'my_proj',
      role: 'w12',
    });
  });

  it('resolves a shared session\'s real project from its name, not the display title, when the owner labeled the session', () => {
    // A session-share's `title` is the session's own label when one is set —
    // it must never be mistaken for the project identifier (e.g. used to scope
    // cron-task visibility), or a labeled session's tasks silently disappear
    // for participants while the owner (whose UI never derives project this
    // way) still sees them fine.
    expect(resolveSharedSessionProject('deck_soft_dev_rules_brain', 'My Custom Label')).toBe('soft_dev_rules');
  });

  it('falls back to the title only when the session name does not match the deck_{project}_{role} convention', () => {
    expect(resolveSharedSessionProject('not-a-deck-session', 'Fallback Title')).toBe('Fallback Title');
    expect(resolveSharedSessionProject('not-a-deck-session', '')).toBe('not-a-deck-session');
  });

  it('identifies sub-sessions and worker main sessions as hidden from top-level navigation', () => {
    expect(isSubSessionName('deck_sub_abc123')).toBe(true);
    expect(isWorkerSessionName('deck_proj_w1')).toBe(true);
    expect(isNavigableMainSession({ name: 'deck_sub_abc123', role: 'brain' })).toBe(false);
    expect(isNavigableMainSession({ name: 'deck_proj_w1', role: 'w1' })).toBe(false);
    expect(isNavigableMainSession({ name: 'deck_proj_w1', role: 'brain' })).toBe(false);
  });

  it('keeps only brain sessions visible as independent top-level windows', () => {
    expect(isNavigableMainSession({ name: 'deck_proj_brain', role: 'brain' })).toBe(true);
    expect(isNavigableMainSession({ name: 'deck_proj_brain', role: 'w1' })).toBe(false);
    expect(isNavigableMainSession({ name: 'custom_session', role: 'brain' })).toBe(true);
  });
});

describe('mergeSessionListEntry — pending-queue version guard', () => {
  // Regression: UI/daemon queue desync. A `session_list` heartbeat can be
  // built before a drain but delivered after it. Without the version guard it
  // would replace the (correctly cleared) queue with its stale pre-drain
  // snapshot, resurrecting already-drained entries in the UI.
  const existing: SessionInfo = {
    name: 'deck_proj_brain',
    project: 'proj',
    role: 'brain',
    agentType: 'codex-sdk',
    state: 'running',
    runtimeType: 'transport',
    transportPendingMessages: [],
    transportPendingMessageEntries: [],
    transportPendingMessageVersion: 7,
  };

  it('ignores a stale snapshot (older version) and keeps the existing cleared queue', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'running',
      transportPendingMessages: ['stale one', 'stale two'],
      transportPendingMessageEntries: [
        { clientMessageId: 'm1', text: 'stale one' },
        { clientMessageId: 'm2', text: 'stale two' },
      ],
      transportPendingMessageVersion: 5, // older than existing (7)
    }, existing);
    expect(merged.transportPendingMessages).toEqual([]);
    expect(merged.transportPendingMessageEntries).toEqual([]);
    expect(merged.transportPendingMessageVersion).toBe(7);
  });

  it('ignores a newer legacy snapshot without structured queue identity', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'queued',
      transportPendingMessages: ['fresh one'],
      transportPendingMessageEntries: [{ clientMessageId: 'm9', text: 'fresh one' }],
      transportPendingMessageVersion: 9,
    }, existing);
    expect(merged.transportPendingMessageEntries).toEqual([]);
    expect(merged.transportPendingMessageVersion).toBe(7);
  });

  it('ignores an equal-version legacy snapshot without structured queue identity', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'queued',
      transportPendingMessages: ['v7 entry'],
      transportPendingMessageEntries: [{ clientMessageId: 'm7', text: 'v7 entry' }],
      transportPendingMessageVersion: 7,
    }, existing);
    expect(merged.transportPendingMessageEntries).toEqual([]);
    expect(merged.transportPendingMessageVersion).toBe(7);
  });

  it('rejects version 0 snapshots when the baseline is higher', () => {
    // After a provider restart the runtime version resets to 0; that snapshot
    // must win so the queue does not get stuck behind a stale-high baseline.
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'idle',
      transportPendingMessages: [],
      transportPendingMessageEntries: [],
      transportPendingMessageVersion: 0,
    }, existing);
    expect(merged.transportPendingMessageVersion).toBe(7);
  });

  it('rejects unversioned queue snapshots after a versioned baseline exists', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'queued',
      transportPendingMessages: ['legacy one'],
      transportPendingMessageEntries: [{ clientMessageId: 'mL', text: 'legacy one' }],
      // no transportPendingMessageVersion
    }, existing);
    expect(merged.transportPendingMessageEntries).toEqual(existing.transportPendingMessageEntries);
    // Baseline unchanged when the snapshot is unversioned.
    expect(merged.transportPendingMessageVersion).toBe(7);
  });
});

describe('mergeSessionListEntry — structured transport queue sync', () => {
  const existing: SessionInfo = {
    name: 'deck_proj_brain',
    project: 'proj',
    role: 'brain',
    agentType: 'codex-sdk',
    state: 'running',
    runtimeType: 'transport',
    queueEpoch: 'epoch-1',
    queueAuthorityId: 'authority-1',
    transportPendingMessageVersion: 3,
    transportPendingMessages: ['keep'],
    transportPendingMessageEntries: [{ clientMessageId: 'keep', text: 'keep' }],
    failedMessageEntries: [],
  };

  it('routes structured queue snapshots through the shared reducer and preserves multiline text', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'queued',
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      pendingMessageVersion: 4,
      pendingMessageEntries: [{ clientMessageId: 'msg-1', text: '  hello\n\nworld  ' }],
      failedMessageEntries: [{ clientMessageId: 'failed-1', text: 'failed text' }],
    }, existing);

    expect(merged.queueEpoch).toBe('epoch-1');
    expect(merged.queueAuthorityId).toBe('authority-1');
    expect(merged.transportPendingMessages).toEqual(['  hello\n\nworld  ']);
    expect(merged.transportPendingMessageEntries).toEqual([{ clientMessageId: 'msg-1', text: '  hello\n\nworld  ' }]);
    expect(merged.failedMessageEntries).toEqual([{ clientMessageId: 'failed-1', text: 'failed text' }]);
    expect(merged.transportPendingMessageVersion).toBe(4);
  });

  it('rejects same-epoch authority mismatch without falling back to legacy merge rules', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'queued',
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-2',
      pendingMessageVersion: 4,
      pendingMessageEntries: [{ clientMessageId: 'bad', text: 'must not apply' }],
    }, existing);

    expect(merged.queueAuthorityId).toBe('authority-1');
    expect(merged.transportPendingMessages).toEqual(['keep']);
    expect(merged.transportPendingMessageEntries).toEqual([{ clientMessageId: 'keep', text: 'keep' }]);
    expect(merged.transportPendingMessageVersion).toBe(3);
  });
});

describe('mergeSessionListEntry — activity generation fence', () => {
  it('keeps newer state and queue when an older refresh arrives', () => {
    const generation2 = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'running',
      activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 2 },
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      pendingMessageVersion: 2,
      pendingMessageEntries: [{ clientMessageId: 'new', text: 'new message' }],
    }, makeExisting({
      state: 'idle',
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      transportPendingMessageVersion: 1,
      transportPendingMessageEntries: [],
      transportPendingMessages: [],
    }));

    const stale = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'idle',
      activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 1 },
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      pendingMessageVersion: 1,
      pendingMessageEntries: [],
    }, generation2);

    expect(stale.state).toBe('running');
    expect(stale.activityGeneration).toEqual(generation2.activityGeneration);
    expect(stale.transportPendingMessageEntries).toEqual([{ clientMessageId: 'new', text: 'new message' }]);
    expect(stale.transportPendingMessageVersion).toBe(2);
  });

  it('preserves the generation fence when a refresh omits activityGeneration', () => {
    const existing = makeExisting({
      state: 'running',
      activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 4 },
    });
    const refreshed = mergeSessionListEntry({ ...BASE_INCOMING, state: 'idle' }, existing);
    expect(refreshed.activityGeneration).toEqual(existing.activityGeneration);
    // An omitted generation cannot prove that the row supersedes the newer
    // runtime generation; the fence remains available for subsequent frames.
    expect(refreshed.state).toBe('idle');
  });

  it('does not let opaque generation replace the fence before a later stale frame', () => {
    const generation2 = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'running',
      activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 2 },
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      pendingMessageVersion: 2,
      pendingMessageEntries: [{ clientMessageId: 'new', text: 'new message' }],
    }, makeExisting());
    const legacy = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'idle',
      activityGeneration: 'legacy-turn-id',
    }, generation2);
    expect(legacy.activityGeneration).toEqual(generation2.activityGeneration);

    const stale = mergeSessionListEntry({
      ...BASE_INCOMING,
      state: 'queued',
      activityGeneration: { scope: 'session', sessionName: 'deck_proj_brain', generation: 1 },
      queueEpoch: 'epoch-1',
      queueAuthorityId: 'authority-1',
      pendingMessageVersion: 1,
      pendingMessageEntries: [],
    }, legacy);
    expect(stale.activityGeneration).toEqual(generation2.activityGeneration);
    expect(stale.state).toBe('idle');
    expect(stale.transportPendingMessageEntries).toEqual([{ clientMessageId: 'new', text: 'new message' }]);
  });
});

describe('mergeSessionListEntry — supervision heartbeat projection', () => {
  it('accepts a valid schedule, preserves it across sparse rows, and applies explicit clear', () => {
    const armed = mergeSessionListEntry({
      ...BASE_INCOMING,
      supervisionHeartbeat: {
        state: 'armed', kind: 'waiting', nextHeartbeatAt: 20_000, updatedAt: 10_000,
      },
    }, undefined);
    expect(armed.supervisionHeartbeat).toEqual({
      state: 'armed', kind: 'waiting', nextHeartbeatAt: 20_000, updatedAt: 10_000,
    });

    expect(mergeSessionListEntry(BASE_INCOMING, armed).supervisionHeartbeat)
      .toEqual(armed.supervisionHeartbeat);
    expect(mergeSessionListEntry({
      ...BASE_INCOMING,
      supervisionHeartbeat: null,
    }, armed).supervisionHeartbeat).toBeNull();
  });

  it('fails closed instead of exposing malformed daemon schedule data', () => {
    const merged = mergeSessionListEntry({
      ...BASE_INCOMING,
      supervisionHeartbeat: {
        state: 'armed', kind: 'waiting', updatedAt: 10_000,
      },
    }, makeExisting({
      supervisionHeartbeat: { state: 'idle', updatedAt: 9_000 },
    }));
    expect(merged.supervisionHeartbeat).toBeNull();
  });

  it('preserves muse-code-sdk provider quota when a subsequent session_list entry temporarily omits it', () => {
    const withQuota = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'muse-code-sdk',
      quotaLabel: '5h 5% · 7d 20%',
      quotaMeta: {
        primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      },
    }, undefined);
    const sparse = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'muse-code-sdk',
    }, withQuota);
    expect(sparse.quotaLabel).toBe('5h 5% · 7d 20%');
    expect(sparse.quotaMeta).toEqual(withQuota.quotaMeta);
  });

  it('drops expired cached provider quota when an omitted-field session_list arrives after resetsAt while keeping quotaUsageLabel', () => {
    const expiredReset = Math.floor(Date.now() / 1000) - 3_600;
    const activeReset = Math.floor(Date.now() / 1000) + 5 * 86_400;
    const expiredSession = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'codex-sdk',
      quotaLabel: '7d 100% 11/20 21:54',
      quotaUsageLabel: '4/5',
      quotaMeta: {
        primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: expiredReset },
      },
    }, undefined);
    const afterOmit = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'codex-sdk',
    }, expiredSession);
    expect(afterOmit.quotaLabel).toBeUndefined();
    expect(afterOmit.quotaMeta).toBeUndefined();
    expect(afterOmit.quotaUsageLabel).toBe('4/5');

    // Partial expiry drops expired 5h and keeps active 7d
    const partialSession = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'claude-code-sdk',
      quotaLabel: '5h 80% 0m · 7d 33% 5d00h',
      quotaMeta: {
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: expiredReset },
        secondary: { usedPercent: 33, windowDurationMins: 10_080, resetsAt: activeReset },
      },
    }, undefined);
    const partialAfterOmit = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'claude-code-sdk',
    }, partialSession);
    expect(partialAfterOmit.quotaMeta?.primary).toBeUndefined();
    expect(partialAfterOmit.quotaMeta?.secondary?.usedPercent).toBe(33);
    expect(partialAfterOmit.quotaLabel).not.toContain('5h');
    expect(partialAfterOmit.quotaLabel).toContain('7d 33%');
  });

  it('preserves explicit reset-less quota labels for all providers and pure existing labels when omitted for same provider', () => {
    const qwenMerged = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'qwen',
      quotaLabel: '1,000/day',
      quotaUsageLabel: 'today 5/1000',
    }, undefined);
    expect(qwenMerged.quotaLabel).toBe('1,000/day');
    expect(qwenMerged.quotaUsageLabel).toBe('today 5/1000');

    const codexPureExisting = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'codex-sdk',
      quotaLabel: 'custom unlimited',
      quotaUsageLabel: '1/10',
    }, undefined);
    const codexAfterOmit = mergeSessionListEntry({
      ...BASE_INCOMING,
      agentType: 'codex-sdk',
    }, codexPureExisting);
    expect(codexAfterOmit.quotaLabel).toBe('custom unlimited');
    expect(codexAfterOmit.quotaUsageLabel).toBe('1/10');
  });
});
