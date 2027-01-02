import { describe, expect, it } from 'vitest';
import {
  DICTATION_DRAFT_MAX_CHARS,
  DICTATION_DRAFT_TTL_MS,
  deleteOwnedVoiceDictationDraft,
  deleteVoiceDictationDraft,
  deleteVoiceDictationRecoveryDraft,
  preserveConflictingVoiceDictationDraft,
  pruneExpiredVoiceDictationDrafts,
  readVoiceDictationDraft,
  readVoiceDictationRecoveryDraft,
  swapVoiceDictationDraftWithRecovery,
  voiceDictationDraftKey,
  voiceDictationRecoveryDraftKey,
  writeOwnedVoiceDictationDraft,
  writeVoiceDictationDraft,
  writeVoiceDictationRecoveryDraft,
} from '../src/voice-dictation-draft.js';
import { voiceNotepadDraftKey, writeVoiceNotepadDraft, readVoiceNotepadDraft } from '../src/voice-notepad.js';

function createMemoryStorage(options?: { failSetCalls?: number }): Storage {
  const map = new Map<string, string>();
  let remainingSetFails = options?.failSetCalls ?? 0;
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      if (remainingSetFails > 0) {
        remainingSetFails -= 1;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      map.set(key, value);
    },
  };
}

describe('voice-dictation-draft', () => {
  it('round-trips drafts per session scope and isolates sessions', () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;

    expect(writeVoiceDictationDraft({ scope: 'srv-1:session-a', text: 'hello alpha', source: 'overlay' }, storage, now)).toBe(true);
    expect(writeVoiceDictationDraft({ scope: 'srv-1:session-b', text: 'hello beta', source: 'inline' }, storage, now)).toBe(true);

    expect(readVoiceDictationDraft('srv-1:session-a', storage, now)).toEqual({
      version: 1,
      scope: 'srv-1:session-a',
      text: 'hello alpha',
      source: 'overlay',
      updatedAt: now,
    });
    expect(readVoiceDictationDraft('srv-1:session-b', storage, now)).toEqual({
      version: 1,
      scope: 'srv-1:session-b',
      text: 'hello beta',
      source: 'inline',
      updatedAt: now,
    });

    deleteVoiceDictationDraft('srv-1:session-a', storage);
    expect(readVoiceDictationDraft('srv-1:session-a', storage, now)).toBeNull();
    expect(readVoiceDictationDraft('srv-1:session-b', storage, now)?.text).toBe('hello beta');
  });

  it('never writes or reads when scope is null/empty (incognito)', () => {
    const storage = createMemoryStorage();
    expect(writeVoiceDictationDraft({ scope: null, text: 'secret', source: 'overlay' }, storage)).toBe(false);
    expect(writeVoiceDictationDraft({ scope: '', text: 'secret', source: 'inline' }, storage)).toBe(false);
    expect(storage.length).toBe(0);
    expect(readVoiceDictationDraft(null, storage)).toBeNull();
    expect(readVoiceDictationDraft('', storage)).toBeNull();
  });

  it('uses a distinct key from voice notepad drafts so they never collide', () => {
    const storage = createMemoryStorage();
    const scope = 'srv-1:meeting';
    const now = 1_700_000_000_000;

    expect(voiceDictationDraftKey(scope)).not.toBe(voiceNotepadDraftKey(scope));
    writeVoiceNotepadDraft({
      version: 1,
      scope,
      text: 'notepad transcript',
      segments: [],
      startedAt: now,
      updatedAt: now,
    }, storage);
    writeVoiceDictationDraft({ scope, text: 'regular dictation', source: 'overlay' }, storage, now);

    deleteVoiceDictationDraft(scope, storage);
    expect(readVoiceDictationDraft(scope, storage, now)).toBeNull();
    expect(readVoiceNotepadDraft(scope, storage)?.text).toBe('notepad transcript');
  });

  it('deletes whitespace-only writes and rejects expired drafts', () => {
    const storage = createMemoryStorage();
    const scope = 'srv-1:ttl';
    const start = 1_700_000_000_000;

    expect(writeVoiceDictationDraft({ scope, text: 'keep me', source: 'overlay' }, storage, start)).toBe(true);
    expect(readVoiceDictationDraft(scope, storage, start + DICTATION_DRAFT_TTL_MS)).not.toBeNull();
    expect(readVoiceDictationDraft(scope, storage, start + DICTATION_DRAFT_TTL_MS + 1)).toBeNull();
    expect(storage.getItem(voiceDictationDraftKey(scope))).toBeNull();

    expect(writeVoiceDictationDraft({ scope, text: 'draft', source: 'inline' }, storage, start)).toBe(true);
    expect(writeVoiceDictationDraft({ scope, text: '   ', source: 'inline' }, storage, start)).toBe(false);
    expect(storage.getItem(voiceDictationDraftKey(scope))).toBeNull();
  });

  it('bounds oversized text and prunes expired drafts on quota errors', () => {
    const storage = createMemoryStorage({ failSetCalls: 0 });
    const now = 1_700_000_000_000;
    const huge = 'a'.repeat(DICTATION_DRAFT_MAX_CHARS + 500);
    expect(writeVoiceDictationDraft({ scope: 'srv-1:big', text: huge, source: 'overlay' }, storage, now)).toBe(true);
    expect(readVoiceDictationDraft('srv-1:big', storage, now)?.text.length).toBe(DICTATION_DRAFT_MAX_CHARS);

    const quotaStorage = createMemoryStorage();
    writeVoiceDictationDraft({ scope: 'srv-1:old', text: 'stale', source: 'overlay' }, quotaStorage, now - DICTATION_DRAFT_TTL_MS - 100);
    const origSet = quotaStorage.setItem.bind(quotaStorage);
    let failedOnce = false;
    quotaStorage.setItem = (k, v) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      origSet(k, v);
    };
    expect(writeVoiceDictationDraft({ scope: 'srv-1:new', text: 'fresh', source: 'overlay' }, quotaStorage, now)).toBe(true);
    expect(readVoiceDictationDraft('srv-1:old', quotaStorage, now)).toBeNull();
    expect(readVoiceDictationDraft('srv-1:new', quotaStorage, now)?.text).toBe('fresh');
    expect(pruneExpiredVoiceDictationDrafts(quotaStorage, now + DICTATION_DRAFT_TTL_MS + 10)).toBe(1);
  });

  it('round-trips optional baseText and bounds it consistently', () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;
    const longBase = 'b'.repeat(DICTATION_DRAFT_MAX_CHARS + 200);
    expect(writeVoiceDictationDraft({
      scope: 'srv-1:base',
      text: 'existing appended',
      baseText: 'existing',
      source: 'overlay',
    }, storage, now)).toBe(true);
    expect(readVoiceDictationDraft('srv-1:base', storage, now)).toEqual({
      version: 1,
      scope: 'srv-1:base',
      text: 'existing appended',
      baseText: 'existing',
      source: 'overlay',
      updatedAt: now,
    });

    expect(writeVoiceDictationDraft({
      scope: 'srv-1:big-base',
      text: 'hello',
      baseText: longBase,
      source: 'inline',
    }, storage, now)).toBe(true);
    expect(readVoiceDictationDraft('srv-1:big-base', storage, now)?.baseText?.length).toBe(DICTATION_DRAFT_MAX_CHARS);
  });

  it('parks conflicting drafts into a separate bounded recovery slot and prunes both slots on TTL', () => {
    const storage = createMemoryStorage();
    const scope = 'srv-1:two-slot';
    const now = 1_700_000_000_000;

    expect(voiceDictationRecoveryDraftKey(scope)).not.toBe(voiceDictationDraftKey(scope));
    expect(voiceDictationRecoveryDraftKey(scope)).not.toBe(voiceNotepadDraftKey(scope));

    writeVoiceDictationDraft({
      scope,
      text: 'old draft appended',
      baseText: 'old draft',
      source: 'overlay',
    }, storage, now);

    // Matching baseline does not move active into recovery.
    expect(preserveConflictingVoiceDictationDraft(scope, 'old draft', undefined, storage, now)).toBeNull();
    expect(readVoiceDictationDraft(scope, storage, now)?.text).toBe('old draft appended');
    expect(readVoiceDictationRecoveryDraft(scope, storage, now)).toBeNull();

    // Conflicting incoming draft parks active into recovery and frees active slot.
    const parked = preserveConflictingVoiceDictationDraft(scope, 'new unrelated draft', undefined, storage, now);
    expect(parked?.text).toBe('old draft appended');
    expect(readVoiceDictationDraft(scope, storage, now)).toBeNull();
    expect(readVoiceDictationRecoveryDraft(scope, storage, now)?.text).toBe('old draft appended');

    // Deleting active draft never removes unresolved recovery draft.
    writeVoiceDictationDraft({ scope, text: 'new active', baseText: 'new unrelated draft', source: 'overlay' }, storage, now);
    deleteVoiceDictationDraft(scope, storage);
    expect(readVoiceDictationRecoveryDraft(scope, storage, now)?.text).toBe('old draft appended');

    // Incognito null scope is a strict no-op on recovery slot too.
    expect(writeVoiceDictationRecoveryDraft({ scope: null, text: 'secret', source: 'overlay' }, storage, now)).toBe(false);
    expect(readVoiceDictationRecoveryDraft(null, storage, now)).toBeNull();

    // Expired recovery draft is pruned cleanly.
    expect(pruneExpiredVoiceDictationDrafts(storage, now + DICTATION_DRAFT_TTL_MS + 10)).toBe(1);
    expect(readVoiceDictationRecoveryDraft(scope, storage, now + DICTATION_DRAFT_TTL_MS + 10)).toBeNull();

    // Explicit delete clears recovery slot.
    writeVoiceDictationRecoveryDraft({ scope, text: 'to discard', source: 'overlay' }, storage, now);
    deleteVoiceDictationRecoveryDraft(scope, storage);
    expect(readVoiceDictationRecoveryDraft(scope, storage, now)).toBeNull();
  });

  it('swaps two distinct drafts atomically and preserves recovery when active or recovery writes fail', () => {
    const scope = 'srv-1:swap';
    const now = 1_700_000_000_000;
    const storage = createMemoryStorage();

    writeVoiceDictationDraft({ scope, text: 'current unsent draft', baseText: 'base-a', source: 'overlay' }, storage, now);
    writeVoiceDictationRecoveryDraft({ scope, text: 'older unsent dictation', baseText: 'base-b', source: 'overlay' }, storage, now - 1000);

    // Atomic swap retains both drafts.
    const swapped = swapVoiceDictationDraftWithRecovery({
      scope,
      currentText: 'current unsent draft',
      currentBaseText: 'base-a',
      currentSource: 'overlay',
    }, storage, now + 100);
    expect(swapped.swapped).toBe(true);
    expect(swapped.active?.text).toBe('older unsent dictation');
    expect(swapped.recovery?.text).toBe('current unsent draft');
    expect(readVoiceDictationDraft(scope, storage, now + 100)?.text).toBe('older unsent dictation');
    expect(readVoiceDictationRecoveryDraft(scope, storage, now + 100)?.text).toBe('current unsent draft');

    // If active slot write fails with QuotaExceededError, recovery backup MUST NOT be deleted.
    const quotaActive = createMemoryStorage();
    writeVoiceDictationRecoveryDraft({ scope, text: 'sole backup', source: 'overlay' }, quotaActive, now);
    const origSetItem = quotaActive.setItem.bind(quotaActive);
    quotaActive.setItem = (k, v) => {
      if (k === voiceDictationDraftKey(scope)) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      origSetItem(k, v);
    };
    const failedActive = swapVoiceDictationDraftWithRecovery({
      scope,
      currentText: 'current text',
    }, quotaActive, now + 200);
    expect(failedActive.swapped).toBe(false);
    expect(readVoiceDictationRecoveryDraft(scope, quotaActive, now + 200)?.text).toBe('sole backup');

    // If recovery slot write fails mid-swap, active slot rolls back and recovery stays intact.
    const quotaRecovery = createMemoryStorage();
    writeVoiceDictationDraft({ scope, text: 'draft-1', baseText: 'b1', source: 'overlay' }, quotaRecovery, now);
    writeVoiceDictationRecoveryDraft({ scope, text: 'draft-2', baseText: 'b2', source: 'overlay' }, quotaRecovery, now);
    const origSetRecovery = quotaRecovery.setItem.bind(quotaRecovery);
    quotaRecovery.setItem = (k, v) => {
      if (k === voiceDictationRecoveryDraftKey(scope)) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      origSetRecovery(k, v);
    };
    const failedRecovery = swapVoiceDictationDraftWithRecovery({
      scope,
      currentText: 'draft-1',
      currentBaseText: 'b1',
    }, quotaRecovery, now + 300);
    expect(failedRecovery.swapped).toBe(false);
    expect(readVoiceDictationDraft(scope, quotaRecovery, now + 300)?.text).toBe('draft-1');
    expect(readVoiceDictationRecoveryDraft(scope, quotaRecovery, now + 300)?.text).toBe('draft-2');

    // Rebase promoted active draft onto the current session baseline so reload re-selects it.
    const rebasedStorage = createMemoryStorage();
    writeVoiceDictationDraft({ scope, text: 'draft-B', baseText: 'old-B-base', source: 'overlay' }, rebasedStorage, now);
    writeVoiceDictationRecoveryDraft({ scope, text: 'draft-A', baseText: 'old-A-base', source: 'overlay' }, rebasedStorage, now);
    const rebased = swapVoiceDictationDraftWithRecovery({
      scope,
      currentText: 'draft-B',
      currentBaseText: 'composer-C',
      promotedBaseText: 'composer-C',
    }, rebasedStorage, now + 400);
    expect(rebased.swapped).toBe(true);
    expect(readVoiceDictationDraft(scope, rebasedStorage, now + 400)?.baseText).toBe('composer-C');
    expect(readVoiceDictationRecoveryDraft(scope, rebasedStorage, now + 400)?.text).toBe('draft-B');

    // If editor holds a third distinct text C while active holds A and recovery holds B,
    // refuse to overwrite A so neither persisted dictation is lost.
    const threeWay = swapVoiceDictationDraftWithRecovery({
      scope,
      currentText: 'composer-C',
      currentBaseText: 'composer-C',
      promotedBaseText: 'composer-C',
    }, rebasedStorage, now + 500);
    expect(threeWay.swapped).toBe(false);
    expect(threeWay.blockedByDistinctActive).toBe(true);
    expect(readVoiceDictationDraft(scope, rebasedStorage, now + 500)?.text).toBe('draft-A');
    expect(readVoiceDictationRecoveryDraft(scope, rebasedStorage, now + 500)?.text).toBe('draft-B');

    // Owned write/delete protect foreign active drafts even when both share the rebased baseline.
    expect(writeOwnedVoiceDictationDraft({
      scope,
      text: 'C-edited',
      baseText: 'composer-C',
      source: 'overlay',
    }, rebasedStorage, now + 600)).toBe(false);
    expect(readVoiceDictationDraft(scope, rebasedStorage, now + 600)?.text).toBe('draft-A');
    expect(readVoiceDictationRecoveryDraft(scope, rebasedStorage, now + 600)?.text).toBe('draft-B');

    expect(deleteOwnedVoiceDictationDraft({
      scope,
      currentText: 'C-edited',
      baseText: 'composer-C',
    }, rebasedStorage, now + 700)).toBe(false);
    expect(readVoiceDictationDraft(scope, rebasedStorage, now + 700)?.text).toBe('draft-A');
    expect(readVoiceDictationRecoveryDraft(scope, rebasedStorage, now + 700)?.text).toBe('draft-B');

    // Owned write/delete succeed when caller owns the active draft, leaving recovery intact.
    expect(writeOwnedVoiceDictationDraft({
      scope,
      text: 'draft-A-v2',
      ownedText: 'draft-A',
      baseText: 'composer-C',
      source: 'overlay',
    }, rebasedStorage, now + 800)).toBe(true);
    expect(readVoiceDictationDraft(scope, rebasedStorage, now + 800)?.text).toBe('draft-A-v2');
    expect(deleteOwnedVoiceDictationDraft({
      scope,
      ownedText: 'draft-A-v2',
    }, rebasedStorage, now + 900)).toBe(true);
    expect(readVoiceDictationDraft(scope, rebasedStorage, now + 900)).toBeNull();
    expect(readVoiceDictationRecoveryDraft(scope, rebasedStorage, now + 900)?.text).toBe('draft-B');

    // When recovery is empty, writing an incompatible draft parks the displaced active draft first.
    const parkStorage = createMemoryStorage();
    writeVoiceDictationDraft({ scope, text: 'older-active', baseText: 'old-base', source: 'overlay' }, parkStorage, now);
    expect(writeOwnedVoiceDictationDraft({
      scope,
      text: 'new-unrelated',
      baseText: 'new-base',
      source: 'inline',
    }, parkStorage, now + 100)).toBe(true);
    expect(readVoiceDictationDraft(scope, parkStorage, now + 100)?.text).toBe('new-unrelated');
    expect(readVoiceDictationRecoveryDraft(scope, parkStorage, now + 100)?.text).toBe('older-active');
  });

  it('ignores malformed JSON or mismatched scope entries', () => {
    const storage = createMemoryStorage();
    storage.setItem(voiceDictationDraftKey('srv-1:bad'), '{not json');
    expect(readVoiceDictationDraft('srv-1:bad', storage)).toBeNull();
    storage.setItem(
      voiceDictationDraftKey('srv-1:mismatch'),
      JSON.stringify({ version: 1, scope: 'srv-1:other', text: 'wrong', source: 'overlay', updatedAt: Date.now() }),
    );
    expect(readVoiceDictationDraft('srv-1:mismatch', storage)).toBeNull();
  });
});
