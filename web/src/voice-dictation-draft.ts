/**
 * Crash-safe local draft backup for standard (non-notepad) voice dictation.
 *
 * Uses localStorage instead of sessionStorage because iOS WKWebView discards
 * sessionStorage when the WebContent process terminates and reloads. Keys are
 * strictly distinct from Voice Notepad drafts so the two features never collide.
 */

export const DICTATION_DRAFT_SAVE_INTERVAL_MS = 1500;
export const DICTATION_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const DICTATION_DRAFT_MAX_CHARS = 50_000;

const DICTATION_DRAFT_KEY_PREFIX = 'imcodes_voice_dictation_draft_v1:';
const DICTATION_RECOVERY_KEY_PREFIX = 'imcodes_voice_dictation_recovery_v1:';

export type VoiceDictationDraftSource = 'overlay' | 'inline';

export interface VoiceDictationDraft {
  version: 1;
  scope: string;
  text: string;
  /** Pre-dictation composer draft baseline so reloads can tell whether sessionStorage is stale. */
  baseText?: string;
  source: VoiceDictationDraftSource;
  updatedAt: number;
}

export function voiceDictationDraftKey(scope: string): string {
  return `${DICTATION_DRAFT_KEY_PREFIX}${scope}`;
}

export function voiceDictationRecoveryDraftKey(scope: string): string {
  return `${DICTATION_RECOVERY_KEY_PREFIX}${scope}`;
}

function isAnyDictationKey(key: string): boolean {
  return key.startsWith(DICTATION_DRAFT_KEY_PREFIX) || key.startsWith(DICTATION_RECOVERY_KEY_PREFIX);
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isDraftSource(value: unknown): value is VoiceDictationDraftSource {
  return value === 'overlay' || value === 'inline';
}

function parseDraft(raw: string, expectedScope?: string): VoiceDictationDraft | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const draft = parsed as Partial<VoiceDictationDraft> | null;
  if (
    !draft
    || draft.version !== 1
    || typeof draft.scope !== 'string'
    || !draft.scope
    || (expectedScope !== undefined && draft.scope !== expectedScope)
    || typeof draft.text !== 'string'
    || !draft.text.trim()
    || !isDraftSource(draft.source)
    || typeof draft.updatedAt !== 'number'
    || !Number.isFinite(draft.updatedAt)
  ) {
    return null;
  }
  const baseText = typeof draft.baseText === 'string'
    ? (draft.baseText.length > DICTATION_DRAFT_MAX_CHARS
      ? draft.baseText.slice(0, DICTATION_DRAFT_MAX_CHARS)
      : draft.baseText)
    : undefined;
  return {
    version: 1,
    scope: draft.scope,
    text: draft.text.length > DICTATION_DRAFT_MAX_CHARS
      ? draft.text.slice(0, DICTATION_DRAFT_MAX_CHARS)
      : draft.text,
    ...(baseText !== undefined ? { baseText } : {}),
    source: draft.source,
    updatedAt: draft.updatedAt,
  };
}

export function pruneExpiredVoiceDictationDrafts(
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): number {
  if (!storage) return 0;
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !isAnyDictationKey(key)) continue;
      const raw = storage.getItem(key);
      if (!raw) {
        toRemove.push(key);
        continue;
      }
      const parsed = parseDraft(raw);
      if (!parsed || now - parsed.updatedAt > DICTATION_DRAFT_TTL_MS) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      storage.removeItem(key);
    }
  } catch {
    return toRemove.length;
  }
  return toRemove.length;
}

function readSlot(
  keyFn: (scope: string) => string,
  scope: string | null | undefined,
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): VoiceDictationDraft | null {
  if (!scope || !storage) return null;
  const key = keyFn(scope);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  const parsed = parseDraft(raw, scope);
  if (!parsed || now - parsed.updatedAt > DICTATION_DRAFT_TTL_MS) {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore cleanup errors */
    }
    return null;
  }
  return parsed;
}

function writeSlot(
  keyFn: (scope: string) => string,
  input: {
    scope: string | null | undefined;
    text: string;
    baseText?: string;
    source: VoiceDictationDraftSource;
  },
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): boolean {
  if (!input.scope || !storage) return false;
  const key = keyFn(input.scope);
  if (!input.text.trim()) {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore cleanup errors */
    }
    return false;
  }
  const boundedText = input.text.length > DICTATION_DRAFT_MAX_CHARS
    ? input.text.slice(0, DICTATION_DRAFT_MAX_CHARS)
    : input.text;
  const boundedBaseText = input.baseText !== undefined
    ? (input.baseText.length > DICTATION_DRAFT_MAX_CHARS
      ? input.baseText.slice(0, DICTATION_DRAFT_MAX_CHARS)
      : input.baseText)
    : undefined;
  const payload = JSON.stringify({
    version: 1,
    scope: input.scope,
    text: boundedText,
    ...(boundedBaseText !== undefined ? { baseText: boundedBaseText } : {}),
    source: input.source,
    updatedAt: now,
  } satisfies VoiceDictationDraft);
  try {
    storage.setItem(key, payload);
    return true;
  } catch {
    // Reclaim stale/expired entries once on quota failure before giving up.
    pruneExpiredVoiceDictationDrafts(storage, now);
    try {
      storage.setItem(key, payload);
      return true;
    } catch {
      return false;
    }
  }
}

function deleteSlot(
  keyFn: (scope: string) => string,
  scope: string | null | undefined,
  storage: Storage | null = defaultStorage(),
): void {
  if (!scope || !storage) return;
  try {
    storage.removeItem(keyFn(scope));
  } catch {
    /* ignore cleanup errors */
  }
}

export function readVoiceDictationDraft(
  scope: string | null | undefined,
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): VoiceDictationDraft | null {
  return readSlot(voiceDictationDraftKey, scope, storage, now);
}

export function writeVoiceDictationDraft(
  input: {
    scope: string | null | undefined;
    text: string;
    baseText?: string;
    source: VoiceDictationDraftSource;
  },
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): boolean {
  return writeSlot(voiceDictationDraftKey, input, storage, now);
}

export function deleteVoiceDictationDraft(
  scope: string | null | undefined,
  storage: Storage | null = defaultStorage(),
): void {
  deleteSlot(voiceDictationDraftKey, scope, storage);
}

export function readVoiceDictationRecoveryDraft(
  scope: string | null | undefined,
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): VoiceDictationDraft | null {
  return readSlot(voiceDictationRecoveryDraftKey, scope, storage, now);
}

export function writeVoiceDictationRecoveryDraft(
  input: {
    scope: string | null | undefined;
    text: string;
    baseText?: string;
    source: VoiceDictationDraftSource;
  },
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): boolean {
  return writeSlot(voiceDictationRecoveryDraftKey, input, storage, now);
}

export function deleteVoiceDictationRecoveryDraft(
  scope: string | null | undefined,
  storage: Storage | null = defaultStorage(),
): void {
  deleteSlot(voiceDictationRecoveryDraftKey, scope, storage);
}

/**
 * When the active draft slot holds unsent dictation from a different baseline
 * than the incoming composer/handoff text, park it in the separate recovery slot
 * so ordinary edits, new dictations, and sends never overwrite or erase it.
 */
export function preserveConflictingVoiceDictationDraft(
  scope: string | null | undefined,
  incomingText: string,
  incomingBaseText?: string,
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): VoiceDictationDraft | null {
  if (!scope || !storage) return null;
  const existingRecovery = readVoiceDictationRecoveryDraft(scope, storage, now);
  const active = readVoiceDictationDraft(scope, storage, now);
  if (!active) return existingRecovery;
  const matchesIncoming = active.text === incomingText
    || (incomingBaseText !== undefined && active.text === incomingBaseText)
    || (active.baseText !== undefined && active.baseText === incomingText)
    || (incomingBaseText !== undefined && active.baseText !== undefined && active.baseText === incomingBaseText);
  if (matchesIncoming) return existingRecovery;
  if (existingRecovery) return existingRecovery;
  if (writeVoiceDictationRecoveryDraft({
    scope: active.scope,
    text: active.text,
    ...(active.baseText !== undefined ? { baseText: active.baseText } : {}),
    source: active.source,
  }, storage, active.updatedAt)) {
    deleteVoiceDictationDraft(scope, storage);
    return active;
  }
  return active;
}

export interface DictationDraftOwnership {
  ownedText?: string;
  currentText?: string;
  baseText?: string;
}

function isSameOrCompatibleActiveDraft(
  active: VoiceDictationDraft,
  owner: DictationDraftOwnership,
): boolean {
  if (owner.ownedText && active.text === owner.ownedText) return true;
  if (owner.currentText !== undefined && active.text === owner.currentText) return true;
  if (owner.baseText !== undefined && active.text === owner.baseText) return true;
  return false;
}

/**
 * Deletes the active slot only when it is owned by or compatible with the caller's
 * draft. Leaves any undisplayed foreign draft intact for recovery.
 */
export function deleteOwnedVoiceDictationDraft(
  owner: DictationDraftOwnership & { scope: string | null | undefined },
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): boolean {
  if (!owner.scope || !storage) return false;
  const active = readVoiceDictationDraft(owner.scope, storage, now);
  if (!active) return false;
  if (!isSameOrCompatibleActiveDraft(active, owner)) {
    return false;
  }
  deleteVoiceDictationDraft(owner.scope, storage);
  return true;
}

/**
 * Writes into the active slot only when the slot is free, owned/compatible with
 * the caller's draft, or the displaced active draft can be parked in recovery.
 * When both slots already hold distinct unresolved drafts, leaves both intact.
 */
export function writeOwnedVoiceDictationDraft(
  input: {
    scope: string | null | undefined;
    text: string;
    baseText?: string;
    ownedText?: string;
    source: VoiceDictationDraftSource;
  },
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): boolean {
  if (!input.scope || !storage) return false;
  if (!input.text.trim()) {
    deleteOwnedVoiceDictationDraft({
      scope: input.scope,
      ownedText: input.ownedText,
      baseText: input.baseText,
    }, storage, now);
    return false;
  }
  const active = readVoiceDictationDraft(input.scope, storage, now);
  if (active && !isSameOrCompatibleActiveDraft(active, {
    ownedText: input.ownedText,
    currentText: input.text,
    baseText: input.baseText,
  })) {
    const recovery = readVoiceDictationRecoveryDraft(input.scope, storage, now);
    if (recovery) {
      // Both persistence slots already hold distinct unresolved drafts.
      return false;
    }
    if (!preserveConflictingVoiceDictationDraft(input.scope, input.text, input.baseText, storage, now)) {
      return false;
    }
    if (readVoiceDictationDraft(input.scope, storage, now)) {
      return false;
    }
  }
  return writeVoiceDictationDraft({
    scope: input.scope,
    text: input.text,
    ...(input.baseText !== undefined ? { baseText: input.baseText } : {}),
    source: input.source,
  }, storage, now);
}

export interface SwapVoiceDictationDraftResult {
  swapped: boolean;
  active: VoiceDictationDraft | null;
  recovery: VoiceDictationDraft | null;
  /** True when active holds a third distinct undisplayed draft that must not be overwritten. */
  blockedByDistinctActive?: boolean;
}

/**
 * Atomically promotes the pending recovery draft into the active slot while
 * preserving any distinct non-empty current text in the recovery slot.
 * Never deletes or drops the sole persisted backup if storage refuses a write,
 * and refuses to overwrite a third distinct draft already stored in active.
 */
export function swapVoiceDictationDraftWithRecovery(
  input: {
    scope: string | null | undefined;
    currentText: string;
    currentBaseText?: string;
    /** Baseline to record on the promoted active draft so reloads re-select it. */
    promotedBaseText?: string;
    currentSource?: VoiceDictationDraftSource;
  },
  storage: Storage | null = defaultStorage(),
  now = Date.now(),
): SwapVoiceDictationDraftResult {
  if (!input.scope || !storage) {
    return { swapped: false, active: null, recovery: null };
  }
  const activeKey = voiceDictationDraftKey(input.scope);
  const recoveryKey = voiceDictationRecoveryDraftKey(input.scope);
  const recovery = readVoiceDictationRecoveryDraft(input.scope, storage, now);
  if (!recovery) {
    return { swapped: false, active: readVoiceDictationDraft(input.scope, storage, now), recovery: null };
  }
  const previousActive = readVoiceDictationDraft(input.scope, storage, now);
  // Protect an undisplayed persisted active draft when the editor holds a third distinct text.
  if (
    previousActive
    && previousActive.text !== recovery.text
    && previousActive.text !== input.currentText
  ) {
    return {
      swapped: false,
      active: previousActive,
      recovery,
      blockedByDistinctActive: true,
    };
  }
  let previousActiveRaw: string | null = null;
  let previousRecoveryRaw: string | null = null;
  try {
    previousActiveRaw = storage.getItem(activeKey);
    previousRecoveryRaw = storage.getItem(recoveryKey);
  } catch {
    return { swapped: false, active: previousActive, recovery };
  }

  const shouldParkCurrent = Boolean(
    input.currentText.trim()
    && input.currentText !== recovery.text,
  );

  // Record the current session composer baseline on the promoted draft when provided
  // so a subsequent page reload still matches and re-selects the active draft.
  const nextActiveBaseText = input.promotedBaseText !== undefined
    ? input.promotedBaseText
    : recovery.baseText;

  // Step 1: persist the promoted recovery draft into the active slot first.
  if (!writeVoiceDictationDraft({
    scope: input.scope,
    text: recovery.text,
    ...(nextActiveBaseText !== undefined ? { baseText: nextActiveBaseText } : {}),
    source: recovery.source,
  }, storage, now)) {
    return { swapped: false, active: previousActive, recovery };
  }

  // Step 2: park the displaced current text in recovery, or delete recovery only
  // after active safely holds the promoted draft.
  if (shouldParkCurrent) {
    if (!writeVoiceDictationRecoveryDraft({
      scope: input.scope,
      text: input.currentText,
      ...(input.currentBaseText !== undefined ? { baseText: input.currentBaseText } : {}),
      source: input.currentSource ?? 'overlay',
    }, storage, now)) {
      try {
        if (previousActiveRaw !== null) {
          storage.setItem(activeKey, previousActiveRaw);
        } else {
          storage.removeItem(activeKey);
        }
        if (previousRecoveryRaw !== null) {
          storage.setItem(recoveryKey, previousRecoveryRaw);
        }
      } catch {
        /* best-effort rollback */
      }
      return { swapped: false, active: previousActive, recovery };
    }
    return {
      swapped: true,
      active: readVoiceDictationDraft(input.scope, storage, now),
      recovery: readVoiceDictationRecoveryDraft(input.scope, storage, now),
    };
  }

  deleteVoiceDictationRecoveryDraft(input.scope, storage);
  return {
    swapped: true,
    active: readVoiceDictationDraft(input.scope, storage, now),
    recovery: null,
  };
}
