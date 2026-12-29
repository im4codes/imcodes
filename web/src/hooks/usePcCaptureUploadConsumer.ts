import { useEffect, useRef } from 'preact/hooks';
import { MSG_COMMAND_ACK, MSG_COMMAND_FAILED } from '@shared/ack-protocol.js';
import type { ServerMessage } from '../ws-client.js';
import type { PendingSharedSessionUpload } from '../services/share-receiver.js';
import { uploadFileWithDirectFallback } from '../direct-file-transfer.js';
import { dispatchSessionSend, type SessionSendClient } from '../session-send-transport.js';
import { doesWsMatchRemoteDesktopHost, doesWsMatchTarget } from '../ws-target-guard.js';

export interface PcCaptureAttachmentRecord {
  path: string;
  name: string;
  seq: number;
  id?: string;
  serverId?: string;
}

export interface PcCaptureSendWsLike extends SessionSendClient {
  onMessage?: (handler: (msg: ServerMessage) => void) => () => void;
}

export interface UsePcCaptureUploadConsumerOptions {
  pendingSharedUpload?: PendingSharedSessionUpload | null;
  onPendingSharedUploadConsumed?: (id: string) => void;
  activeSessionName: string | null;
  serverId: string | null | undefined;
  externalRelayOrigin: string | null | undefined;
  accountUserId?: string | null;
  uiLocale?: string;
  composerUploadKey: string;
  attachmentDraftKey: string | null;
  hydratedAttachmentDraftKey: string | null;
  inputDisabled: boolean;
  isShellLike: boolean;
  ws: PcCaptureSendWsLike | null | undefined;
  divRef: { current: HTMLDivElement | null };
  uploadAttachmentFiles: (
    files: readonly File[],
    options?: {
      preferRelay?: boolean;
      requireAll?: boolean;
      signal?: AbortSignal;
      accountUserId?: string | null;
      onProgress?: (loaded: number, total: number) => void;
    },
  ) => Promise<boolean>;
  appendTextToComposer: (text: string) => void;
  appendAttachmentsToComposer: (records: readonly PcCaptureAttachmentRecord[]) => void;
  focusComposer: () => void;
  closeQuickSuggestions: () => void;
  makeCommandId: () => string;
  onSend?: (
    sessionName: string,
    text: string,
    meta?: {
      commandId: string;
      attachments?: Array<{ id: string; daemonPath: string; originalName: string }>;
    },
  ) => void;
  onSendFailed?: (commandId: string, error: string) => void;
  /** Optional upload override for unit tests. */
  uploadIsolatedFile?: (args: {
    file: File;
    signal: AbortSignal;
    serverId: string;
    sessionName: string;
    accountUserId: string | null;
  }) => Promise<{ daemonPath: string; id?: string; serverId?: string }>;
}

const SEND_RECEIPT_TIMEOUT_MS = 10_000;

function formatIsolatedMessageText(
  caption: string,
  attachments: readonly PcCaptureAttachmentRecord[],
  isShellLike: boolean,
): string {
  const trimmed = caption.trim();
  if (attachments.length === 0) return trimmed;
  if (isShellLike) {
    return trimmed || attachments.map((a) => a.path).join(' ');
  }
  const refs = attachments.map((a, idx) => `#${idx + 1}:(${a.path})`).join(' ');
  return trimmed ? `${refs} ${trimmed}` : refs;
}

function buildScopeKey(
  relayOrigin: string | null | undefined,
  accountUserId: string | null | undefined,
  composerUploadKey: string,
): string {
  return `${relayOrigin ?? ''}\0${accountUserId ?? ''}\0${composerUploadKey}`;
}

export function usePcCaptureUploadConsumer(opts: UsePcCaptureUploadConsumerOptions): void {
  const consumedIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const currentScopeKey = buildScopeKey(opts.externalRelayOrigin, opts.accountUserId, opts.composerUploadKey);
  const activeScopeKeyRef = useRef(currentScopeKey);
  activeScopeKeyRef.current = currentScopeKey;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const activeCleanupsRef = useRef<Set<{ scopeKey: string; cleanup: (reason?: string) => void }>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const entry of [...activeCleanupsRef.current]) {
        entry.cleanup('unmounted');
      }
      activeCleanupsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    for (const entry of [...activeCleanupsRef.current]) {
      if (entry.scopeKey !== currentScopeKey) {
        entry.cleanup('session_changed');
      }
    }
  }, [currentScopeKey]);

  useEffect(() => {
    const upload = opts.pendingSharedUpload;
    if (!upload || !opts.divRef.current) return;
    if (consumedIdsRef.current.has(upload.id)) return;
    if (!opts.activeSessionName || opts.activeSessionName !== upload.sessionName) return;
    if (!opts.serverId || opts.serverId !== upload.serverId) return;
    if (opts.attachmentDraftKey && opts.hydratedAttachmentDraftKey !== opts.attachmentDraftKey) return;

    consumedIdsRef.current.add(upload.id);
    opts.onPendingSharedUploadConsumed?.(upload.id);

    const isAborted = () => Boolean(upload.signal?.aborted || upload.isTerminal?.());
    let settled = false;
    const reportOnce = (result: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      upload.onDeliveryResult?.(result);
    };

    if (isAborted()) {
      reportOnce({ ok: false, error: 'delivery_aborted' });
      return;
    }

    const sharedText = typeof upload.text === 'string' ? upload.text.trim() : '';
    const files = upload.files;
    const startedServerId = opts.serverId;
    const startedSessionName = opts.activeSessionName;
    const startedRelayOrigin = opts.externalRelayOrigin ?? null;
    // Pin the exact WS instance bound at claim time so switching accounts mid-upload
    // cannot send under a different account's socket.
    const startedWs = opts.ws;
    const companionAccountUserId = startedRelayOrigin
      ? null
      : (startedWs
          ? (startedWs.getExplicitAccountUserId?.()?.trim() || null)
          : (opts.accountUserId?.trim() || upload.accountUserId?.trim() || null));
    const startedAccountUserId = startedRelayOrigin
      ? null
      : (companionAccountUserId ?? opts.accountUserId ?? null);
    if (!startedRelayOrigin && upload.accountUserId && startedAccountUserId && upload.accountUserId !== startedAccountUserId) {
      reportOnce({ ok: false, error: 'account_mismatch' });
      return;
    }
    const startedScopeKey = buildScopeKey(startedRelayOrigin, opts.accountUserId, opts.composerUploadKey);

    // Non-capture standard share upload: retain immediate existing behavior.
    if (!upload.requestId && !upload.autoSend) {
      if (sharedText) {
        opts.closeQuickSuggestions();
        opts.appendTextToComposer(sharedText);
      }
      if (files.length > 0) {
        opts.closeQuickSuggestions();
        void opts.uploadAttachmentFiles(files);
      }
      opts.focusComposer();
      return;
    }

    // Shared fail-closed scope guard for BOTH attach and send_now before any file upload starts.
    if ((upload.requestId || upload.autoSend) && files.length > 0) {
      if (startedRelayOrigin && (!startedWs || !doesWsMatchTarget(startedWs, startedServerId, startedRelayOrigin))) {
        reportOnce({ ok: false, error: 'relay_ws_unavailable' });
        return;
      }
      if (companionAccountUserId && (!startedWs || !doesWsMatchRemoteDesktopHost(startedWs, startedServerId, companionAccountUserId, null))) {
        reportOnce({ ok: false, error: 'account_scope_relay_unavailable' });
        return;
      }
    }

    // PC Capture attach mode: wait for all file uploads to commit before acking ok,
    // propagating scoped AbortSignal, companion account scope, and progress heartbeats.
    // Abort and settle on unmount, scope change, or parent signal abort so stale
    // completions cannot write back into the composer draft.
    if (!upload.autoSend) {
      if (sharedText) {
        opts.closeQuickSuggestions();
        opts.appendTextToComposer(sharedText);
      }
      if (files.length === 0) {
        opts.focusComposer();
        reportOnce({ ok: true });
        return;
      }
      opts.closeQuickSuggestions();
      const attachAbortController = new AbortController();
      let attachCleaned = false;
      const cleanupEntry = {
        scopeKey: startedScopeKey,
        cleanup: (reason = 'unmounted') => {
          if (attachCleaned) return;
          attachCleaned = true;
          activeCleanupsRef.current.delete(cleanupEntry);
          upload.signal?.removeEventListener('abort', onAttachParentAbort);
          if (!settled) {
            attachAbortController.abort();
            reportOnce({ ok: false, error: reason });
          }
        },
      };
      const onAttachParentAbort = () => {
        attachAbortController.abort();
        cleanupEntry.cleanup('delivery_aborted');
      };
      upload.signal?.addEventListener('abort', onAttachParentAbort, { once: true });
      activeCleanupsRef.current.add(cleanupEntry);

      void opts.uploadAttachmentFiles(files, {
        requireAll: true,
        signal: attachAbortController.signal,
        ...(companionAccountUserId ? { accountUserId: companionAccountUserId } : {}),
        onProgress: (loaded, total) => upload.onProgress?.('uploading', loaded, total),
      }).then((allOk) => {
        if (isAborted() || attachAbortController.signal.aborted) {
          cleanupEntry.cleanup('delivery_aborted');
          return;
        }
        if (!mountedRef.current || activeScopeKeyRef.current !== startedScopeKey) {
          cleanupEntry.cleanup('session_changed');
          return;
        }
        if (!allOk) {
          reportOnce({ ok: false, error: 'upload_failed' });
          cleanupEntry.cleanup('upload_failed');
          return;
        }
        optsRef.current.focusComposer();
        reportOnce({ ok: true });
        cleanupEntry.cleanup('completed');
      }).catch(() => {
        const errCode = isAborted() || attachAbortController.signal.aborted ? 'delivery_aborted' : 'upload_failed';
        reportOnce({ ok: false, error: errCode });
        cleanupEntry.cleanup(errCode);
      });
      return;
    }

    // PC Capture send_now mode: 100% isolated from existing composer draft,
    // attachments, quotes, editingQueuedMessageId, delegation, and P2P routing.
    if (opts.inputDisabled) {
      if (sharedText) opts.appendTextToComposer(sharedText);
      reportOnce({ ok: false, error: 'input_disabled' });
      return;
    }

    const abortController = new AbortController();
    let unsubWs: (() => void) | null = null;
    let receiptTimer: ReturnType<typeof setTimeout> | null = null;
    let cleaned = false;
    let uploadedRecords: PcCaptureAttachmentRecord[] = [];
    let currentCommandId: string | null = null;

    const cleanup = (reason = 'unmounted') => {
      if (cleaned) return;
      cleaned = true;
      activeCleanupsRef.current.delete(cleanupEntry);
      upload.signal?.removeEventListener('abort', onParentAbort);
      if (receiptTimer !== null) {
        clearTimeout(receiptTimer);
        receiptTimer = null;
      }
      unsubWs?.();
      unsubWs = null;
      if (!settled) {
        abortController.abort();
        reportOnce({ ok: false, error: reason });
      }
    };
    const cleanupEntry = { scopeKey: startedScopeKey, cleanup };

    const preserveFailedCapture = (records: readonly PcCaptureAttachmentRecord[]) => {
      if (!mountedRef.current || activeScopeKeyRef.current !== startedScopeKey) return;
      if (records.length > 0) {
        optsRef.current.appendAttachmentsToComposer(records);
      }
      if (sharedText) {
        optsRef.current.appendTextToComposer(sharedText);
      }
    };

    const failSend = (error: string) => {
      if (settled) return;
      if (currentCommandId) {
        optsRef.current.onSendFailed?.(currentCommandId, error);
      }
      preserveFailedCapture(uploadedRecords);
      reportOnce({ ok: false, error });
      cleanup();
    };

    const succeedSend = () => {
      if (settled) return;
      reportOnce({ ok: true });
      cleanup();
    };

    const onParentAbort = () => {
      abortController.abort();
      if (!settled) {
        failSend('delivery_aborted');
      } else {
        cleanup();
      }
    };
    upload.signal?.addEventListener('abort', onParentAbort, { once: true });
    activeCleanupsRef.current.add(cleanupEntry);

    const runIsolatedSend = async () => {
      if (files.length > 0) {
        for (let i = 0; i < files.length; i += 1) {
          if (isAborted() || abortController.signal.aborted) {
            failSend('delivery_aborted');
            return;
          }
          const file = files[i]!;
          try {
            const uploaded = optsRef.current.uploadIsolatedFile
              ? await optsRef.current.uploadIsolatedFile({
                  file,
                  signal: abortController.signal,
                  serverId: startedServerId,
                  sessionName: startedSessionName,
                  accountUserId: startedAccountUserId,
                })
              : await (async () => {
                  const res = await uploadFileWithDirectFallback({
                    ws: startedWs as Parameters<typeof uploadFileWithDirectFallback>[0]['ws'],
                    serverId: startedServerId,
                    ...(companionAccountUserId ? { accountUserId: companionAccountUserId } : {}),
                    sessionName: startedSessionName,
                    file,
                    clientUploadId: `pc-cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    onProgress: (pct) => upload.onProgress?.('uploading', pct, 100),
                    signal: abortController.signal,
                  });
                  const daemonPath = typeof res.attachment?.daemonPath === 'string'
                    ? res.attachment.daemonPath.trim()
                    : '';
                  if (!daemonPath) throw new Error('attachment_path_missing');
                  return {
                    daemonPath,
                    id: res.attachment.id,
                    serverId: res.attachment.serverId ?? startedServerId,
                  };
                })();
            if (isAborted() || abortController.signal.aborted) {
              failSend('delivery_aborted');
              return;
            }
            uploadedRecords.push({
              path: uploaded.daemonPath,
              name: file.name,
              seq: i + 1,
              ...(uploaded.id ? { id: uploaded.id } : {}),
              serverId: uploaded.serverId ?? startedServerId,
            });
          } catch (err) {
            const errMsg = err instanceof Error && err.message.includes('account_scope_relay_unavailable')
              ? 'account_scope_relay_unavailable'
              : (isAborted() || abortController.signal.aborted ? 'delivery_aborted' : 'upload_failed');
            failSend(errMsg);
            return;
          }
        }
      }

      if (isAborted() || abortController.signal.aborted) {
        failSend('delivery_aborted');
        return;
      }

      if (!mountedRef.current || activeScopeKeyRef.current !== startedScopeKey) {
        reportOnce({ ok: false, error: 'session_changed' });
        cleanup();
        return;
      }

      const finalText = formatIsolatedMessageText(sharedText, uploadedRecords, optsRef.current.isShellLike);
      if (!finalText && uploadedRecords.length === 0) {
        failSend('empty_text');
        return;
      }

      const commandId = optsRef.current.makeCommandId();
      currentCommandId = commandId;
      const payload: Record<string, unknown> = {
        sessionName: startedSessionName,
        text: finalText,
        ...(optsRef.current.uiLocale ? { uiLocale: optsRef.current.uiLocale } : {}),
        commandId,
      };

      receiptTimer = setTimeout(() => {
        failSend('send_unconfirmed');
      }, SEND_RECEIPT_TIMEOUT_MS);

      const canObserveWsAck = Boolean(startedWs?.onMessage);
      if (startedWs?.onMessage) {
        unsubWs = startedWs.onMessage((msg) => {
          if (msg.type === MSG_COMMAND_ACK && msg.commandId === commandId) {
            if (msg.status === 'error' || msg.status === 'conflict') {
              failSend(msg.error || 'send_rejected');
            } else {
              succeedSend();
            }
          } else if (msg.type === MSG_COMMAND_FAILED && msg.commandId === commandId) {
            failSend(msg.reason || 'send_failed');
          }
        });
      }

      let transport: 'ws' | 'http';
      try {
        transport = dispatchSessionSend(
          startedWs,
          startedServerId,
          payload,
          (httpErr) => {
            failSend(httpErr instanceof Error ? httpErr.message : 'http_send_failed');
          },
          () => {
            // HTTP POST /send only relays to daemon without waiting for command.ack.
            // Only confirm success if a daemon command.ack arrives via WS; otherwise
            // fail as unconfirmed and preserve capture draft instead of faking ok: true.
            if (!canObserveWsAck) {
              failSend('send_unconfirmed');
            }
          },
          {
            externalRelayOrigin: startedRelayOrigin,
            ...(companionAccountUserId ? { accountUserId: companionAccountUserId } : {}),
          },
        );
      } catch (err) {
        failSend(err instanceof Error ? err.message : 'send_failed');
        return;
      }

      optsRef.current.onSend?.(startedSessionName, finalText, {
        commandId,
        ...(uploadedRecords.length > 0
          ? {
              attachments: uploadedRecords.map((a) => ({
                id: a.id ?? a.path,
                daemonPath: a.path,
                originalName: a.name,
              })),
            }
          : {}),
      });

      if (transport === 'ws' && !canObserveWsAck) {
        failSend('send_unconfirmed');
      }
    };

    void runIsolatedSend();
  }, [
    opts.pendingSharedUpload,
    opts.activeSessionName,
    opts.serverId,
    opts.externalRelayOrigin,
    opts.accountUserId,
    opts.attachmentDraftKey,
    opts.hydratedAttachmentDraftKey,
    opts.composerUploadKey,
  ]);
}
