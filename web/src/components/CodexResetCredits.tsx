/**
 * CodexResetCredits — a small clickable affordance shown in the Codex usage
 * footer. Clicking opens a panel that lists the account's rate-limit reset
 * credits and lets the user consume one (with confirmation) to reset the
 * account's rate limits. Account-level, not per-session.
 *
 * Data flows over the existing WS bridge:
 *   list    → codex.reset_credits.list      → codex.reset_credits.list_response
 *   consume → codex.reset_credits.consume   → codex.reset_credits.consume_response
 * The codex OAuth token never reaches the browser — only the (non-secret)
 * credit list + consume outcome do.
 */
import { useEffect, useRef, useState, useCallback } from 'preact/hooks';
import type { WsClient, ServerMessage } from '../ws-client.js';
import { CODEX_RESET_CREDITS_MSG, type CodexResetCredit, type CodexConsumeOutcome } from '@shared/codex-reset-credits.js';
import { ResetCreditsPopover, formatResetCreditExpiry } from './ResetCreditsPopover.js';

function newRequestId(): string {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Math.random()}`;
  return `codex-credits-${rand}`;
}

function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `idem-${Date.now()}-${Math.random()}`;
}

export const formatCodexCreditExpiry = formatResetCreditExpiry;

export function CodexResetCredits({ wsClient, connected }: { wsClient: WsClient | null; connected: boolean }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [credits, setCredits] = useState<CodexResetCredit[] | null>(null);
  const [availableCount, setAvailableCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [consuming, setConsuming] = useState(false);
  const [outcome, setOutcome] = useState<CodexConsumeOutcome | null>(null);
  const listReqRef = useRef<string>('');
  const consumeReqRef = useRef<string>('');

  const requestList = useCallback((preserveOutcome = false) => {
    if (!wsClient || !connected) { setError('offline'); return; }
    const reqId = newRequestId();
    listReqRef.current = reqId;
    setLoading(true);
    setError(null);
    if (!preserveOutcome) setOutcome(null);
    wsClient.listCodexResetCredits(reqId);
  }, [wsClient, connected]);

  const handleRefresh = useCallback(() => {
    requestList(false);
  }, [requestList]);

  useEffect(() => {
    if (!open || !wsClient) return;
    const unsub = wsClient.onMessage((msg: ServerMessage) => {
      if (msg.type === CODEX_RESET_CREDITS_MSG.LIST_RESPONSE && msg.requestId === listReqRef.current) {
        setLoading(false);
        if (msg.ok) {
          setCredits(msg.credits ?? []);
          setAvailableCount(typeof msg.availableCount === 'number' ? msg.availableCount : null);
          setError(null);
        } else {
          setError(msg.error ?? 'error');
        }
      } else if (msg.type === CODEX_RESET_CREDITS_MSG.CONSUME_RESPONSE && msg.requestId === consumeReqRef.current) {
        setConsuming(false);
        if (msg.ok) {
          setOutcome(msg.outcome ?? 'error');
          requestList(true);
        } else {
          setOutcome('error');
          setError(msg.error ?? 'error');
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
    void creditId; // server auto-selects an available credit; id is display-only.
    wsClient.consumeCodexResetCredit(reqId, newIdempotencyKey());
  }, [wsClient, connected]);

  const clearOutcome = useCallback(() => setOutcome(null), []);

  return (
    <ResetCreditsPopover
      i18nPrefix="codex_credits"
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
    />
  );
}
