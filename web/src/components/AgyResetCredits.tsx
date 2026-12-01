/**
 * AgyResetCredits — clickable affordance in the AGY usage footer listing
 * Antigravity Banked Quota Resets ("重置卡") and claiming them with explicit
 * Keychain/credential authorization opt-in (matching Claude weekly quota consent).
 */
import { useEffect, useRef, useState, useCallback, useMemo } from 'preact/hooks';
import type { WsClient, ServerMessage } from '../ws-client.js';
import { usePref, parseBooleanish } from '../hooks/usePref.js';
import {
  AGY_BANKED_RESETS_ERROR,
  AGY_BANKED_RESETS_MSG,
  AGY_BANKED_RESETS_PREF_KEY,
  AGY_BANKED_RESETS_WEB_TIMEOUT_MS,
  agyBankedResetToCreditItem,
  type AgyClaimOutcome,
} from '@shared/agy-banked-resets.js';
import type { ResetCreditItem } from '@shared/reset-credits.js';
import { ResetCreditsPopover } from './ResetCreditsPopover.js';

export const AGY_LIST_REQUEST_TIMEOUT_MS = AGY_BANKED_RESETS_WEB_TIMEOUT_MS;
export const AGY_CONSUME_REQUEST_TIMEOUT_MS = AGY_BANKED_RESETS_WEB_TIMEOUT_MS;

const DEFINITIVE_CONSUME_ERRORS = new Set<string>([
  AGY_BANKED_RESETS_ERROR.AUTH_REQUIRED,
  AGY_BANKED_RESETS_ERROR.NO_AUTH,
  AGY_BANKED_RESETS_ERROR.UNAUTHORIZED,
  AGY_BANKED_RESETS_ERROR.INVALID_PARAMS,
  AGY_BANKED_RESETS_ERROR.PROJECT_MISSING,
]);

function newRequestId(): string {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Math.random()}`;
  return `agy-resets-${rand}`;
}

function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `idem-${Date.now()}-${Math.random()}`;
}

interface PendingReq {
  requestId: string;
  generation: number;
}

export function AgyResetCredits({ wsClient, connected }: { wsClient: WsClient | null; connected: boolean }) {
  const optInPref = usePref<boolean>(AGY_BANKED_RESETS_PREF_KEY, { parse: parseBooleanish });
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [credits, setCredits] = useState<ResetCreditItem[] | null>(null);
  const [availableCount, setAvailableCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [consuming, setConsuming] = useState(false);
  const [outcome, setOutcome] = useState<AgyClaimOutcome | null>(null);

  const openRef = useRef(open);
  openRef.current = open;
  const errorRef = useRef(error);
  errorRef.current = error;
  const connGenRef = useRef(0);
  const listReqRef = useRef<PendingReq | null>(null);
  const consumeReqRef = useRef<PendingReq | null>(null);
  const listTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const consumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingConsumeKeyRef = useRef<{ creditId: string; idempotencyKey: string } | null>(null);
  const unreadOutcomeWhileClosedRef = useRef(false);

  const optedIn = optInPref.value === true;

  const clearListTimer = useCallback(() => {
    if (listTimerRef.current) {
      clearTimeout(listTimerRef.current);
      listTimerRef.current = null;
    }
  }, []);

  const clearConsumeTimer = useCallback(() => {
    if (consumeTimerRef.current) {
      clearTimeout(consumeTimerRef.current);
      consumeTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearListTimer();
    clearConsumeTimer();
  }, [clearConsumeTimer, clearListTimer]);

  // Bump connection generation and release stuck request states on disconnect or wsClient replacement.
  useEffect(() => {
    connGenRef.current += 1;
    const hadInFlight = Boolean(listReqRef.current || consumeReqRef.current);
    clearListTimer();
    clearConsumeTimer();
    listReqRef.current = null;
    consumeReqRef.current = null;
    setLoading(false);
    setConsuming(false);
    if (!connected && hadInFlight) {
      setError('offline');
    } else if (connected && errorRef.current === 'offline') {
      setError(null);
    }
  }, [clearConsumeTimer, clearListTimer, connected, wsClient]);

  const requestList = useCallback((preserveOutcome = false) => {
    clearListTimer();
    if (!wsClient || !connected) {
      listReqRef.current = null;
      setLoading(false);
      setError('offline');
      return;
    }
    const reqId = newRequestId();
    const gen = connGenRef.current;
    listReqRef.current = { requestId: reqId, generation: gen };
    setLoading(true);
    setError(null);
    if (!preserveOutcome) setOutcome(null);
    listTimerRef.current = setTimeout(() => {
      const current = listReqRef.current;
      if (current && current.requestId === reqId && current.generation === gen) {
        listReqRef.current = null;
        listTimerRef.current = null;
        setLoading(false);
        setError(AGY_BANKED_RESETS_ERROR.TIMEOUT);
      }
    }, AGY_LIST_REQUEST_TIMEOUT_MS);
    wsClient.listAgyBankedResets(reqId);
  }, [clearListTimer, connected, wsClient]);

  const requestListRef = useRef(requestList);
  requestListRef.current = requestList;

  const handleRefresh = useCallback(() => {
    requestList(false);
  }, [requestList]);

  // Stay subscribed while mounted so closing the popover mid-claim still clears consuming and records outcome.
  useEffect(() => {
    if (!wsClient) return;
    const unsub = wsClient.onMessage((msg: ServerMessage) => {
      if (msg.type === AGY_BANKED_RESETS_MSG.LIST_RESPONSE) {
        const pending = listReqRef.current;
        if (!pending || msg.requestId !== pending.requestId || pending.generation !== connGenRef.current) return;
        clearListTimer();
        listReqRef.current = null;
        setLoading(false);
        if (msg.ok) {
          setCredits((msg.resets ?? []).map(agyBankedResetToCreditItem));
          setAvailableCount(typeof msg.availableCount === 'number' ? msg.availableCount : null);
          setError(null);
        } else {
          setError(msg.error ?? 'generic');
        }
      } else if (msg.type === AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE) {
        const pending = consumeReqRef.current;
        if (!pending || msg.requestId !== pending.requestId || pending.generation !== connGenRef.current) return;
        clearConsumeTimer();
        consumeReqRef.current = null;
        setConsuming(false);
        if (msg.ok) {
          pendingConsumeKeyRef.current = null;
          setOutcome(msg.outcome ?? 'error');
          if (openRef.current) {
            requestListRef.current(true);
          } else {
            unreadOutcomeWhileClosedRef.current = true;
          }
        } else {
          if (msg.error && DEFINITIVE_CONSUME_ERRORS.has(msg.error)) {
            pendingConsumeKeyRef.current = null;
          }
          setOutcome('error');
          setError(msg.error ?? 'generic');
          if (!openRef.current) {
            unreadOutcomeWhileClosedRef.current = true;
          }
        }
      }
    });
    return unsub;
  }, [clearConsumeTimer, clearListTimer, wsClient]);

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) {
      const keepBackgroundOutcome = unreadOutcomeWhileClosedRef.current;
      unreadOutcomeWhileClosedRef.current = false;
      requestList(keepBackgroundOutcome);
    }
  }, [requestList]);

  const doConsume = useCallback((creditId: string) => {
    clearConsumeTimer();
    if (!wsClient || !connected) {
      consumeReqRef.current = null;
      setConsuming(false);
      setError('offline');
      return;
    }
    const existing = pendingConsumeKeyRef.current;
    const idempotencyKey = existing && existing.creditId === creditId
      ? existing.idempotencyKey
      : newIdempotencyKey();
    pendingConsumeKeyRef.current = { creditId, idempotencyKey };

    const reqId = newRequestId();
    const gen = connGenRef.current;
    consumeReqRef.current = { requestId: reqId, generation: gen };
    setConsuming(true);
    setError(null);
    consumeTimerRef.current = setTimeout(() => {
      const current = consumeReqRef.current;
      if (current && current.requestId === reqId && current.generation === gen) {
        consumeReqRef.current = null;
        consumeTimerRef.current = null;
        setConsuming(false);
        setError(AGY_BANKED_RESETS_ERROR.TIMEOUT);
      }
    }, AGY_CONSUME_REQUEST_TIMEOUT_MS);
    wsClient.consumeAgyBankedReset(reqId, creditId, idempotencyKey);
  }, [clearConsumeTimer, connected, wsClient]);

  const handleAuthorize = useCallback(() => {
    if (!wsClient || !connected) { setError('offline'); return; }
    void optInPref.save(true);
    wsClient.setAgyBankedResetsOptIn(true);
    requestList(false);
  }, [connected, optInPref, requestList, wsClient]);

  const handleRevoke = useCallback(() => {
    if (!wsClient || !connected) { setError('offline'); return; }
    void optInPref.save(false);
    wsClient.setAgyBankedResetsOptIn(false);
    requestList(false);
  }, [connected, optInPref, requestList, wsClient]);

  const authSection = useMemo(() => ({
    optedIn,
    onAuthorize: handleAuthorize,
    onRevoke: handleRevoke,
  }), [handleAuthorize, handleRevoke, optedIn]);

  const clearOutcome = useCallback(() => {
    if (unreadOutcomeWhileClosedRef.current) return;
    setOutcome(null);
  }, []);

  return (
    <ResetCreditsPopover
      i18nPrefix="agy_credits"
      connected={connected}
      open={open}
      onOpenChange={handleOpenChange}
      loading={loading}
      consuming={consuming}
      credits={credits}
      availableCount={availableCount}
      error={error}
      outcome={outcome}
      onRequestList={handleRefresh}
      onConsume={doConsume}
      onClearOutcome={clearOutcome}
      authSection={authSection}
    />
  );
}
