import { describe, expect, it } from 'vitest';
import {
  deleteLegacyToolResolution,
  matchStagedLegacyResolutionForQuestion,
  matchStagedLegacyResolutionsForCandidates,
  peekLegacyToolResolution,
  shouldInheritStagedLegacyResolution,
  stageLegacyToolResolution,
  type PendingLegacyToolResolutionStore,
} from '../src/ask-question-legacy-staging.js';
import { upsertAskQuestionResolvedRecord } from '../src/ask-question-dismiss.js';
import {
  collectHistoryAskQuestionSnapshot,
  resolveSnapshotAskEventTs,
  resolveSnapshotAskKind,
} from '../src/find-pending-question.js';

describe('ask-question-legacy-staging', () => {
  it('stages, merges (answered wins), enforces bounded LRU cap, and deletes per scope', () => {
    const store: PendingLegacyToolResolutionStore = new Map();
    stageLegacyToolResolution(store, 'u1\0s1', {
      sessionName: 'deck_a',
      toolUseId: 't1',
      disposition: 'inline_dismissed',
      resolvedAt: 1000,
    }, 2);
    stageLegacyToolResolution(store, 'u1\0s1', {
      sessionName: 'deck_a',
      toolUseId: 't1',
      answer: 'Yes',
      disposition: 'answered',
      resolvedAt: 1200,
    }, 2);
    expect(peekLegacyToolResolution(store, 'u1\0s1', 'deck_a', 't1')).toEqual({
      sessionName: 'deck_a',
      toolUseId: 't1',
      answer: 'Yes',
      disposition: 'answered',
      resolvedAt: 1200,
    });
    expect(peekLegacyToolResolution(store, 'u1\0s2', 'deck_a', 't1')).toBeUndefined();
    expect(peekLegacyToolResolution(store, 'u2\0s1', 'deck_a', 't1')).toBeUndefined();

    // LRU cap evicts oldest entry in scope.
    stageLegacyToolResolution(store, 'u1\0s1', { sessionName: 'deck_a', toolUseId: 't2', disposition: 'answered', resolvedAt: 1300 }, 2);
    stageLegacyToolResolution(store, 'u1\0s1', { sessionName: 'deck_a', toolUseId: 't3', disposition: 'answered', resolvedAt: 1400 }, 2);
    expect(peekLegacyToolResolution(store, 'u1\0s1', 'deck_a', 't1')).toBeUndefined();
    expect(peekLegacyToolResolution(store, 'u1\0s1', 'deck_a', 't2')?.resolvedAt).toBe(1300);
    expect(peekLegacyToolResolution(store, 'u1\0s1', 'deck_a', 't3')?.resolvedAt).toBe(1400);

    deleteLegacyToolResolution(store, 'u1\0s1', 'deck_a', 't2');
    deleteLegacyToolResolution(store, 'u1\0s1', 'deck_a', 't3');
    expect(store.size).toBe(0);
  });

  it('inherits staged resolution only when proven to be the same settlement', () => {
    const staged = {
      sessionName: 'deck_a',
      toolUseId: 't1',
      answer: 'Yes',
      disposition: 'answered' as const,
      resolvedAt: 8_000,
    };
    expect(shouldInheritStagedLegacyResolution(staged, { resolvedAt: 8_000 })).toBe(true);
    expect(shouldInheritStagedLegacyResolution(staged, { resolvedAt: 10_000 })).toBe(false);
    expect(shouldInheritStagedLegacyResolution(staged, { resolvedAt: undefined })).toBe(false);
    expect(shouldInheritStagedLegacyResolution(staged, { resolvedAt: 10_000, explicitlyPaired: true })).toBe(true);
    expect(shouldInheritStagedLegacyResolution({ ...staged, resolvedAt: undefined }, { resolvedAt: 8_000 })).toBe(false);
    expect(shouldInheritStagedLegacyResolution(undefined, { resolvedAt: 8_000, explicitlyPaired: true })).toBe(false);
  });

  it('matches only a unique preceding candidate with no existing event-aware record', () => {
    const store: PendingLegacyToolResolutionStore = new Map();
    const scope = 'u1\0s1';
    stageLegacyToolResolution(store, scope, {
      sessionName: 'deck_a',
      toolUseId: 't-amb',
      answer: 'Old',
      disposition: 'answered',
      resolvedAt: 5_000,
    });
    // Two preceding candidates -> ambiguous, keep staged.
    expect(matchStagedLegacyResolutionsForCandidates({
      store,
      scope,
      sessionName: 'deck_a',
      candidates: [
        { toolUseId: 't-amb', eventId: 'q1', eventTs: 3_000 },
        { toolUseId: 't-amb', eventId: 'q2', eventTs: 4_000 },
      ],
      resolvedRecords: undefined,
    })).toEqual([]);
    expect(peekLegacyToolResolution(store, scope, 'deck_a', 't-amb')).toBeDefined();

    // Newer question after resolvedAt -> do not consume staged.
    expect(matchStagedLegacyResolutionForQuestion({
      store,
      scope,
      sessionName: 'deck_a',
      toolUseId: 't-amb',
      eventId: 'q-later',
      eventTs: 6_000,
      resolvedRecords: undefined,
    })).toBeUndefined();
    expect(peekLegacyToolResolution(store, scope, 'deck_a', 't-amb')).toBeDefined();

    // Existing event-aware record -> do not consume staged.
    const existing = upsertAskQuestionResolvedRecord(undefined, {
      sessionName: 'deck_a',
      toolUseId: 't-amb',
      eventId: 'q-existing',
      disposition: 'inline_dismissed',
    }).map;
    expect(matchStagedLegacyResolutionForQuestion({
      store,
      scope,
      sessionName: 'deck_a',
      toolUseId: 't-amb',
      eventId: 'q1',
      eventTs: 3_000,
      resolvedRecords: existing,
    })).toBeUndefined();
    expect(peekLegacyToolResolution(store, scope, 'deck_a', 't-amb')).toBeDefined();

    // Unique preceding candidate when q2 is strictly after resolvedAt -> consumes q1 only.
    const matched = matchStagedLegacyResolutionsForCandidates({
      store,
      scope,
      sessionName: 'deck_a',
      candidates: [
        { toolUseId: 't-amb', eventId: 'q1', eventTs: 3_000 },
        { toolUseId: 't-amb', eventId: 'q2', eventTs: 6_000 },
      ],
      resolvedRecords: undefined,
    });
    expect(matched).toEqual([{
      toolUseId: 't-amb',
      eventId: 'q1',
      staged: { sessionName: 'deck_a', toolUseId: 't-amb', answer: 'Old', disposition: 'answered', resolvedAt: 5_000 },
    }]);
    expect(peekLegacyToolResolution(store, scope, 'deck_a', 't-amb')).toBeUndefined();
  });

  it('prefers per-event ts and kind over tool-level entries in multi-event snapshots', () => {
    const snap = collectHistoryAskQuestionSnapshot([
      {
        eventId: 'q1',
        sessionId: 'deck_a',
        type: 'ask.question',
        ts: 1_000,
        payload: { toolUseId: 't-shared', nonBlocking: true, mcpAskUser: true, questions: [{ question: 'Q1?' }] },
      },
      {
        eventId: 'q2',
        sessionId: 'deck_a',
        type: 'ask.question',
        ts: 3_000,
        payload: { toolUseId: 't-shared', nonBlocking: true, questions: [{ question: 'Q2?' }] },
      },
      {
        eventId: 'q2',
        sessionId: 'deck_a',
        type: 'ask.question',
        ts: 1_500,
        payload: { toolUseId: 't-other', nonBlocking: true, mcpAskUser: true, questions: [{ question: 'OtherQ2?' }] },
      },
    ]);
    expect(resolveSnapshotAskEventTs(snap, 't-shared', 'q1')).toBe(1_000);
    expect(resolveSnapshotAskEventTs(snap, 't-shared', 'q2')).toBe(3_000);
    expect(resolveSnapshotAskEventTs(snap, 't-other', 'q2')).toBe(1_500);
    expect(resolveSnapshotAskKind(snap, 't-shared', 'q1')).toBe('mcp');
    expect(resolveSnapshotAskKind(snap, 't-shared', 'q2')).toBe('native');
    expect(resolveSnapshotAskKind(snap, 't-other', 'q2')).toBe('mcp');
    // Fallback to tool-level entry when eventId is omitted.
    expect(resolveSnapshotAskEventTs(snap, 't-shared')).toBe(3_000);
    expect(resolveSnapshotAskKind(snap, 't-shared')).toBe('native');
  });
});
