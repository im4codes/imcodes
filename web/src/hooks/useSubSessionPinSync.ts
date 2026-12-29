/**
 * Dedicated hook for unified sub-session Pin sync, one-shot legacy migration,
 * and stale preference cleanup.
 *
 * Extracted from `web/src/app.tsx` to obey the mega-file shrink-only rule.
 * - Tracks in-flight optimistic pin mutations separately so an optimistic write
 *   never causes premature cleanup of legacy `subsession_pinned` keys.
 * - Removes legacy keys ONLY when a server row is confirmed pinned (with
 *   authoritative config + version) — old-server bare `{ ok: true }` keeps them.
 * - Never writes synced preferences for incognito events (even when unloaded).
 * - Never lets an owner's remote unpin erase a regular member's local pin.
 */
import { useCallback, useEffect, useMemo, useRef } from 'preact/hooks';
import {
  computeEffectivePinnedSubSessionIds,
  findAlreadyPinnedLegacySubSessions,
  findLegacySubSessionsToMigrate,
  removeSubSessionPinFromLegacy,
  resolveLegacyPinOwnerIds,
  type PersistSubSessionPinResult,
  type SubSessionPinCandidate,
  type SubSessionPinWireUpdate,
} from '../subsession-pin-sync.js';

export interface UseSubSessionPinSyncParams<T extends SubSessionPinCandidate> {
  serverId: string | null;
  subSessions: readonly T[];
  rawSubSessions: readonly T[];
  rawSubSessionsRef: { current: readonly T[] };
  subSessionsAuthoritativelyLoaded: boolean;
  canPersistSubSessionPin: boolean;
  legacyPinnedArr: readonly string[];
  legacyPinnedHydrated: boolean;
  setLegacyPinnedArr: (updater: string[] | ((prev: string[]) => string[])) => void;
  setSubSessionPinned: (id: string, pinned: boolean) => Promise<PersistSubSessionPinResult>;
}

export function useSubSessionPinSync<T extends SubSessionPinCandidate>(
  params: UseSubSessionPinSyncParams<T>,
) {
  const {
    serverId,
    subSessions,
    rawSubSessions,
    rawSubSessionsRef,
    subSessionsAuthoritativelyLoaded,
    canPersistSubSessionPin,
    legacyPinnedArr,
    legacyPinnedHydrated,
    setLegacyPinnedArr,
    setSubSessionPinned,
  } = params;

  const inFlightPinOpsRef = useRef<Set<string>>(new Set());
  const unconfirmedMigrationKeysRef = useRef<Set<string>>(new Set());
  const failedMigrationKeysRef = useRef<Set<string>>(new Set());
  const clearedPinKeysRef = useRef<Set<string>>(new Set());
  const lastServerIdRef = useRef<string | null>(serverId);
  const lastLoadedRef = useRef<boolean>(subSessionsAuthoritativelyLoaded);
  if (lastServerIdRef.current !== serverId) {
    lastServerIdRef.current = serverId;
    inFlightPinOpsRef.current.clear();
    unconfirmedMigrationKeysRef.current.clear();
    failedMigrationKeysRef.current.clear();
    clearedPinKeysRef.current.clear();
  }
  if (!lastLoadedRef.current && subSessionsAuthoritativelyLoaded) {
    // Allow retrying previously failed migrations on a fresh authoritative reload.
    failedMigrationKeysRef.current.clear();
    unconfirmedMigrationKeysRef.current.clear();
  }
  lastLoadedRef.current = subSessionsAuthoritativelyLoaded;

  const pinnedSubSessionIds = useMemo(
    () => computeEffectivePinnedSubSessionIds(subSessions, legacyPinnedArr, {
      useAuthoritativeTransportConfig: canPersistSubSessionPin,
    }),
    [subSessions, legacyPinnedArr, canPersistSubSessionPin],
  );

  useEffect(() => {
    if (!canPersistSubSessionPin || !subSessionsAuthoritativelyLoaded || !legacyPinnedHydrated) return;
    if (legacyPinnedArr.length === 0) return;

    // Exclude any row with an in-flight or unconfirmed optimistic write so a slow
    // failing PATCH or old-server bare `{ ok: true }` can never drop the legacy key.
    const cleanupExclusions = new Set<string>([
      ...inFlightPinOpsRef.current,
      ...unconfirmedMigrationKeysRef.current,
    ]);
    const alreadyPinned = findAlreadyPinnedLegacySubSessions(
      rawSubSessions,
      legacyPinnedArr,
      cleanupExclusions,
    );
    if (alreadyPinned.length > 0) {
      setLegacyPinnedArr((prev) => {
        let next = prev;
        for (const sub of alreadyPinned) {
          clearedPinKeysRef.current.add(sub.id);
          next = removeSubSessionPinFromLegacy(next, sub.id, sub.sessionName, rawSubSessionsRef.current);
        }
        return next;
      });
    }

    const skipSet = new Set<string>([
      ...inFlightPinOpsRef.current,
      ...unconfirmedMigrationKeysRef.current,
      ...failedMigrationKeysRef.current,
      ...clearedPinKeysRef.current,
    ]);
    const toMigrate = findLegacySubSessionsToMigrate(rawSubSessions, legacyPinnedArr, skipSet);
    for (const sub of toMigrate) {
      inFlightPinOpsRef.current.add(sub.id);
      void setSubSessionPinned(sub.id, true)
        .then((res) => {
          if (res.ok && res.confirmed) {
            unconfirmedMigrationKeysRef.current.delete(sub.id);
            clearedPinKeysRef.current.add(sub.id);
            setLegacyPinnedArr((prev) => removeSubSessionPinFromLegacy(prev, sub.id, sub.sessionName, rawSubSessionsRef.current));
          } else {
            // Keep legacy key intact on both failures and old-server unconfirmed `{ ok: true }`.
            unconfirmedMigrationKeysRef.current.add(sub.id);
            failedMigrationKeysRef.current.add(sub.id);
          }
        })
        .finally(() => {
          inFlightPinOpsRef.current.delete(sub.id);
        });
    }
  }, [
    canPersistSubSessionPin,
    subSessionsAuthoritativelyLoaded,
    legacyPinnedHydrated,
    rawSubSessions,
    legacyPinnedArr,
    setLegacyPinnedArr,
    setSubSessionPinned,
  ]);

  const handleRemotePinUpdated = useCallback((update: SubSessionPinWireUpdate) => {
    // Members and share users keep independent local preferences.
    if (!canPersistSubSessionPin) return;
    // Incognito events NEVER write synced preferences, even when unloaded locally.
    if (update.incognito) return;
    if (update.ok === false || update.pinned) return;
    const sub = rawSubSessionsRef.current.find((s) => s.id === update.id && s.sessionName === update.sessionName)
      ?? rawSubSessionsRef.current.find((s) => s.id === update.id)
      ?? rawSubSessionsRef.current.find((s) => s.sessionName === update.sessionName);
    if (sub?.incognito) return;
    clearedPinKeysRef.current.add(update.id);
    setLegacyPinnedArr((prev) => removeSubSessionPinFromLegacy(prev, update.id, update.sessionName, rawSubSessionsRef.current));
  }, [canPersistSubSessionPin, rawSubSessionsRef, setLegacyPinnedArr]);

  const togglePinnedSubSession = useCallback((id: string, sessionName?: string) => {
    const sub = sessionName
      ? (rawSubSessionsRef.current.find((s) => s.id === id && s.sessionName === sessionName)
        ?? rawSubSessionsRef.current.find((s) => s.id === id)
        ?? rawSubSessionsRef.current.find((s) => s.sessionName === sessionName))
      : (rawSubSessionsRef.current.find((s) => s.id === id)
        ?? rawSubSessionsRef.current.find((s) => s.sessionName === id));
    if (sub?.incognito) {
      // Incognito sessions NEVER write to synced preferences / PostgreSQL.
      if (!canPersistSubSessionPin) return;
      const nextPinned = !pinnedSubSessionIds.has(sub.id);
      void setSubSessionPinned(sub.id, nextPinned);
      return;
    }
    if (canPersistSubSessionPin && sub) {
      const nextPinned = !pinnedSubSessionIds.has(sub.id);
      failedMigrationKeysRef.current.delete(sub.id);
      unconfirmedMigrationKeysRef.current.delete(sub.id);
      inFlightPinOpsRef.current.add(sub.id);
      if (!nextPinned) {
        clearedPinKeysRef.current.add(sub.id);
      }
      void setSubSessionPinned(sub.id, nextPinned)
        .then((res) => {
          if (res.ok && res.confirmed) {
            setLegacyPinnedArr((prev) => removeSubSessionPinFromLegacy(prev, sub.id, sub.sessionName, rawSubSessionsRef.current));
          } else {
            unconfirmedMigrationKeysRef.current.add(sub.id);
          }
        })
        .finally(() => {
          inFlightPinOpsRef.current.delete(sub.id);
        });
      return;
    }
    // Member / share viewer / share participant: local preference-only toggle (zero 403 PATCH).
    setLegacyPinnedArr((prev) => {
      const effectiveId = sub?.id ?? id;
      const effectiveSessionName = sub?.sessionName ?? sessionName;
      const owners = resolveLegacyPinOwnerIds(rawSubSessionsRef.current, prev);
      if (owners.has(effectiveId)) {
        return removeSubSessionPinFromLegacy(prev, effectiveId, effectiveSessionName, rawSubSessionsRef.current);
      }
      return [...new Set([...prev, effectiveId])];
    });
  }, [canPersistSubSessionPin, pinnedSubSessionIds, rawSubSessionsRef, setLegacyPinnedArr, setSubSessionPinned]);

  return {
    pinnedSubSessionIds,
    togglePinnedSubSession,
    handleRemotePinUpdated,
  };
}
