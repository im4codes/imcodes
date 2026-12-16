import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { isTaskPairAggregateId } from '@shared/task-pair.js';
import type { TaskPairBriefResponse } from '@shared/task-pair-brief.js';
import {
  isTaskPairChecklistCounts,
  parseTaskPairChecklist,
  type TaskPairChecklistCounts,
} from '@shared/task-pair-checklist.js';
import { redactTaskPairInternalTaskIds } from '@shared/task-pair-display.js';
import { fetchServerTaskPairBrief } from '../api.js';
import {
  getCachedTaskPairBrief,
  receiveTaskPairBrief,
  requestTaskPairBrief,
  subscribeTaskPairBriefs,
  taskPairBriefStatus,
  type TaskPairBriefStatus,
} from '../task-pair-brief-store.js';
import { ChatMarkdown } from './ChatMarkdown.js';

type InFlightHttpBrief = {
  promise: Promise<TaskPairBriefResponse>;
  controller: AbortController;
  subscribers: number;
};

const inFlightHttpBriefs = new Map<string, InFlightHttpBrief>();

export function formatTaskPairBriefSourceVersion(input: {
  ts?: unknown;
  toStatus?: unknown;
  round?: unknown;
}): string {
  const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) ? String(input.ts) : '';
  const toStatus = typeof input.toStatus === 'string' ? input.toStatus : '';
  const round = typeof input.round === 'number' && Number.isFinite(input.round) ? String(input.round) : '';
  return `${ts}:${toStatus}:${round}`;
}

function acquireHttpBriefFetch(serverId: string, taskId: string, scopeKey: string): {
  promise: Promise<TaskPairBriefResponse>;
  release: (invalidate?: boolean) => void;
} {
  const key = scopeKey || `${serverId}\0${taskId}`;
  let entry = inFlightHttpBriefs.get(key);
  if (!entry) {
    const controller = new AbortController();
    const promise = fetchServerTaskPairBrief(serverId, taskId, { signal: controller.signal })
      .finally(() => {
        if (inFlightHttpBriefs.get(key) === entry) {
          inFlightHttpBriefs.delete(key);
        }
      });
    entry = { promise, controller, subscribers: 0 };
    inFlightHttpBriefs.set(key, entry);
  }
  entry.subscribers += 1;
  let released = false;
  return {
    promise: entry.promise,
    release: (invalidate = false) => {
      if (released) return;
      released = true;
      if (invalidate && inFlightHttpBriefs.get(key) === entry) {
        inFlightHttpBriefs.delete(key);
      }
      entry!.subscribers -= 1;
      if (entry!.subscribers <= 0) {
        if (inFlightHttpBriefs.get(key) === entry) {
          inFlightHttpBriefs.delete(key);
        }
        entry!.controller.abort();
      }
    },
  };
}

/** Remove checklist rows from the markdown body: the separate checklist uses a
 * two-column implemented/audited view so both boxes remain understandable. */
function markdownWithoutChecklist(brief: string): string {
  let fenced = false;
  let fenceChar = '';
  return brief.split(/\r?\n/u).filter((line) => {
    const fence = line.match(/^\s*(`{3,}|~{3,})/u);
    if (fence) {
      const char = fence[1]![0]!;
      if (!fenced) { fenced = true; fenceChar = char; }
      else if (char === fenceChar) fenced = false;
      return true;
    }
    if (fenced) return true;
    return !/^\s*-\s+\[[ xX]\](?:\[[ xX]\])?\s+/u.test(line);
  }).join('\n').trim();
}

/**
 * The brief text for a row that carries only `briefRevision`: cached by
 * revision, requested from the daemon only once a viewer wants it (opens the
 * section or copies), and re-rendered when the answer arrives.
 */
function useLazyBrief(taskId: string, revision: string, wanted: boolean): { text: string | undefined; status: TaskPairBriefStatus } {
  const [, rerender] = useState(0);
  const lastStatus = useRef<TaskPairBriefStatus>('idle');
  useEffect(() => {
    if (!revision) return undefined;
    lastStatus.current = taskPairBriefStatus(revision);
    return subscribeTaskPairBriefs(() => {
      const next = taskPairBriefStatus(revision);
      if (next === lastStatus.current) return;
      lastStatus.current = next;
      rerender((value) => value + 1);
    });
  }, [revision]);
  useEffect(() => {
    if (revision && wanted) requestTaskPairBrief(taskId, revision);
  }, [taskId, revision, wanted]);
  return revision
    ? { text: getCachedTaskPairBrief(revision), status: taskPairBriefStatus(revision) }
    : { text: undefined, status: 'idle' };
}

type TaskPairBriefProps = {
  /** Full text (legacy payloads). Absent when the row only carries a revision. */
  brief?: string;
  /** Content hash of the brief the daemon holds; the text is fetched on demand. */
  briefRevision?: string;
  /** Daemon-computed counts, shown without the text. */
  checklist?: TaskPairChecklistCounts;
  /** Event/row generation for invalidating stale HTTP briefs when briefRevision is absent. */
  sourceVersion?: string | number;
  taskId: string;
  serverId?: string | null;
  className?: string;
  defaultOpen?: boolean;
};

export function TaskPairBrief(props: TaskPairBriefProps) {
  return <TaskPairBriefView key={`${props.taskId}\0${props.serverId ?? ''}`} {...props} />;
}

function TaskPairBriefView(props: TaskPairBriefProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(() => props.defaultOpen === true);
  const [checklistOpen, setChecklistOpen] = useState(false);
  const contentId = useId();
  const checklistId = useId();
  const [copied, setCopied] = useState(false);
  const [copyRequested, setCopyRequested] = useState(false);
  const inline = typeof props.brief === 'string' ? props.brief.trim() : '';
  const revision = !inline && typeof props.briefRevision === 'string' ? props.briefRevision : '';
  const isAggregate = isTaskPairAggregateId(props.taskId);
  const serverId = typeof props.serverId === 'string' && props.serverId.trim() && !isAggregate ? props.serverId.trim() : '';
  const checklistSig = isTaskPairChecklistCounts(props.checklist)
    ? `${props.checklist.total}:${props.checklist.implemented}:${props.checklist.audited}`
    : '';
  const versionSig = props.sourceVersion !== undefined && props.sourceVersion !== null ? String(props.sourceVersion) : '';
  const legacyKey = !revision ? `${checklistSig}\0${versionSig}` : '';
  const fetchScopeKey = `${serverId}\0${props.taskId}\0${revision}\0${legacyKey}`;
  const latestScopeKeyRef = useRef(fetchScopeKey);
  latestScopeKeyRef.current = fetchScopeKey;
  const [httpState, setHttpState] = useState<{
    scopeKey: string;
    status: 'idle' | 'loading' | 'loaded' | 'failed';
    brief?: string;
    checklist?: TaskPairChecklistCounts;
    retryNonce: number;
  }>({ scopeKey: fetchScopeKey, status: 'idle', retryNonce: 0 });
  const effectiveHttpLoaded = httpState.status === 'loaded' && httpState.scopeKey === fetchScopeKey;
  const effectiveHttpFailed = httpState.status === 'failed' && httpState.scopeKey === fetchScopeKey;
  const wanted = open || checklistOpen || copyRequested;
  const lazy = useLazyBrief(props.taskId, revision, wanted);
  const needsHttpFallback = Boolean(serverId && !inline && lazy.text === undefined && (!revision || lazy.status === 'failed'));
  useEffect(() => {
    if (!wanted && httpState.scopeKey === fetchScopeKey && httpState.status === 'loaded' && httpState.brief === '') {
      setHttpState((prev) => ({ scopeKey: fetchScopeKey, status: 'idle', retryNonce: prev.retryNonce }));
    }
  }, [wanted, fetchScopeKey, httpState.scopeKey, httpState.status, httpState.brief]);
  useEffect(() => {
    if (!wanted || !needsHttpFallback || effectiveHttpLoaded || effectiveHttpFailed) return undefined;
    let cancelled = false;
    const expectedServerId = serverId;
    const expectedTaskId = props.taskId;
    const expectedScopeKey = fetchScopeKey;
    setHttpState((prev) => (prev.status === 'loading' && prev.scopeKey === expectedScopeKey
      ? prev
      : { scopeKey: expectedScopeKey, status: 'loading', retryNonce: prev.retryNonce }));
    const req = acquireHttpBriefFetch(expectedServerId, expectedTaskId, expectedScopeKey);
    req.promise
      .then((res) => {
        if (cancelled || latestScopeKeyRef.current !== expectedScopeKey) return;
        if (res?.ok && (res.taskId === undefined || res.taskId === expectedTaskId)) {
          const rawBrief = typeof res.brief === 'string' ? res.brief : '';
          const trimmedBrief = rawBrief.trim();
          const fetchedRev = typeof res.briefRevision === 'string' && res.briefRevision ? res.briefRevision : '';
          if (fetchedRev && trimmedBrief.length > 0) {
            receiveTaskPairBrief(expectedTaskId, fetchedRev, rawBrief);
          }
          setHttpState((prev) => ({
            ...prev,
            scopeKey: expectedScopeKey,
            status: 'loaded',
            brief: trimmedBrief,
            checklist: isTaskPairChecklistCounts(res.checklist) ? res.checklist : undefined,
          }));
        } else {
          setHttpState((prev) => ({ ...prev, scopeKey: expectedScopeKey, status: 'failed' }));
        }
      })
      .catch(() => {
        if (cancelled || latestScopeKeyRef.current !== expectedScopeKey) return;
        setHttpState((prev) => ({ ...prev, scopeKey: expectedScopeKey, status: 'failed' }));
      });
    return () => {
      cancelled = true;
      req.release(latestScopeKeyRef.current !== expectedScopeKey);
    };
  }, [wanted, needsHttpFallback, serverId, props.taskId, fetchScopeKey, httpState.retryNonce]);
  const hasHttpLoaded = effectiveHttpLoaded;
  const brief = inline || (lazy.text !== undefined ? lazy.text.trim() : '') || (hasHttpLoaded ? (httpState.brief ?? '') : '');
  const available = !!inline || lazy.text !== undefined || hasHttpLoaded;
  const hasFailed = !available && (
    revision
      ? (lazy.status === 'failed' && (!serverId || effectiveHttpFailed))
      : (serverId ? effectiveHttpFailed : false)
  );
  const copy = async (text: string) => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const textarea = document.createElement('textarea');
        textarea.value = text; textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed'; textarea.style.opacity = '0';
        document.body.appendChild(textarea); textarea.select(); document.execCommand('copy'); textarea.remove();
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch { setCopied(false); }
  };
  // A copy asked for before the text arrived completes as soon as it does.
  useEffect(() => {
    if (!copyRequested) return;
    if (available) {
      setCopyRequested(false);
      if (brief) void copy(brief);
    } else if (hasFailed) {
      setCopyRequested(false);
    }
  }, [copyRequested, available, brief, hasFailed]);
  const parsed = useMemo(() => brief ? parseTaskPairChecklist(brief) : [], [brief]);
  const markdown = useMemo(() => open ? markdownWithoutChecklist(brief) : '', [brief, open]);
  const displayMarkdown = useMemo(() => (markdown ? redactTaskPairInternalTaskIds(markdown) : ''), [markdown]);
  const parsedCounts = useMemo(() => ({ total: parsed.length, implemented: parsed.filter((item) => item.implemented).length, audited: parsed.filter((item) => item.audited).length }), [parsed]);
  if (!inline && !revision && !serverId) return null;
  const counts = available
    ? (brief ? parsedCounts : (hasHttpLoaded ? httpState.checklist : undefined) ?? props.checklist ?? { total: 0, implemented: 0, audited: 0 })
    : props.checklist ?? { total: 0, implemented: 0, audited: 0 };
  const checklist = parsed;
  const implementedCount = counts.implemented;
  const auditedCount = counts.audited;
  const countsKnown = (available || !!props.checklist)
    && [counts.total, implementedCount, auditedCount].every(value => Number.isSafeInteger(value) && value >= 0)
    && implementedCount <= counts.total && auditedCount <= counts.total;
  const checklistLabel = countsKnown
    ? `${t('taskPair.checklist_toggle')}: ${t('taskPair.implemented')} ${implementedCount}/${counts.total}, ${t('taskPair.audited')} ${auditedCount}/${counts.total}`
    : t('taskPair.checklist_toggle');
  const loading = !available && !hasFailed;
  const retryFailedLoad = (shouldRetry: boolean) => {
    if (!shouldRetry) return;
    if (revision && lazy.status === 'failed') requestTaskPairBrief(props.taskId, revision);
    if (serverId && !inline && effectiveHttpFailed) {
      setHttpState((prev) => ({ scopeKey: fetchScopeKey, status: 'idle', retryNonce: prev.retryNonce + 1 }));
    }
  };
  return (
    <section onClick={(event) => event.stopPropagation()} class={`task-pair-brief${props.className ? ` ${props.className}` : ''}`} data-testid={`task-pair-brief-${props.taskId}`}>
      <div class="task-pair-brief-actions">
        <button type="button" class="task-pair-brief-toggle" aria-expanded={open} aria-controls={contentId} onClick={() => { retryFailedLoad(!open); setOpen((value) => !value); }}>
          {t(open ? 'taskPair.brief_collapse' : 'taskPair.brief_expand')}
        </button>
        <button type="button" class="task-pair-brief-copy" onClick={() => { if (brief) void copy(brief); else { if (hasHttpLoaded && httpState.brief === '') setHttpState((prev) => ({ scopeKey: fetchScopeKey, status: 'idle', retryNonce: prev.retryNonce + 1 })); else retryFailedLoad(true); setCopyRequested(true); } }} aria-label={t(copied ? 'taskPair.brief_copied' : 'taskPair.brief_copy')} title={t(copied ? 'taskPair.brief_copied' : 'taskPair.brief_copy')}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            {copied ? <path d="m5 12 4 4L19 6" /> : <><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>}
          </svg>
        </button>
        <button type="button" class="task-pair-brief-checklist-toggle" aria-label={checklistLabel} title={checklistLabel} aria-expanded={checklistOpen} aria-controls={checklistId} onClick={() => { retryFailedLoad(!checklistOpen); setChecklistOpen((value) => !value); }}>
          <span class="task-pair-brief-checklist-label" aria-hidden="true">{t('taskPair.checklist_toggle')}</span>
          <span class="task-pair-brief-checklist-summary" aria-hidden="true">
            {countsKnown ? `${implementedCount}/${counts.total} : ${auditedCount}/${counts.total}` : '— : —'}
          </span>
        </button>
      </div>
      {checklistOpen && <div id={checklistId} class="task-pair-brief-checklist-panel task-pair-brief-content" role="region" aria-label={t('taskPair.checklist_toggle')} aria-busy={!available && loading} tabIndex={0}>
        {!available && <span class="task-pair-brief-status">{loading ? t('taskPair.brief_loading') : t('taskPair.brief_unavailable')}</span>}
        {available && checklist.length === 0 && <span class="task-pair-brief-status">{t('taskPair.checklist_empty')}</span>}
        {checklist.length > 0 && <div class="task-pair-brief-checklist">
          <div class="task-pair-brief-checklist-heading"><span title={t('taskPair.implemented')}>{t('taskPair.implemented')}</span><span title={t('taskPair.audited')}>{t('taskPair.audited')}</span><span>{t('taskPair.brief_checklist')}</span></div>
          {checklist.map((item) => <div class="task-pair-brief-checklist-row" key={item.index}>
            <input type="checkbox" checked={item.implemented} readOnly disabled aria-label={t('taskPair.implemented')} />
            {item.hasAuditBox ? <input type="checkbox" checked={item.audited} readOnly disabled aria-label={t('taskPair.audited')} /> : <span title={t('taskPair.checklist_no_audit')} aria-label={t('taskPair.checklist_no_audit')}>—</span>}
            <span>{item.index}. {redactTaskPairInternalTaskIds(item.text)}</span>
          </div>)}
        </div>}
      </div>}
      {open && <div id={contentId} class="task-pair-brief-content" role="region" aria-label={t('taskPair.brief_content')} aria-busy={!available && loading} tabIndex={0}>
        {!available && <span class="task-pair-brief-status">{loading ? t('taskPair.brief_loading') : t('taskPair.brief_unavailable')}</span>}
        {available && !displayMarkdown && <span class="task-pair-brief-status">{t('taskMode.brief_empty')}</span>}
        {displayMarkdown && <ChatMarkdown text={displayMarkdown} cacheKey={`task-pair-brief:${props.taskId}`} />}
        {available && displayMarkdown && (
          <div class="task-pair-brief-bottom-actions">
            <button
              type="button"
              class="task-pair-brief-collapse-bottom"
              onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
              }}
              aria-label={t('taskPair.brief_collapse')}
              title={t('taskPair.brief_collapse')}
            >
              <span aria-hidden="true">▲</span>
              <span>{t('taskPair.brief_collapse')}</span>
            </button>
          </div>
        )}
      </div>}
    </section>
  );
}
