import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_VIEW_SCOPES,
  type WorkReportGroupInfo,
  type WorkReportRecord,
  type WorkReportViewScope,
} from '@shared/work-reports.js';
import {
  WORK_PLAN_CADENCE_LIST,
  WORK_PLAN_LIMITS,
  WORK_PLAN_STATUSES,
  WORK_PLAN_STATUS_LIST,
  type WorkPlanCadence,
  type WorkPlanCounts,
  type WorkPlanListFilter,
  type WorkPlanRecord,
  type WorkPlanStatus,
} from '@shared/work-plans.js';
import type { DeliverableItem, DeliverableRecord } from '@shared/deliverables.js';
import {
  deleteWorkPlan,
  executeWorkPlanInSession,
  getWorkPlan,
  listDraftAndPausedWorkPlans,
  listWorkPlans,
  sendWorkPlanExecutionPrompt,
  updateWorkPlan,
  type WorkPlanSessionOption,
} from '../api/work-plans.js';
import { getWorkReportsStoreEpoch } from '../work-reports-store.js';
import {
  WorkPlanDetailDrawer,
  type WorkPlanPendingRetry,
} from './WorkPlanDetailDrawer.js';
import { WorkPlanEditorModal } from './WorkPlanEditorModal.js';

export interface WorkPlansViewProps {
  availableSessions?: WorkPlanSessionOption[];
  defaultTarget?: WorkPlanSessionOption | null;
  openPlanRequest?: { planId: string; seq: number } | null;
  externalRefreshTick?: number;
  onProposedCountChange?: (count: number) => void;
  onOpenReport: (report: WorkReportRecord) => void;
  onDismissOverlay?: () => void;
  onJumpToSession?: (serverId: string, sessionName: string, title?: string) => void;
  onOpenCloudDoc?: (docId: string) => void;
  onOpenLocalDeliverable?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
  onDrawerOpenChange?: (open: boolean) => void;
}

const SEARCH_DEBOUNCE_MS = 250;

function emptyCounts(): WorkPlanCounts {
  return {
    total: 0,
    draft: 0,
    proposed: 0,
    active: 0,
    paused: 0,
    completed: 0,
    cancelled: 0,
    starred: 0,
    byProject: [],
  };
}

function formatRelativeTime(ts: number, t: (k: string, o?: Record<string, unknown>) => string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t('workReports.timeJustNow');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t('workReports.timeMinutesAgo', { count: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t('workReports.timeHoursAgo', { count: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return t('workReports.timeDaysAgo', { count: diffDay });
  try {
    return new Date(ts).toLocaleDateString();
  } catch {
    return '';
  }
}

export function WorkPlansView({
  availableSessions = [],
  defaultTarget = null,
  openPlanRequest = null,
  externalRefreshTick = 0,
  onProposedCountChange,
  onOpenReport,
  onDismissOverlay,
  onJumpToSession,
  onOpenCloudDoc,
  onOpenLocalDeliverable,
  onDrawerOpenChange,
}: WorkPlansViewProps) {
  const { t } = useTranslation();

  const [scope, setScope] = useState<WorkReportViewScope>(WORK_REPORT_VIEW_SCOPES.MINE);
  const [selectedGroupId, setSelectedGroupId] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<WorkPlanStatus | ''>('');
  const [draftOrPausedOnly, setDraftOrPausedOnly] = useState(false);
  const [cadenceFilter, setCadenceFilter] = useState<WorkPlanCadence | ''>('');
  const [projectName, setProjectName] = useState('');
  const [starredOnly, setStarredOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [refreshTick, setRefreshTick] = useState(0);

  const [items, setItems] = useState<WorkPlanRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<WorkPlanCounts>(emptyCounts);
  const [groups, setGroups] = useState<WorkReportGroupInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const [pendingRetry, setPendingRetry] = useState<WorkPlanPendingRetry | null>(null);

  const [selectedPlan, setSelectedPlan] = useState<WorkPlanRecord | null>(null);
  const [feedbackReports, setFeedbackReports] = useState<WorkReportRecord[]>([]);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [editorState, setEditorState] = useState<{ open: boolean; mode: 'create' | 'edit'; plan: WorkPlanRecord | null }>({
    open: false,
    mode: 'create',
    plan: null,
  });

  const reqSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const tRef = useRef(t);
  tRef.current = t;
  const pageSize = WORK_PLAN_LIMITS.DEFAULT_PAGE_SIZE;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      detailSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    onDrawerOpenChange?.(Boolean(selectedPlan) || editorState.open);
  }, [editorState.open, onDrawerOpenChange, selectedPlan]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editorState.open) return;
      if (selectedPlan) {
        e.preventDefault();
        e.stopPropagation();
        setSelectedPlan(null);
        setFeedbackReports([]);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [editorState.open, selectedPlan]);

  const buildFilter = useCallback((): Omit<WorkPlanListFilter, 'page' | 'pageSize'> => {
    const filter: Omit<WorkPlanListFilter, 'page' | 'pageSize'> = { scope };
    if (scope === WORK_REPORT_VIEW_SCOPES.GROUP && selectedGroupId) {
      filter.groupId = selectedGroupId;
    }
    if (debouncedQuery) filter.q = debouncedQuery;
    if (!draftOrPausedOnly && statusFilter) filter.status = statusFilter;
    if (cadenceFilter) filter.cadence = cadenceFilter;
    if (projectName) filter.projectName = projectName;
    if (starredOnly) filter.starredOnly = true;
    return filter;
  }, [cadenceFilter, debouncedQuery, draftOrPausedOnly, projectName, scope, selectedGroupId, statusFilter, starredOnly]);

  useEffect(() => {
    let active = true;
    const seq = ++reqSeqRef.current;
    const storeEpoch = getWorkReportsStoreEpoch();
    setLoading(true);
    setError(null);
    const filter = buildFilter();
    const request = draftOrPausedOnly
      ? listDraftAndPausedWorkPlans(filter, page, pageSize)
      : listWorkPlans({ ...filter, page, pageSize });

    void request
      .then((res) => {
        if (!active || !mountedRef.current || reqSeqRef.current !== seq) return;
        if (getWorkReportsStoreEpoch() !== storeEpoch) return;
        setItems(res.items);
        setTotal(res.total);
        setCounts(res.counts);
        setGroups(res.groups ?? []);
        if (scope === WORK_REPORT_VIEW_SCOPES.MINE) {
          onProposedCountChange?.(res.counts.proposed);
        }
        setSelectedPlan((prev) => {
          if (!prev) return null;
          return res.items.find((it) => it.id === prev.id) ?? prev;
        });
      })
      .catch((err) => {
        if (!active || !mountedRef.current || reqSeqRef.current !== seq) return;
        setError(err instanceof Error && err.message ? err.message : tRef.current('workPlans.loadFailed'));
      })
      .finally(() => {
        if (active && mountedRef.current && reqSeqRef.current === seq) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
      reqSeqRef.current += 1;
    };
  }, [buildFilter, draftOrPausedOnly, externalRefreshTick, onProposedCountChange, page, pageSize, refreshTick, scope]);

  const loadPlanDetail = useCallback(async (planId: string, fallbackPlan?: WorkPlanRecord | null) => {
    const seq = ++detailSeqRef.current;
    const storeEpoch = getWorkReportsStoreEpoch();
    if (fallbackPlan) {
      setSelectedPlan(fallbackPlan);
    }
    setFeedbackLoading(true);
    try {
      const detail = await getWorkPlan(planId);
      if (!mountedRef.current || detailSeqRef.current !== seq) return;
      if (getWorkReportsStoreEpoch() !== storeEpoch) return;
      setSelectedPlan(detail.plan);
      setFeedbackReports(detail.feedbackReports ?? []);
    } catch (err) {
      if (!mountedRef.current || detailSeqRef.current !== seq) return;
      if (!fallbackPlan) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : tRef.current('workPlans.loadFailed'),
        });
      }
    } finally {
      if (mountedRef.current && detailSeqRef.current === seq) {
        setFeedbackLoading(false);
      }
    }
  }, []);

  // Jump directly into a plan detail drawer (e.g. from a WorkReport's "View Plan" pill).
  const lastOpenReqSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!openPlanRequest || openPlanRequest.seq === lastOpenReqSeqRef.current) return;
    lastOpenReqSeqRef.current = openPlanRequest.seq;
    const existing = items.find((it) => it.id === openPlanRequest.planId) ?? null;
    void loadPlanDetail(openPlanRequest.planId, existing);
  }, [items, loadPlanDetail, openPlanRequest]);

  // Refresh open plan's feedback reports when reports change externally (e.g. deleted/edited inside drawer).
  const lastExtRefreshRef = useRef(externalRefreshTick);
  useEffect(() => {
    if (externalRefreshTick === lastExtRefreshRef.current) return;
    lastExtRefreshRef.current = externalRefreshTick;
    if (selectedPlan) {
      void loadPlanDetail(selectedPlan.id, selectedPlan);
    }
  }, [externalRefreshTick, loadPlanDetail, selectedPlan]);

  const replacePlanLocal = useCallback((updated: WorkPlanRecord) => {
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    setSelectedPlan((prev) => (prev?.id === updated.id ? updated : prev));
  }, []);

  const triggerReload = useCallback(() => {
    if (mountedRef.current) setRefreshTick((n) => n + 1);
  }, []);

  const handleUpdatePlan = useCallback(async (
    id: string,
    patch: Parameters<typeof updateWorkPlan>[1],
  ): Promise<WorkPlanRecord | null> => {
    const startEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    try {
      const updated = await updateWorkPlan(id, patch);
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return null;
      replacePlanLocal(updated);
      triggerReload();
      return updated;
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : tRef.current('workPlans.actionFailed'),
        });
      }
      return null;
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  }, [replacePlanLocal, triggerReload]);

  const handleDeletePlan = useCallback(async (id: string): Promise<boolean> => {
    const startEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    try {
      const ok = await deleteWorkPlan(id);
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return false;
      if (ok) {
        setItems((prev) => prev.filter((it) => it.id !== id));
        setSelectedPlan((prev) => (prev?.id === id ? null : prev));
        setFeedbackReports([]);
        triggerReload();
      }
      return ok;
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : tRef.current('workPlans.actionFailed'),
        });
      }
      return false;
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  }, [triggerReload]);

  const handleQuickExecute = async (plan: WorkPlanRecord) => {
    if (plan.accessRole !== WORK_REPORT_ACCESS_ROLES.OWNER) return;
    if (!plan.serverId?.trim() || !plan.sessionName?.trim()) {
      setNotice({ kind: 'warn', text: t('workPlans.selectTargetBeforeExecute') });
      void loadPlanDetail(plan.id, plan);
      return;
    }
    setActionBusy(true);
    setNotice(null);
    setPendingRetry(null);
    try {
      const res = await executeWorkPlanInSession(plan);
      if (!mountedRef.current) return;
      if (res.ok) {
        replacePlanLocal(res.plan);
        setNotice({
          kind: 'ok',
          text: t('workPlans.executeSent', { session: res.targetSessionName }),
        });
        triggerReload();
        return;
      }
      if (res.stage === 'missing_target') {
        setNotice({ kind: 'warn', text: t('workPlans.selectTargetBeforeExecute') });
        void loadPlanDetail(plan.id, plan);
        return;
      }
      if (res.plan) replacePlanLocal(res.plan);
      if (res.executionPrompt && res.targetServerId && res.targetSessionName) {
        setPendingRetry({
          planId: plan.id,
          serverId: res.targetServerId,
          sessionName: res.targetSessionName,
          executionPrompt: res.executionPrompt,
          error: res.error,
        });
      }
      setNotice({
        kind: 'error',
        text: t('workPlans.executeSendFailed', { error: res.error }),
      });
      triggerReload();
    } catch (err) {
      if (!mountedRef.current) return;
      setNotice({
        kind: 'error',
        text: err instanceof Error && err.message ? err.message : t('workPlans.actionFailed'),
      });
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const handleRetryPendingSend = async () => {
    if (!pendingRetry || actionBusy) return;
    setActionBusy(true);
    try {
      await sendWorkPlanExecutionPrompt(
        pendingRetry.serverId,
        pendingRetry.sessionName,
        pendingRetry.executionPrompt,
      );
      if (!mountedRef.current) return;
      setNotice({
        kind: 'ok',
        text: t('workPlans.executeSent', { session: pendingRetry.sessionName }),
      });
      setPendingRetry(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error && err.message ? err.message : t('workPlans.actionFailed');
      setPendingRetry((prev) => (prev ? { ...prev, error: msg } : prev));
      setNotice({ kind: 'error', text: t('workPlans.executeSendFailed', { error: msg }) });
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const toggleKpi = (kind: 'proposed' | 'active' | 'completed' | 'draftOrPaused') => {
    setPage(1);
    if (kind === 'draftOrPaused') {
      setDraftOrPausedOnly((prev) => !prev);
      setStatusFilter('');
      return;
    }
    setDraftOrPausedOnly(false);
    setStatusFilter((prev) => (prev === kind ? '' : kind));
  };

  const hasActiveFilters = Boolean(
    searchInput.trim()
    || statusFilter
    || draftOrPausedOnly
    || cadenceFilter
    || projectName
    || starredOnly,
  );

  const clearFilters = () => {
    setSearchInput('');
    setDebouncedQuery('');
    setStatusFilter('');
    setDraftOrPausedOnly(false);
    setCadenceFilter('');
    setProjectName('');
    setStarredOnly(false);
    setPage(1);
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div class="work-plans-panel" data-testid="work-plans-view">
      {/* Neutral optional group-scope bar — rendered ONLY when groups are returned */}
      {groups.length > 0 && (
        <div class="work-reports-scope-bar" data-testid="work-plans-scope-bar" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={scope === WORK_REPORT_VIEW_SCOPES.MINE}
            data-testid="work-plans-scope-mine"
            class={`work-reports-scope-pill${scope === WORK_REPORT_VIEW_SCOPES.MINE ? ' is-active' : ''}`}
            onClick={() => {
              setScope(WORK_REPORT_VIEW_SCOPES.MINE);
              setSelectedGroupId('');
              setPage(1);
            }}
          >
            {t('workPlans.scopeMine')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === WORK_REPORT_VIEW_SCOPES.ALL}
            data-testid="work-plans-scope-all"
            class={`work-reports-scope-pill${scope === WORK_REPORT_VIEW_SCOPES.ALL ? ' is-active' : ''}`}
            onClick={() => {
              setScope(WORK_REPORT_VIEW_SCOPES.ALL);
              setSelectedGroupId('');
              setPage(1);
            }}
          >
            {t('workReports.scopeAll')}
          </button>
          {groups.map((g) => (
            <button
              key={g.groupId}
              type="button"
              role="tab"
              aria-selected={scope === WORK_REPORT_VIEW_SCOPES.GROUP && selectedGroupId === g.groupId}
              data-testid={`work-plans-scope-group-${g.groupId}`}
              class={`work-reports-scope-pill${scope === WORK_REPORT_VIEW_SCOPES.GROUP && selectedGroupId === g.groupId ? ' is-active' : ''}`}
              onClick={() => {
                setScope(WORK_REPORT_VIEW_SCOPES.GROUP);
                setSelectedGroupId(g.groupId);
                setPage(1);
              }}
            >
              <span>{g.groupName}</span>
              <span class="work-reports-scope-count">{g.count}</span>
            </button>
          ))}
        </div>
      )}

      {/* Top 4 clickable KPI summary cards */}
      <div class="work-plan-kpi-grid" data-testid="work-plans-kpi-grid">
        <button
          type="button"
          class={`work-reports-kpi-card is-warning${!draftOrPausedOnly && statusFilter === WORK_PLAN_STATUSES.PROPOSED ? ' is-active' : ''}`}
          data-testid="work-plans-kpi-proposed"
          onClick={() => toggleKpi('proposed')}
        >
          <span class="work-reports-kpi-label">{t('workPlans.kpiProposed')}</span>
          <strong class="work-reports-kpi-value">{counts.proposed}</strong>
        </button>
        <button
          type="button"
          class={`work-reports-kpi-card is-accent${!draftOrPausedOnly && statusFilter === WORK_PLAN_STATUSES.ACTIVE ? ' is-active' : ''}`}
          data-testid="work-plans-kpi-active"
          onClick={() => toggleKpi('active')}
        >
          <span class="work-reports-kpi-label">{t('workPlans.kpiActive')}</span>
          <strong class="work-reports-kpi-value">{counts.active}</strong>
        </button>
        <button
          type="button"
          class={`work-reports-kpi-card is-positive${!draftOrPausedOnly && statusFilter === WORK_PLAN_STATUSES.COMPLETED ? ' is-active' : ''}`}
          data-testid="work-plans-kpi-completed"
          onClick={() => toggleKpi('completed')}
        >
          <span class="work-reports-kpi-label">{t('workPlans.kpiCompleted')}</span>
          <strong class="work-reports-kpi-value">{counts.completed}</strong>
        </button>
        <button
          type="button"
          class={`work-reports-kpi-card is-danger${draftOrPausedOnly ? ' is-active' : ''}`}
          data-testid="work-plans-kpi-draftPaused"
          onClick={() => toggleKpi('draftOrPaused')}
        >
          <span class="work-reports-kpi-label">{t('workPlans.kpiDraftOrPaused')}</span>
          <strong class="work-reports-kpi-value">{counts.draft + counts.paused}</strong>
        </button>
      </div>

      {/* Action & filter bar */}
      <div class="work-reports-filter-bar" data-testid="work-plans-filter-bar">
        <button
          type="button"
          class="work-report-btn is-primary"
          data-testid="work-plans-create-btn"
          onClick={() => setEditorState({ open: true, mode: 'create', plan: null })}
        >
          + {t('workPlans.newPlan')}
        </button>
        <input
          type="search"
          class="work-reports-search"
          data-testid="work-plans-search"
          placeholder={t('workPlans.searchPlaceholder')}
          value={searchInput}
          onInput={(e) => setSearchInput((e.currentTarget as HTMLInputElement).value)}
        />
        <select
          class="work-reports-select"
          data-testid="work-plans-status-select"
          aria-label={t('workPlans.fieldStatus')}
          value={draftOrPausedOnly ? '' : statusFilter}
          onChange={(e) => {
            setDraftOrPausedOnly(false);
            setStatusFilter((e.currentTarget as HTMLSelectElement).value as WorkPlanStatus | '');
            setPage(1);
          }}
        >
          <option value="">{t('workPlans.allStatuses')}</option>
          {WORK_PLAN_STATUS_LIST.map((st) => (
            <option key={st} value={st}>{t(`workPlans.status_${st}`)}</option>
          ))}
        </select>
        <select
          class="work-reports-select"
          data-testid="work-plans-cadence-select"
          aria-label={t('workPlans.fieldCadence')}
          value={cadenceFilter}
          onChange={(e) => {
            setCadenceFilter((e.currentTarget as HTMLSelectElement).value as WorkPlanCadence | '');
            setPage(1);
          }}
        >
          <option value="">{t('workPlans.allCadences')}</option>
          {WORK_PLAN_CADENCE_LIST.map((cad) => (
            <option key={cad} value={cad}>{t(`workPlans.cadence_${cad}`)}</option>
          ))}
        </select>
        <select
          class="work-reports-select"
          data-testid="work-plans-project-select"
          aria-label={t('workReports.filterProject')}
          value={projectName}
          onChange={(e) => {
            setProjectName((e.currentTarget as HTMLSelectElement).value);
            setPage(1);
          }}
        >
          <option value="">{t('workReports.allProjects')}</option>
          {counts.byProject.map((p) => (
            <option key={p.projectName} value={p.projectName}>
              {p.projectName} ({p.count})
            </option>
          ))}
        </select>
        <button
          type="button"
          class={`work-report-btn${starredOnly ? ' is-starred' : ''}`}
          data-testid="work-plans-starred-toggle"
          onClick={() => {
            setStarredOnly((prev) => !prev);
            setPage(1);
          }}
        >
          {starredOnly ? '★' : '☆'} {t('workReports.starredOnly')}
        </button>
        {hasActiveFilters && (
          <button
            type="button"
            class="work-report-btn"
            data-testid="work-plans-clear-filters"
            onClick={clearFilters}
          >
            {t('workReports.clearFilters')}
          </button>
        )}
      </div>

      {notice && (
        <div
          class={`work-reports-notice is-${notice.kind === 'ok' ? 'ok' : 'error'}`}
          data-testid="work-plans-notice"
          role="status"
        >
          <span>{notice.text}</span>
          <div class="work-reports-notice-actions">
            {pendingRetry && (
              <button
                type="button"
                class="work-report-btn is-primary"
                data-testid="work-plans-retry-send"
                disabled={actionBusy}
                onClick={() => { void handleRetryPendingSend(); }}
              >
                {t('workPlans.retrySend')}
              </button>
            )}
            <button
              type="button"
              class="work-report-icon-btn"
              aria-label={t('common.close')}
              onClick={() => setNotice(null)}
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Main list */}
      <div class="work-reports-content">
        {loading ? (
          <div class="work-reports-state" data-testid="work-plans-loading">
            {t('common.loading')}
          </div>
        ) : error ? (
          <div class="work-reports-state is-error" data-testid="work-plans-error">
            <span>{error}</span>
            <button type="button" class="work-report-btn" onClick={triggerReload}>
              {t('workReports.retry')}
            </button>
          </div>
        ) : items.length === 0 ? (
          <div class="work-reports-state" data-testid="work-plans-empty">
            {hasActiveFilters ? t('workPlans.emptyFiltered') : t('workPlans.empty')}
          </div>
        ) : (
          <div class="work-reports-list" data-testid="work-plans-list">
            {items.map((plan) => {
              const isOwner = plan.accessRole === WORK_REPORT_ACCESS_ROLES.OWNER;
              const originParts = [plan.serverName, plan.projectName, plan.sessionLabel || plan.sessionName]
                .filter(Boolean);
              const progressPct = plan.stepCounts.total > 0
                ? Math.round((plan.stepCounts.done / plan.stepCounts.total) * 100)
                : 0;
              const isPaused = plan.status === WORK_PLAN_STATUSES.PAUSED;

              return (
                <article
                  key={plan.id}
                  class="work-report-card"
                  data-testid={`work-plan-card-${plan.id}`}
                  onClick={() => { void loadPlanDetail(plan.id, plan); }}
                >
                  <div class="work-report-card-top">
                    <div class="work-report-badges-row">
                      <span class={`work-plan-status-pill is-${plan.status}`}>
                        {t(`workPlans.status_${plan.status}`)}
                      </span>
                      <span class="work-plan-cadence-pill">
                        {t(`workPlans.cadence_${plan.cadence}`)}
                      </span>
                      {!isOwner && (
                        <span class="work-report-viewer-pill" data-testid={`work-plan-owner-badge-${plan.id}`}>
                          {plan.ownerDisplayName || plan.groupName || t('workReports.readOnly')}
                        </span>
                      )}
                    </div>
                    <span class="work-report-card-time">{formatRelativeTime(plan.updatedAt, t)}</span>
                  </div>

                  <h3 class="work-report-card-title">{plan.title}</h3>

                  {originParts.length > 0 && (
                    <div class="work-report-card-origin">{originParts.join(' · ')}</div>
                  )}

                  {plan.goal.trim() && (
                    <p class="work-report-card-summary">{plan.goal}</p>
                  )}

                  <div class="work-plan-progress" data-testid={`work-plan-progress-${plan.id}`}>
                    <div class="work-plan-progress-track">
                      <div class="work-plan-progress-fill" style={{ width: `${progressPct}%` }} />
                    </div>
                    <span class="work-plan-progress-text">
                      {t('workPlans.stepProgress', { done: plan.stepCounts.done, total: plan.stepCounts.total })}
                    </span>
                  </div>

                  <div class="work-plan-feedback-pill" data-testid={`work-plan-feedback-summary-${plan.id}`}>
                    {plan.feedbackSummary.latestReportOutcome && (
                      <span class={`work-plan-feedback-dot is-${plan.feedbackSummary.latestReportOutcome}`} />
                    )}
                    <span>{t('workPlans.feedbackRollup', { count: plan.feedbackSummary.reportCount })}</span>
                    {plan.feedbackSummary.latestReportTitle && (
                      <span class="work-plan-feedback-latest">· {plan.feedbackSummary.latestReportTitle}</span>
                    )}
                  </div>

                  {isOwner && (
                    <div
                      class="work-report-card-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        class="work-plan-execute-btn"
                        data-testid={`work-plan-exec-btn-${plan.id}`}
                        disabled={actionBusy}
                        onClick={() => { void handleQuickExecute(plan); }}
                      >
                        {t('workPlans.putIntoExecution')}
                      </button>
                      <button
                        type="button"
                        class={`work-report-mini-btn${plan.starred ? ' is-starred' : ''}`}
                        data-testid={`work-plan-star-btn-${plan.id}`}
                        disabled={actionBusy}
                        onClick={() => { void handleUpdatePlan(plan.id, { starred: !plan.starred }); }}
                      >
                        {plan.starred ? '★' : '☆'} {t('workReports.star')}
                      </button>
                      <button
                        type="button"
                        class="work-report-mini-btn"
                        data-testid={`work-plan-pause-btn-${plan.id}`}
                        disabled={actionBusy}
                        onClick={() => {
                          const next = isPaused ? WORK_PLAN_STATUSES.ACTIVE : WORK_PLAN_STATUSES.PAUSED;
                          void handleUpdatePlan(plan.id, { status: next });
                        }}
                      >
                        {isPaused ? t('workPlans.resume') : t('workPlans.pause')}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {!loading && !error && totalPages > 1 && (
          <div class="work-reports-pagination" data-testid="work-plans-pagination">
            <button
              type="button"
              class="work-report-btn"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t('workReports.prevPage')}
            </button>
            <span class="work-reports-page-info">
              {page} / {totalPages}
            </span>
            <button
              type="button"
              class="work-report-btn"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              {t('workReports.nextPage')}
            </button>
          </div>
        )}
      </div>

      <WorkPlanDetailDrawer
        open={Boolean(selectedPlan)}
        plan={selectedPlan}
        feedbackReports={feedbackReports}
        feedbackLoading={feedbackLoading}
        busy={actionBusy}
        availableSessions={availableSessions}
        pendingRetry={pendingRetry}
        onClearPendingRetry={() => setPendingRetry(null)}
        onClose={() => {
          setSelectedPlan(null);
          setFeedbackReports([]);
        }}
        onDismissOverlay={onDismissOverlay}
        onEdit={(plan) => setEditorState({ open: true, mode: 'edit', plan })}
        onUpdate={handleUpdatePlan}
        onDelete={handleDeletePlan}
        onPlanReplaced={(next) => {
          replacePlanLocal(next);
          triggerReload();
        }}
        onOpenReport={onOpenReport}
        onJumpToSession={onJumpToSession}
        onOpenCloudDoc={onOpenCloudDoc}
        onOpenLocalDeliverable={onOpenLocalDeliverable}
      />

      <WorkPlanEditorModal
        open={editorState.open}
        mode={editorState.mode}
        editingPlan={editorState.plan}
        availableSessions={availableSessions}
        defaultTarget={defaultTarget}
        onClose={() => setEditorState({ open: false, mode: 'create', plan: null })}
        onSaved={(savedPlan, savedMode) => {
          if (savedMode === 'edit') {
            replacePlanLocal(savedPlan);
          } else {
            setSelectedPlan(savedPlan);
            setFeedbackReports([]);
          }
          setNotice({
            kind: 'ok',
            text: savedMode === 'edit' ? t('workPlans.planUpdated') : t('workPlans.planCreated'),
          });
          triggerReload();
        }}
      />
    </div>
  );
}
