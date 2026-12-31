import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASK_QUESTION_WAIT_MS } from '@shared/ask-question-timing.js';
import {
  ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY,
  ASK_QUESTION_DISMISS_STORAGE_KEY,
  MAX_PERSISTED_ASK_DISMISSALS,
  buildAskQuestionDismissScope,
  buildResolvedRecordsFromPersistedClosures,
  clearPersistedAskDismissals,
  findAskQuestionResolvedRecord,
  getPendingQuestionClosureDisposition,
  getPendingQuestionIdentityKey,
  getPendingQuestionKey,
  hasPendingQuestionIdentity,
  hashAskQuestionEventIdSync,
  loadPersistedAskDismissals,
  loadPersistedBlockingAskSuppressions,
  persistAskQuestionDismissal,
  persistBlockingAskSuppression,
  removePersistedBlockingAskSuppression,
  resolveLegacyToolOnlyAskTarget,
  shouldDismissBlockingQuestionOnUserMessage,
  shouldDismissPendingQuestion,
  stripLegacyBareToolAliases,
  upsertAskQuestionResolvedRecord,
  upsertAskQuestionResolvedRecordByTrackKey,
  ASK_QUESTION_STALE_GRACE_MS,
} from '../src/ask-question-dismiss.js';

const pending = { sessionName: 'deck_alpha_brain', askedAt: 1_000_000 };
const zeroWaitPending = { sessionName: 'deck_alpha_brain', askedAt: 1_000_000, waitMs: 0 };
const at = (ms: number) => pending.askedAt + ms;

describe('shouldDismissPendingQuestion (idle-driven)', () => {
  it('does NOT dismiss before waitMs + grace window even when the session goes idle immediately', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(5_000))).toBe(false);
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_WAIT_MS + ASK_QUESTION_STALE_GRACE_MS - 1))).toBe(false);
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_WAIT_MS + ASK_QUESTION_STALE_GRACE_MS))).toBe(true);
  });

  it('does NOT dismiss while the model is still working (not idle)', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: false }, at(ASK_QUESTION_WAIT_MS + 60_000))).toBe(false);
  });

  it('does NOT dismiss on an idle "blip" inside the grace window when waitMs=0', () => {
    expect(shouldDismissPendingQuestion(zeroWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(0))).toBe(false);
    expect(shouldDismissPendingQuestion(zeroWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_STALE_GRACE_MS - 1))).toBe(false);
    expect(shouldDismissPendingQuestion(zeroWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_STALE_GRACE_MS))).toBe(true);
  });

  it('does NOT dismiss for a different session going idle', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_other_brain', sessionIdle: true }, at(ASK_QUESTION_WAIT_MS + 60_000))).toBe(false);
  });

  it('is a no-op when there is no pending question', () => {
    expect(shouldDismissPendingQuestion(null, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_WAIT_MS + 60_000))).toBe(false);
  });

  it('honors explicit waitMs and custom grace window', () => {
    const shortWaitPending = { sessionName: 'deck_alpha_brain', askedAt: 1_000_000, waitMs: 5_000 };
    expect(shouldDismissPendingQuestion(shortWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(5_200), 300)).toBe(false);
    expect(shouldDismissPendingQuestion(shortWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(5_300), 300)).toBe(true);
    expect(shouldDismissPendingQuestion(zeroWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(400), 300)).toBe(true);
    expect(shouldDismissPendingQuestion(zeroWaitPending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(200), 300)).toBe(false);
  });
});

describe('getPendingQuestionKey & hasPendingQuestionIdentity', () => {
  it('uses distinct tool: and event: namespaces so empty toolUseId prompts key on eventId without collisions', () => {
    expect(getPendingQuestionKey('deck_alpha', 'call-1', 'evt-1')).toBe('deck_alpha\0tool:call-1');
    expect(getPendingQuestionKey('deck_alpha', '', 'evt-1')).toBe('deck_alpha\0event:evt-1');
    expect(getPendingQuestionKey('deck_alpha', '  ', 'evt-2')).toBe('deck_alpha\0event:evt-2');
    expect(getPendingQuestionKey('deck_alpha', 'x')).not.toBe(getPendingQuestionKey('deck_alpha', '', 'x'));
    expect(getPendingQuestionKey('deck_alpha', '', 'evt-a')).not.toBe(getPendingQuestionKey('deck_alpha', '', 'evt-b'));
    expect(getPendingQuestionKey('deck_alpha', '', '')).toBe('deck_alpha\0no-id');
  });

  it('tracks identity presence accurately', () => {
    expect(hasPendingQuestionIdentity('call-1')).toBe(true);
    expect(hasPendingQuestionIdentity('', 'evt-1')).toBe(true);
    expect(hasPendingQuestionIdentity('  ', '  ')).toBe(false);
    expect(hasPendingQuestionIdentity('')).toBe(false);
  });

  describe('persisted ask dismissal storage', () => {
    afterEach(() => {
      localStorage.clear();
      vi.restoreAllMocks();
    });

    it('persists and reloads dismissed/answered entries isolated by account and server scope', () => {
      const scopeA = buildAskQuestionDismissScope('user-1', 'srv-1');
      const scopeB = buildAskQuestionDismissScope('user-1', 'srv-2');
      const scopeOtherUser = buildAskQuestionDismissScope('user-2', 'srv-1');
      const key = getPendingQuestionKey('deck_sub_1', 'toolu_1', 'evt-1');

      persistAskQuestionDismissal(scopeA, key, 'dismissed');
      expect(loadPersistedAskDismissals(scopeA).get(key)).toBe('dismissed');
      expect(loadPersistedAskDismissals(scopeB).size).toBe(0);
      expect(loadPersistedAskDismissals(scopeOtherUser).size).toBe(0);

      // Upgrading from dismissed to answered sticks, and answered cannot be downgraded back to dismissed
      persistAskQuestionDismissal(scopeA, key, 'answered');
      expect(loadPersistedAskDismissals(scopeA).get(key)).toBe('answered');
      persistAskQuestionDismissal(scopeA, key, 'dismissed');
      expect(loadPersistedAskDismissals(scopeA).get(key)).toBe('answered');
      persistAskQuestionDismissal(scopeA, key, 'inline_dismissed');
      expect(loadPersistedAskDismissals(scopeA).get(key)).toBe('answered');

      // Upgrading from popup-dismissed ('d') to inline_dismissed ('i') sticks, and never downgrades back to 'd'
      const inlineKey = getPendingQuestionKey('deck_sub_1', 'toolu_inline', 'evt-inline');
      persistAskQuestionDismissal(scopeA, inlineKey, 'dismissed');
      expect(loadPersistedAskDismissals(scopeA).get(inlineKey)).toBe('dismissed');
      persistAskQuestionDismissal(scopeA, inlineKey, 'inline_dismissed');
      expect(loadPersistedAskDismissals(scopeA).get(inlineKey)).toBe('inline_dismissed');
      persistAskQuestionDismissal(scopeA, inlineKey, 'dismissed');
      expect(loadPersistedAskDismissals(scopeA).get(inlineKey)).toBe('inline_dismissed');
      persistAskQuestionDismissal(scopeA, inlineKey, 'answered');
      expect(loadPersistedAskDismissals(scopeA).get(inlineKey)).toBe('answered');
    });

    it('bounds persisted entries per scope by LRU order up to MAX_PERSISTED_ASK_DISMISSALS', () => {
      const scope = buildAskQuestionDismissScope('user-1', 'srv-1');
      for (let i = 0; i < MAX_PERSISTED_ASK_DISMISSALS + 5; i += 1) {
        persistAskQuestionDismissal(scope, `deck_sub_1:toolu_${i}`, 'dismissed');
      }
      const loaded = loadPersistedAskDismissals(scope);
      expect(loaded.size).toBe(MAX_PERSISTED_ASK_DISMISSALS);
      expect(loaded.has('deck_sub_1:toolu_0')).toBe(false);
      expect(loaded.has('deck_sub_1:toolu_4')).toBe(false);
      expect(loaded.has(`deck_sub_1:toolu_${MAX_PERSISTED_ASK_DISMISSALS + 4}`)).toBe(true);
    });

    it('clears persisted scopes by accountUserId or all accounts, and survives corrupt JSON / storage errors', () => {
      const scopeU1 = buildAskQuestionDismissScope('user-1', 'srv-1');
      const scopeU2 = buildAskQuestionDismissScope('user-2', 'srv-1');
      persistAskQuestionDismissal(scopeU1, 'k1', 'answered');
      persistAskQuestionDismissal(scopeU2, 'k2', 'dismissed');

      clearPersistedAskDismissals('user-1');
      expect(loadPersistedAskDismissals(scopeU1).size).toBe(0);
      expect(loadPersistedAskDismissals(scopeU2).get('k2')).toBe('dismissed');

      clearPersistedAskDismissals();
      expect(loadPersistedAskDismissals(scopeU2).size).toBe(0);

      localStorage.setItem(ASK_QUESTION_DISMISS_STORAGE_KEY, '{not-json');
      expect(loadPersistedAskDismissals(scopeU1).size).toBe(0);
      persistAskQuestionDismissal(scopeU1, 'k3', 'dismissed');
      expect(loadPersistedAskDismissals(scopeU1).get('k3')).toBe('dismissed');

      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('QuotaExceededError');
      });
      expect(() => persistAskQuestionDismissal(scopeU1, 'k4', 'dismissed')).not.toThrow();
    });
  });

  describe('shouldDismissBlockingQuestionOnUserMessage', () => {
    it('dismisses blocking pending question only for strictly newer user.message on the same session', () => {
      const blocking = { sessionName: 'deck_alpha_brain', toolUseId: 'toolu_1', eventId: 'evt-1' };
      // Prefer daemon askEventTs over client askedAt
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: 2_001 },
        2_000,
        5_000,
      )).toBe(true);
      // Pre-ask or equal-ts reordered user.message must NOT dismiss even if > client askedAt
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: 2_000 },
        2_000,
        1_000,
      )).toBe(false);
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: 1_999 },
        2_000,
        1_000,
      )).toBe(false);

      // Falls back to client askedAt when askEventTs is unavailable
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: 1_001 },
        undefined,
        1_000,
      )).toBe(true);
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: 1_000 },
        undefined,
        1_000,
      )).toBe(false);
    });

    it('preserves nonBlocking async questions, other sessions, and events without timestamps', () => {
      const asyncPq = { sessionName: 'deck_alpha_brain', toolUseId: 'codex-async-question:1', nonBlocking: true };
      expect(shouldDismissBlockingQuestionOnUserMessage(
        asyncPq,
        { sessionId: 'deck_alpha_brain', ts: 9_999 },
        1_000,
        1_000,
      )).toBe(false);

      const blocking = { sessionName: 'deck_alpha_brain', toolUseId: 'toolu_1' };
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_beta_brain', ts: 9_999 },
        1_000,
        1_000,
      )).toBe(false);
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: undefined },
        1_000,
        1_000,
      )).toBe(false);
      expect(shouldDismissBlockingQuestionOnUserMessage(
        blocking,
        { sessionId: 'deck_alpha_brain', ts: 9_999 },
        undefined,
        undefined,
      )).toBe(false);
      expect(shouldDismissBlockingQuestionOnUserMessage(
        { ...blocking, sawPostAskIdle: true },
        { sessionId: 'deck_alpha_brain', ts: 9_999 },
        1_000,
        1_000,
      )).toBe(false);
    });

    it('keeps blocking-only suppressions separate from explicit closure persistence', () => {
      localStorage.clear();
      const scopeA = buildAskQuestionDismissScope('u1', 'srv-1');
      const scopeB = buildAskQuestionDismissScope('u2', 'srv-1');
      const key = getPendingQuestionKey('deck_alpha_brain', 'toolu_preidle');

      expect(persistBlockingAskSuppression(scopeA, key)).toBe(true);
      expect(loadPersistedBlockingAskSuppressions(scopeA).has(key)).toBe(true);
      expect(loadPersistedBlockingAskSuppressions(scopeB).size).toBe(0);
      expect(loadPersistedAskDismissals(scopeA).size).toBe(0);
      expect(localStorage.getItem(ASK_QUESTION_DISMISS_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY)).toContain('toolu_preidle');

      removePersistedBlockingAskSuppression(scopeA, key);
      expect(loadPersistedBlockingAskSuppressions(scopeA).size).toBe(0);

      persistBlockingAskSuppression(scopeA, key);
      persistBlockingAskSuppression(scopeB, key);
      clearPersistedAskDismissals('u1');
      expect(loadPersistedBlockingAskSuppressions(scopeA).size).toBe(0);
      expect(loadPersistedBlockingAskSuppressions(scopeB).has(key)).toBe(true);
    });
  });

  describe('strict event-aware resolvedRecords matching', () => {
    it('matches event-only and oversized hash-only receipts onto dual-ID cards while isolating same-toolUseId different-eventId siblings', () => {
      const hugeEventId = `evt_${'h'.repeat(600)}`;
      const hugeHash = hashAskQuestionEventIdSync(hugeEventId);
      let records = upsertAskQuestionResolvedRecord(undefined, {
        sessionName: 'deck_s',
        toolUseId: 'tu-1',
        eventId: 'evt-q1',
        answer: 'one',
        disposition: 'answered',
        authoritative: true,
      }).map;
      records = upsertAskQuestionResolvedRecord(records, {
        sessionName: 'deck_s',
        eventId: 'evt-only-q3',
        answer: 'three',
        disposition: 'answered',
        authoritative: true,
      }).map;
      records = upsertAskQuestionResolvedRecord(records, {
        sessionName: 'deck_s',
        questionEventIdHash: hugeHash,
        answer: 'huge',
        disposition: 'answered',
        authoritative: true,
      }).map;
      records = upsertAskQuestionResolvedRecord(records, {
        sessionName: 'deck_s',
        toolUseId: 'tu-legacy',
        answer: 'legacy',
        disposition: 'answered',
      }).map;

      // Exact dual-ID matches q1, NEVER leaks to q2
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-1', 'evt-q1')?.answer).toBe('one');
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-1', 'evt-q2')).toBeUndefined();
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_s', 'tu-1', 'evt-q2', records)).toBeUndefined();

      // Event-only receipt matches dual-ID card with same eventId, NOT sibling
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-any', 'evt-only-q3')?.answer).toBe('three');
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-any', 'evt-only-q4')).toBeUndefined();

      // Oversized hash-only receipt matches dual-ID oversized card, NOT short eventId or different oversized eventId
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-huge', hugeEventId)?.answer).toBe('huge');
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-huge', 'short-evt')).toBeUndefined();
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-huge', `evt_${'x'.repeat(600)}`)).toBeUndefined();

      // Genuine tool-only legacy receipt still matches dual-ID card
      expect(findAskQuestionResolvedRecord(records, 'deck_s', 'tu-legacy', 'evt-leg-1')?.answer).toBe('legacy');
    });

    it('round-trips alias-free canonical persisted keys across 200B, 201B, 512B, 513B, pipe delimiter, multibyte UTF-8, and long toolUseIds', () => {
      const scope = buildAskQuestionDismissScope('user-rt', 'srv-rt')!;
      const cases = [
        { label: '200B eventId', toolUseId: 'tu-200', eventId: 'e'.repeat(200), siblingEventId: 'f'.repeat(200) },
        { label: '201B eventId', toolUseId: 'tu-201', eventId: 'e'.repeat(201), siblingEventId: 'f'.repeat(201) },
        { label: '512B eventId', toolUseId: 'tu-512', eventId: 'e'.repeat(512), siblingEventId: 'f'.repeat(512) },
        { label: '513B eventId', toolUseId: 'tu-513', eventId: 'e'.repeat(513), siblingEventId: 'f'.repeat(513) },
        { label: 'pipe delimiter eventId', toolUseId: 'tu-pipe', eventId: 'q|1', siblingEventId: 'q|2' },
        { label: 'multibyte UTF-8 >200B eventId', toolUseId: 'tu-utf8', eventId: '测'.repeat(80), siblingEventId: '试'.repeat(80) },
        { label: '201B toolUseId + eventId', toolUseId: 't'.repeat(201), eventId: 'evt-lt1', siblingToolUseId: 'u'.repeat(201) },
        { label: '513B toolUseId + eventId', toolUseId: 't'.repeat(513), eventId: 'evt-lt2', siblingToolUseId: 'u'.repeat(513) },
        { label: '513B toolUseId only (toolHash)', toolUseId: 'w'.repeat(513), eventId: undefined, siblingToolUseId: 'x'.repeat(513) },
      ];

      localStorage.removeItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
      for (const tc of cases) {
        const key = getPendingQuestionIdentityKey('deck_rt', tc.toolUseId, tc.eventId);
        expect(persistAskQuestionDismissal(scope, key, 'answered')).toBe(true);
      }

      const reloaded = buildResolvedRecordsFromPersistedClosures(loadPersistedAskDismissals(scope));
      for (const tc of cases) {
        expect(
          getPendingQuestionClosureDisposition(undefined, 'deck_rt', tc.toolUseId, tc.eventId, reloaded),
          tc.label,
        ).toBe('answered');
        if (tc.siblingEventId) {
          expect(
            getPendingQuestionClosureDisposition(undefined, 'deck_rt', tc.toolUseId, tc.siblingEventId, reloaded),
            `${tc.label} sibling event`,
          ).toBeUndefined();
        }
        if (tc.siblingToolUseId) {
          expect(
            getPendingQuestionClosureDisposition(undefined, 'deck_rt', tc.siblingToolUseId, tc.eventId, reloaded),
            `${tc.label} sibling tool`,
          ).toBeUndefined();
        }
      }
      // Wire short-event vs foreign hash-only isolation remains strict.
      const shortHash = hashAskQuestionEventIdSync('q-short');
      const wireHashOnly = upsertAskQuestionResolvedRecord(undefined, {
        sessionName: 'deck_rt',
        questionEventIdHash: shortHash,
        disposition: 'answered',
      }).map;
      expect(findAskQuestionResolvedRecord(wireHashOnly, 'deck_rt', 'tu-x', 'q-short')).toBeUndefined();
    });

    it('matches immediate local closures via upsertAskQuestionResolvedRecordByTrackKey before reload for pipe, 201B, 512B, 513B, and long toolUseIds', () => {
      const cases = [
        { toolUseId: 'tu-imm-pipe', eventId: 'q|1', siblingEventId: 'q|2' },
        { toolUseId: 'tu-imm-201', eventId: 'e'.repeat(201), siblingEventId: 'f'.repeat(201) },
        { toolUseId: 'tu-imm-512', eventId: 'e'.repeat(512), siblingEventId: 'f'.repeat(512) },
        { toolUseId: 'tu-imm-513', eventId: 'e'.repeat(513), siblingEventId: 'f'.repeat(513) },
        { toolUseId: 't'.repeat(201), eventId: 'evt-imm-lt', siblingToolUseId: 'u'.repeat(201) },
        { toolUseId: 'w'.repeat(513), eventId: undefined, siblingToolUseId: 'x'.repeat(513) },
      ];
      let liveMap: Map<string, import('../src/ask-question-dismiss.js').AskQuestionResolvedRecord> | undefined;
      for (const tc of cases) {
        const key = getPendingQuestionIdentityKey('deck_imm', tc.toolUseId, tc.eventId);
        const res = upsertAskQuestionResolvedRecordByTrackKey(liveMap, key, 'inline_dismissed');
        expect(res.changed).toBe(true);
        liveMap = res.map;
        expect(getPendingQuestionClosureDisposition(undefined, 'deck_imm', tc.toolUseId, tc.eventId, liveMap)).toBe('inline_dismissed');
        if (tc.siblingEventId) {
          expect(getPendingQuestionClosureDisposition(undefined, 'deck_imm', tc.toolUseId, tc.siblingEventId, liveMap)).toBeUndefined();
        }
        if (tc.siblingToolUseId) {
          expect(getPendingQuestionClosureDisposition(undefined, 'deck_imm', tc.siblingToolUseId, tc.eventId, liveMap)).toBeUndefined();
        }
      }
    });

    it('attributes legacy tool-only echoes safely without creating bare aliases once event-aware records exist', () => {
      const resolved = upsertAskQuestionResolvedRecord(undefined, {
        sessionName: 'deck_s',
        toolUseId: 'tu-1',
        eventId: 'evt-q1',
        disposition: 'answered',
      }).map;
      expect(resolveLegacyToolOnlyAskTarget({
        sessionName: 'deck_s',
        toolUseId: 'tu-1',
        openQuestions: [{ sessionName: 'deck_s', toolUseId: 'tu-1', eventId: 'evt-q2' }],
        resolvedRecords: resolved,
      })).toEqual({ kind: 'event', eventId: 'evt-q2' });
      expect(resolveLegacyToolOnlyAskTarget({
        sessionName: 'deck_s',
        toolUseId: 'tu-1',
        openQuestions: [],
        resolvedRecords: resolved,
      })).toEqual({ kind: 'event', eventId: 'evt-q1' });
      expect(resolveLegacyToolOnlyAskTarget({
        sessionName: 'deck_s',
        toolUseId: 'tu-1',
        openQuestions: [
          { sessionName: 'deck_s', toolUseId: 'tu-1', eventId: 'evt-a' },
          { sessionName: 'deck_s', toolUseId: 'tu-1', eventId: 'evt-b' },
        ],
        resolvedRecords: undefined,
      })).toEqual({ kind: 'skip' });
      expect(resolveLegacyToolOnlyAskTarget({
        sessionName: 'deck_s',
        toolUseId: 'tu-unseen',
        openQuestions: [],
        resolvedRecords: undefined,
      })).toEqual({ kind: 'legacy_unmatched' });
    });

    it('strips legacy bare and tool:-prefixed aliases and ignores dirty bare records once event-aware siblings exist', () => {
      const scope = buildAskQuestionDismissScope('user-1', 'srv-1')!;
      persistAskQuestionDismissal(scope, 'deck_s\0tu-dirty', 'answered');
      persistAskQuestionDismissal(scope, 'deck_s\0tool:tu-dirty', 'answered');
      persistAskQuestionDismissal(scope, getPendingQuestionIdentityKey('deck_s', 'tu-dirty', 'evt-q1'), 'answered');

      // Even before stripping, dirty persisted bare/tool: keys must never match sibling evt-q2.
      const dirtyRecords = buildResolvedRecordsFromPersistedClosures(loadPersistedAskDismissals(scope));
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_s', 'tu-dirty', 'evt-q1', dirtyRecords)).toBe('answered');
      expect(getPendingQuestionClosureDisposition(undefined, 'deck_s', 'tu-dirty', 'evt-q2', dirtyRecords)).toBeUndefined();
      expect(findAskQuestionResolvedRecord(dirtyRecords, 'deck_s', 'tu-dirty', 'evt-q2')).toBeUndefined();

      // Explicit strip removes both bare and tool:-prefixed aliases from maps & localStorage while keeping pair key.
      const closed = loadPersistedAskDismissals(scope);
      const submitted = new Map<string, string>([['deck_s\0tu-dirty', 'Yes'], ['deck_s\0tool:tu-dirty', 'Yes']]);
      const auth = new Set<string>(['deck_s\0tu-dirty', 'deck_s\0tool:tu-dirty']);
      const stripped = stripLegacyBareToolAliases({
        scope,
        sessionName: 'deck_s',
        toolUseId: 'tu-dirty',
        resolvedRecords: dirtyRecords,
        closedQuestions: closed,
        submittedAnswers: submitted,
        authoritativeQuestions: auth,
      });
      expect(stripped.changed).toBe(true);
      expect(stripped.resolvedRecords?.has('deck_s\0tu-dirty')).toBe(false);
      expect(stripped.resolvedRecords?.has('deck_s\0tool:tu-dirty')).toBe(false);
      expect(stripped.closedQuestions?.has('deck_s\0tu-dirty')).toBe(false);
      expect(stripped.closedQuestions?.has('deck_s\0tool:tu-dirty')).toBe(false);
      expect(stripped.submittedAnswers?.size).toBe(0);
      expect(stripped.authoritativeQuestions?.size).toBe(0);
      const afterStrip = loadPersistedAskDismissals(scope);
      expect(afterStrip.has('deck_s\0tu-dirty')).toBe(false);
      expect(afterStrip.has('deck_s\0tool:tu-dirty')).toBe(false);
      expect(afterStrip.get(getPendingQuestionIdentityKey('deck_s', 'tu-dirty', 'evt-q1'))).toBe('answered');
    });
  });
});
