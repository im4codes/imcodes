/**
 * AgyResetCredits — clickable affordance in the AGY usage footer listing
 * Antigravity Banked Quota Resets ("重置卡") and claiming them with explicit
 * Keychain/credential authorization opt-in (matching Claude weekly quota consent).
 */
import { useEffect, useRef, useState, useCallback, useMemo } from 'preact/hooks';
import type { WsClient, ServerMessage } from '../ws-client.js';
import { usePref, parseBooleanish } from '../hooks/usePref.js';
import {
  AGY_BANKED_RESETS_MSG,
  AGY_BANKED_RESETS_PREF_KEY,
  agyBankedResetToCreditItem,
  type AgyClaimOutcome,
} from '@shared/agy-banked-resets.js';
import type { ResetCreditItem } from '@shared/reset-credits.js';
import { ResetCreditsPopover } from './ResetCreditsPopover.js';

function newRequestId(): string {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Math.random()}`;
  return `agy-resets-${rand}`;
}

function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `idem-${Date.now()}-${Math.random()}`;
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
  const listReqRef = useRef<string>('');
  const consumeReqRef = useRef<string>('');

  const optedIn = optInPref.value === true;

  const requestList = useCallback((preserveOutcome = false) => {
    if (!wsClient || !connected) { setError('offline'); return; }
    const reqId = newRequestId();
    listReqRef.current = reqId;
    setLoading(true);
    setError(null);
    if (!preserveOutcome) setOutcome(null);
    wsClient.listAgyBankedResets(reqId);
  }, [wsClient, connected]);

  const handleRefresh = useCallback(() => {
    requestList(false);
  }, [requestList]);

  useEffect(() => {
    if (!open || !wsClient) return;
    const unsub = wsClient.onMessage((msg: ServerMessage) => {
      if (msg.type === AGY_BANKED_RESETS_MSG.LIST_RESPONSE && msg.requestId === listReqRef.current) {
        setLoading(false);
        if (msg.ok) {
          setCredits((msg.resets ?? []).map(agyBankedResetToCreditItem));
          setAvailableCount(typeof msg.availableCount === 'number' ? msg.availableCount : null);
          setError(null);
        } else {
          setError(msg.error ?? 'generic');
        }
      } else if (msg.type === AGY_BANKED_RESETS_MSG.CONSUME_RESPONSE && msg.requestId === consumeReqRef.current) {
        setConsuming(false);
        if (msg.ok) {
          setOutcome(msg.outcome ?? 'error');
          requestList(true);
        } else {
          setOutcome('error');
          setError(msg.error ?? 'generic');
        }
      }
    });
    return unsub;
  }, [open, wsClient, requestList]);

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (next) requestList(false);
  }, [requestList]);

  const doConsume = useCallback((creditId: string) => {
    if (!wsClient || !connected) { setError('offline'); return; }
    const reqId = newRequestId();
    consumeReqRef.current = reqId;
    setConsuming(true);
    setError(null);
    wsClient.consumeAgyBankedReset(reqId, creditId, newIdempotencyKey());
  }, [wsClient, connected]);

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

  const clearOutcome = useCallback(() => setOutcome(null), []);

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
