import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { ImportantMemoryScopeType } from '@shared/important-memory.js';
import {
  IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES,
  type CompactionRunRecord,
} from '@shared/important-memory-compaction.js';
import type { ImportantMemoryMutationOptions } from './important-memory-api.js';
import {
  fetchCompactionRunsApi,
  revertCompactionRunApi,
  runManualCompactionViaServer,
  type CompactionApiError,
} from './important-memory-compaction-api.js';

export interface CompactionController {
  running: boolean;
  historyOpen: boolean;
  historyLoading: boolean;
  revertingId: string | null;
  runs: CompactionRunRecord[];
  toast: { kind: 'ok' | 'info' | 'warn'; text: string } | null;
  dismissToast: () => void;
  runCompactNow: () => Promise<void>;
  toggleHistory: () => Promise<void>;
  revertRun: (runId: string) => Promise<void>;
}

function translateCompactionError(
  err: unknown,
  t: (key: string) => string,
): string {
  const code = (err as CompactionApiError | undefined)?.errorCode;
  if (code === 'compaction_revert_conflict') return t('memoryCenter.compaction.errRevertConflict');
  if (code === 'compaction_scope_mismatch') return t('memoryCenter.compaction.errScopeMismatch');
  if (code === 'compaction_run_already_reverted') return t('memoryCenter.compaction.errAlreadyReverted');
  if (code === 'revision_mismatch' || code === 'lock_busy') return t('memoryCenter.compaction.toastConflictRetry');
  if (code === 'important_memory_field_too_long') return t('memoryCenter.compaction.errTooLong');
  if (code === 'daemon_outcome_unknown') return t('memoryCenter.compaction.errOutcomeUnknown');
  return t('memoryCenter.actionFailed');
}

/**
 * Scope-isolated compaction controller: resets history/toast/busy state immediately
 * on account or scope switch, drops stale late responses via generation counter,
 * and sends expected scope coordinates on revert.
 */
export function useCompactionController(input: {
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  mutationOpts: ImportantMemoryMutationOptions;
  onError?: (msg: string) => void;
}): CompactionController {
  const { scopeType, scopeId, mutationOpts, onError } = input;
  const { t } = useTranslation();
  const scopeToken = `${mutationOpts.accountUserId ?? ''}|${mutationOpts.serverId ?? ''}|${scopeType}|${scopeId}`;
  const reqGenRef = useRef(0);
  const scopeTokenRef = useRef(scopeToken);
  const prevScopeTokenRef = useRef(scopeToken);
  scopeTokenRef.current = scopeToken;

  const [running, setRunning] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [revertingId, setRevertingId] = useState<string | null>(null);
  const [runs, setRuns] = useState<CompactionRunRecord[]>([]);
  const [toast, setToast] = useState<{ kind: 'ok' | 'info' | 'warn'; text: string } | null>(null);

  // Immediately clear stale runs, toast, and pending flags whenever scope or account actually changes.
  useEffect(() => {
    if (prevScopeTokenRef.current === scopeToken) return;
    prevScopeTokenRef.current = scopeToken;
    reqGenRef.current += 1;
    setRuns([]);
    setHistoryOpen(false);
    setHistoryLoading(false);
    setRevertingId(null);
    setRunning(false);
    setToast(null);
  }, [scopeToken]);

  const loadRuns = useCallback(async () => {
    const gen = ++reqGenRef.current;
    const activeToken = scopeTokenRef.current;
    setHistoryLoading(true);
    try {
      const res = await fetchCompactionRunsApi({ scopeType, scopeId, limit: 15 }, mutationOpts);
      if (gen !== reqGenRef.current || activeToken !== scopeTokenRef.current) return;
      setRuns(Array.isArray(res.runs) ? res.runs : []);
    } catch (err) {
      if (gen !== reqGenRef.current || activeToken !== scopeTokenRef.current) return;
      onError?.(translateCompactionError(err, t));
    } finally {
      if (gen === reqGenRef.current && activeToken === scopeTokenRef.current) {
        setHistoryLoading(false);
      }
    }
  }, [scopeType, scopeId, mutationOpts, onError, t]);

  const runCompactNow = useCallback(async () => {
    if (running) return;
    const activeToken = scopeTokenRef.current;
    setRunning(true);
    setToast(null);
    try {
      const res = await runManualCompactionViaServer(scopeType, scopeId, mutationOpts);
      if (activeToken !== scopeTokenRef.current) return;
      if (res.status === 'skipped_leased') {
        setToast({ kind: 'info', text: t('memoryCenter.compaction.toastLeased') });
      } else if (res.status === 'skipped_empty' || res.status === 'skipped_no_change') {
        setToast({ kind: 'info', text: t('memoryCenter.compaction.toastClean') });
      } else if (res.status === 'revision_mismatch') {
        setToast({ kind: 'warn', text: t('memoryCenter.compaction.toastConflictRetry') });
      } else {
        setToast({
          kind: 'ok',
          text: t('memoryCenter.compaction.toastDone', {
            merged: res.mergedCount,
            superseded: res.supersededCount,
            conflicts: res.conflictCount,
            saved: res.tokensSaved,
          }),
        });
        if (historyOpen) void loadRuns();
      }
    } catch (err) {
      if (activeToken !== scopeTokenRef.current) return;
      onError?.(translateCompactionError(err, t));
    } finally {
      if (activeToken === scopeTokenRef.current) setRunning(false);
    }
  }, [running, scopeType, scopeId, mutationOpts, t, historyOpen, loadRuns, onError]);

  const toggleHistory = useCallback(async () => {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next) await loadRuns();
  }, [historyOpen, loadRuns]);

  const revertRun = useCallback(async (runId: string) => {
    const activeToken = scopeTokenRef.current;
    const target = runs.find((r) => r.id === runId);
    if (!target || target.scopeType !== scopeType || target.scopeId !== scopeId) {
      onError?.(t('memoryCenter.compaction.errScopeMismatch'));
      return;
    }
    setRevertingId(runId);
    try {
      const res = await revertCompactionRunApi(runId, { scopeType, scopeId }, mutationOpts);
      if (activeToken !== scopeTokenRef.current) return;
      if (!res.ok) {
        setToast({ kind: 'warn', text: t('memoryCenter.compaction.errRevertConflict') });
        return;
      }
      setToast({
        kind: 'ok',
        text: t('memoryCenter.compaction.toastReverted', { count: res.restoredIds?.length ?? 0 }),
      });
      await loadRuns();
    } catch (err) {
      if (activeToken !== scopeTokenRef.current) return;
      onError?.(translateCompactionError(err, t));
    } finally {
      if (activeToken === scopeTokenRef.current) setRevertingId(null);
    }
  }, [runs, scopeType, scopeId, mutationOpts, t, loadRuns, onError]);

  return {
    running,
    historyOpen,
    historyLoading,
    revertingId,
    runs,
    toast,
    dismissToast: () => setToast(null),
    runCompactNow,
    toggleHistory,
    revertRun,
  };
}

export function CompactionToolbarButtons({
  controller,
  disabled,
}: {
  controller: CompactionController;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <button
        type="button"
        class="mc-btn mc-btn-secondary mc-btn-sm"
        data-testid="mc-compact-now-btn"
        disabled={disabled || controller.running}
        onClick={() => { void controller.runCompactNow(); }}
      >
        {controller.running ? t('memoryCenter.compaction.running') : t('memoryCenter.compaction.compactNow')}
      </button>
      <button
        type="button"
        class={`mc-btn mc-btn-ghost mc-btn-sm${controller.historyOpen ? ' is-active' : ''}`}
        data-testid="mc-compaction-history-btn"
        aria-expanded={controller.historyOpen}
        disabled={disabled}
        onClick={() => { void controller.toggleHistory(); }}
      >
        {t('memoryCenter.compaction.historyBtn')}
      </button>
    </>
  );
}

export function CompactionStatusPanels({ controller }: { controller: CompactionController }) {
  const { t } = useTranslation();
  return (
    <>
      {controller.toast && (
        <div
          class={`mc-compaction-toast is-${controller.toast.kind}`}
          data-testid="mc-compaction-toast"
          role="status"
        >
          <span>{controller.toast.text}</span>
          <button
            type="button"
            class="mc-btn mc-btn-ghost mc-btn-xs"
            onClick={controller.dismissToast}
            aria-label={t('memoryCenter.dismiss')}
          >
            ×
          </button>
        </div>
      )}

      {controller.historyOpen && (
        <section class="mc-compaction-history" data-testid="mc-compaction-history">
          <div class="mc-compaction-history-head">
            <h4 class="mc-compaction-history-title">{t('memoryCenter.compaction.historyTitle')}</h4>
            <button
              type="button"
              class="mc-btn mc-btn-ghost mc-btn-xs"
              onClick={() => { void controller.toggleHistory(); }}
            >
              ×
            </button>
          </div>

          {controller.historyLoading ? (
            <div class="mc-loading">{t('common.loading', 'Loading...')}</div>
          ) : controller.runs.length === 0 ? (
            <div class="mc-empty-inline">{t('memoryCenter.compaction.historyEmpty')}</div>
          ) : (
            <div class="mc-compaction-run-list">
              {controller.runs.map((run) => {
                const isApplied = run.status === IMPORTANT_MEMORY_COMPACTION_RUN_STATUSES.APPLIED;
                const saved = Math.max(0, run.tokensBefore - run.tokensAfter);
                const summaryLine = run.counts
                  ? t('memoryCenter.compaction.runSummaryCounts', {
                      merged: run.counts.merged + run.counts.compressed,
                      superseded: run.counts.superseded,
                      conflicts: run.counts.conflicted,
                      demoted: run.counts.demoted,
                    })
                  : run.summary;
                return (
                  <div key={run.id} class="mc-compaction-run-row" data-testid="mc-compaction-run-row">
                    <div class="mc-compaction-run-main">
                      <div class="mc-compaction-run-meta">
                        <span class={`mc-badge${isApplied ? ' mc-badge-always' : ' mc-badge-muted'}`}>
                          {isApplied ? t('memoryCenter.compaction.statusApplied') : t('memoryCenter.compaction.statusReverted')}
                        </span>
                        <span class="mc-compaction-run-tokens">
                          {t('memoryCenter.compaction.tokensDelta', {
                            before: run.tokensBefore,
                            after: run.tokensAfter,
                            saved,
                          })}
                        </span>
                        <span class="mc-compaction-run-time">{new Date(run.createdAt).toLocaleString()}</span>
                      </div>
                      {summaryLine && <p class="mc-compaction-run-summary">{summaryLine}</p>}
                    </div>
                    {isApplied && (
                      <button
                        type="button"
                        class="mc-btn mc-btn-secondary mc-btn-xs"
                        data-testid="mc-compaction-revert-btn"
                        disabled={controller.revertingId === run.id}
                        onClick={() => { void controller.revertRun(run.id); }}
                      >
                        {controller.revertingId === run.id
                          ? t('memoryCenter.compaction.reverting')
                          : t('memoryCenter.compaction.revertRun')}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </>
  );
}
