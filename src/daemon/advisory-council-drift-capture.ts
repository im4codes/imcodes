/**
 * Internal capture registry isolating silent background drift-check advisor turns
 * from the public timeline relay.
 *
 * Flow:
 * 1. `defaultDispatchToAdvisor` registers `{ messageId, onFinal, onError }` BEFORE
 *    calling `dispatchSessionMessage` with `originSource: 'council_l1'`.
 * 2. `TransportSessionRuntime` activates `(sessionName, messageId)` when it dispatches
 *    a pure `council_l1` turn matching that registered `messageId` (and deactivates it
 *    if a non-L1 message is appended to the same turn).
 * 3. `transport-relay.ts` suppresses streaming deltas, mid-turn pre-tool segments,
 *    tool rows, usage rows, and `appendTransportEvent` while active, and routes ONLY
 *    the final `onComplete` text (or `onError`) back to the registered capture.
 * 4. Capture timeout/cleanup removes both the capture and active mark for that exact
 *    `messageId`, so subsequent normal replies on the advisor are completely unaffected.
 */

export interface SilentDriftAdvisorCaptureHandlers {
  onFinal: (text: string) => void;
  onError: (err: Error) => void;
}

interface CaptureEntry {
  messageId: string;
  handlers: SilentDriftAdvisorCaptureHandlers;
  settled: boolean;
}

const capturesBySession = new Map<string, Map<string, CaptureEntry>>();
const activeMessageIdBySession = new Map<string, string>();

export function registerSilentDriftAdvisorCapture(
  sessionName: string,
  messageId: string,
  handlers: SilentDriftAdvisorCaptureHandlers,
): () => void {
  const cleanSession = sessionName.trim();
  const cleanMessageId = messageId.trim();
  if (!cleanSession || !cleanMessageId) return () => {};

  let bucket = capturesBySession.get(cleanSession);
  if (!bucket) {
    bucket = new Map();
    capturesBySession.set(cleanSession, bucket);
  }
  const entry: CaptureEntry = { messageId: cleanMessageId, handlers, settled: false };
  bucket.set(cleanMessageId, entry);

  return () => {
    // Release waiter callback immediately on settle/timeout, but keep any active
    // turn isolation mark intact until onComplete/onError settles the turn or a
    // new non-L1 turn takes over, preventing late SILENT_OK output from leaking.
    const currentBucket = capturesBySession.get(cleanSession);
    if (currentBucket?.get(cleanMessageId) === entry) {
      currentBucket.delete(cleanMessageId);
      if (currentBucket.size === 0) capturesBySession.delete(cleanSession);
    }
  };
}

/**
 * Release both the waiter registration AND active turn isolation mark when a
 * dispatch never started on the provider (e.g. aborted/capacity_exhausted/threw).
 */
export function cancelSilentDriftAdvisorCapture(
  sessionName: string,
  messageId: string,
): void {
  const cleanSession = sessionName.trim();
  const cleanMessageId = messageId.trim();
  if (!cleanSession || !cleanMessageId) return;
  const currentBucket = capturesBySession.get(cleanSession);
  if (currentBucket) {
    currentBucket.delete(cleanMessageId);
    if (currentBucket.size === 0) capturesBySession.delete(cleanSession);
  }
  if (activeMessageIdBySession.get(cleanSession) === cleanMessageId) {
    activeMessageIdBySession.delete(cleanSession);
  }
}

export function hasRegisteredSilentDriftAdvisorCapture(
  sessionName: string,
  messageId: string,
): boolean {
  const cleanSession = sessionName.trim();
  const cleanMessageId = messageId.trim();
  if (!cleanSession || !cleanMessageId) return false;
  return capturesBySession.get(cleanSession)?.has(cleanMessageId) === true;
}

export function activateSilentDriftAdvisorTurn(
  sessionName: string,
  messageId: string,
): boolean {
  const cleanSession = sessionName.trim();
  const cleanMessageId = messageId.trim();
  if (!cleanSession || !cleanMessageId) return false;
  if (!capturesBySession.get(cleanSession)?.has(cleanMessageId)) return false;
  activeMessageIdBySession.set(cleanSession, cleanMessageId);
  return true;
}

export function deactivateSilentDriftAdvisorTurn(
  sessionName: string,
  messageId?: string,
): void {
  const cleanSession = sessionName.trim();
  if (!cleanSession) return;
  if (messageId === undefined || activeMessageIdBySession.get(cleanSession) === messageId.trim()) {
    activeMessageIdBySession.delete(cleanSession);
  }
}

export function isSilentDriftAdvisorTurn(sessionName: string): boolean {
  const cleanSession = sessionName.trim();
  if (!cleanSession) return false;
  return activeMessageIdBySession.has(cleanSession);
}

export function consumeSilentDriftAdvisorTurn(
  sessionName: string,
  finalText: string,
): boolean {
  const cleanSession = sessionName.trim();
  if (!cleanSession) return false;
  const activeId = activeMessageIdBySession.get(cleanSession);
  if (!activeId) return false;
  activeMessageIdBySession.delete(cleanSession);
  const bucket = capturesBySession.get(cleanSession);
  const entry = bucket?.get(activeId);
  if (entry && !entry.settled) {
    entry.settled = true;
    bucket?.delete(activeId);
    if (bucket && bucket.size === 0) capturesBySession.delete(cleanSession);
    entry.handlers.onFinal(finalText.trim());
  }
  // Return true even if the waiter already timed out so the relay swallows late output.
  return true;
}

export function failSilentDriftAdvisorTurn(
  sessionName: string,
  errorMessage: string,
): boolean {
  const cleanSession = sessionName.trim();
  if (!cleanSession) return false;
  const activeId = activeMessageIdBySession.get(cleanSession);
  if (!activeId) return false;
  activeMessageIdBySession.delete(cleanSession);
  const bucket = capturesBySession.get(cleanSession);
  const entry = bucket?.get(activeId);
  if (entry && !entry.settled) {
    entry.settled = true;
    bucket?.delete(activeId);
    if (bucket && bucket.size === 0) capturesBySession.delete(cleanSession);
    entry.handlers.onError(new Error(errorMessage || 'advisor drift check failed'));
  }
  // Return true even if the waiter already timed out so the relay swallows late errors.
  return true;
}

export function __resetSilentDriftAdvisorCapturesForTests(): void {
  capturesBySession.clear();
  activeMessageIdBySession.clear();
}
