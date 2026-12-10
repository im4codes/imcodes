import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_QUESTION_DISMISS_STORAGE_KEY,
  MAX_PERSISTED_ASK_DISMISSALS,
  buildAskQuestionDismissScope,
  clearPersistedAskDismissals,
  shouldDismissPendingQuestion,
  getPendingQuestionKey,
  hasPendingQuestionIdentity,
  loadPersistedAskDismissals,
  persistAskQuestionDismissal,
  ASK_QUESTION_STALE_GRACE_MS,
} from '../src/ask-question-dismiss.js';

const pending = { sessionName: 'deck_alpha_brain', askedAt: 1_000_000 };
const at = (ms: number) => pending.askedAt + ms;

describe('shouldDismissPendingQuestion (idle-driven)', () => {
  it('dismisses when the session goes idle after the grace window', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(5000))).toBe(true);
  });

  it('does NOT dismiss while the model is still working (not idle)', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: false }, at(60_000))).toBe(false);
  });

  it('does NOT dismiss on an idle "blip" inside the grace window', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(0))).toBe(false);
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_STALE_GRACE_MS))).toBe(false);
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(ASK_QUESTION_STALE_GRACE_MS + 1))).toBe(true);
  });

  it('does NOT dismiss for a different session going idle', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_other_brain', sessionIdle: true }, at(60_000))).toBe(false);
  });

  it('is a no-op when there is no pending question', () => {
    expect(shouldDismissPendingQuestion(null, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(60_000))).toBe(false);
  });

  it('honors a custom grace window', () => {
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(400), 300)).toBe(true);
    expect(shouldDismissPendingQuestion(pending, { sessionId: 'deck_alpha_brain', sessionIdle: true }, at(200), 300)).toBe(false);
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
});
