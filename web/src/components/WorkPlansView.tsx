import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_VIEW_SCOPES,
  computeLocalDayStartMs,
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
  WorkPlanScanDriftError,
  deleteWorkPlan,
  executeWorkPlanInSession,
  getWorkPlan,
  listDraftAndPausedWorkPlans,
  listWorkPlans,
  listWorkPlansInDateRange,
  sendWorkPlanExecutionPrompt,
  updateWorkPlan,
  type ExecuteWorkPlanInSessionOptions,
  type WorkPlanSessionOption,
} from '../api/work-plans.js';
import { getLocalTzOffsetMinutes } from '../api/work-reports.js';
import { getWorkReportsStoreEpoch } from '../work-reports-store.js';
import {
  WorkPlanDetailDrawer,
  doesRetryMatchPlanBinding,
  type WorkPlanDispatchFeedback,
  type WorkPlanPendingRetry,
} from './WorkPlanDetailDrawer.js';
import { WorkPlanEditorModal } from './WorkPlanEditorModal.js';
import { hasOpenAgentSessionPicker } from './AgentSessionPicker.js';
import {
  formatWorkReportOriginLabel,
  formatWorkReportSourceFilterOption,
} from '../util/work-report-origin.js';

export interface WorkPlansViewProps {
  availableSessions?: WorkPlanSessionOption[];
  defaultTarget?: WorkPlanSessionOption | null;
  openPlanRequest?: { planId: string; seq: number } | null;
  onConsumeOpenPlanRequest?: (seq: number) => void;
  externalRefreshTick?: number;
  createPlanTriggerSeq?: number;
  showInlineCreateButton?: boolean;
  reportDrawerOpen?: boolean;
  onProposedCountChange?: (count: number) => void;
  onOpenReport: (report: WorkReportRecord) => void;
  onDismissOverlay?: () => void;
  onJumpToSession?: (serverId: string, sessionName: string, title?: string) => void;
  onOpenCloudDoc?: (docId: string) => void;
  onOpenLocalDeliverable?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
  onDrawerOpenChange?: (open: boolean) => void;
}

const SEARCH_DEBOUNCE_MS = 250;
const DAY_MS = 24 * 60 * 60 * 1000;
export const WORK_PLAN_DETAIL_POLL_MS = 10_000;
export type WorkPlansDateRange = 'today' | '7d' | '30d' | 'all';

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
  onConsumeOpenPlanRequest,
  externalRefreshTick = 0,
  createPlanTriggerSeq = 0,
  showInlineCreateButton = false,
  reportDrawerOpen = false,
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
  const [dateRange, setDateRange] = useState<WorkPlansDateRange>('all');
  const [statusFilter, setStatusFilter] = useState<WorkPlanStatus | ''>('');
  const [draftOrPausedOnly, setDraftOrPausedOnly] = useState(false);
  const [cadenceFilter, setCadenceFilter] = useState<WorkPlanCadence | ''>('');
  const [projectName, setProjectName] = useState('');
  const [starredOnly, setStarredOnly] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [page, setPage] = useState(1);
  const [refreshTick, setRefreshTick] = useState(0);

  const [items, setItems] = useState<WorkPlanRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<WorkPlanCounts>(emptyCounts);
  const [groups, setGroups] = useState<WorkReportGroupInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string; planId?: string } | null>(null);
  const [dispatchFeedback, setDispatchFeedback] = useState<WorkPlanDispatchFeedback | null>(null);
  const [pendingRetry, setPendingRetry] = useState<WorkPlanPendingRetry | null>(null);

  const [selectedPlan, setSelectedPlan] = useState<WorkPlanRecord | null>(null);
  const [feedbackReports, setFeedbackReports] = useState<WorkReportRecord[]>([]);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [editorState, setEditorState] = useState<{ open: boolean; mode: 'create' | 'edit'; plan: WorkPlanRecord | null }>({
    open: false,
    mode: 'create',
    plan: null,
  });

  const reqSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const detailInFlightRef = useRef<{ planId: string; seq: number } | null>(null);
  const mountedRef = useRef(true);
  const pendingRetryRef = useRef<WorkPlanPendingRetry | null>(null);
  const deletedPlanIdsRef = useRef<Set<string>>(new Set());
  const planBindingEpochRef = useRef<Map<string, number>>(new Map());
  const selectedPlanIdRef = useRef<string | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  pendingRetryRef.current = pendingRetry;
  selectedPlanIdRef.current = selectedPlan?.id ?? null;
  const pageSize = WORK_PLAN_LIMITS.DEFAULT_PAGE_SIZE;

  const findKnownPlan = useCallback((planId: string): WorkPlanRecord | null => {
    if (selectedPlanIdRef.current === planId && selectedPlan) return selectedPlan;
    return items.find((it) => it.id === planId) ?? null;
  }, [items, selectedPlan]);

  const bumpPlanBindingEpoch = useCallback((planId: string) => {
    const next = (planBindingEpochRef.current.get(planId) ?? 0) + 1;
    planBindingEpochRef.current.set(planId, next);
    return next;
  }, []);

  const clearRetryForPlan = useCallback((planId: string) => {
    if (pendingRetryRef.current?.planId === planId) {
      pendingRetryRef.current = null;
      setPendingRetry(null);
    }
    setDispatchFeedback((prev) => (prev?.planId === planId ? null : prev));
    setNotice((prev) => (prev?.planId === planId ? null : prev));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      detailSeqRef.current += 1;
      detailInFlightRef.current = null;
    };
  }, []);

  useEffect(() => {
    onDrawerOpenChange?.(Boolean(selectedPlan) || editorState.open);
  }, [editorState.open, onDrawerOpenChange, selectedPlan]);

  const lastCreateTriggerRef = useRef(createPlanTriggerSeq);
  useEffect(() => {
    if (createPlanTriggerSeq === lastCreateTriggerRef.current) return;
    lastCreateTriggerRef.current = createPlanTriggerSeq;
    setEditorState({ open: true, mode: 'create', plan: null });
  }, [createPlanTriggerSeq]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const closePlanDrawer = useCallback(() => {
    detailSeqRef.current += 1;
    detailInFlightRef.current = null;
    selectedPlanIdRef.current = null;
    setSelectedPlan(null);
    setFeedbackReports([]);
    setFeedbackLoading(false);
    setFeedbackError(null);
  }, []);

  // Nested Escape layering: AgentSessionPicker > EditorModal > WorkReportDetailDrawer > WorkPlanDetailDrawer > Overlay.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editorState.open || reportDrawerOpen || hasOpenAgentSessionPicker()) return;
      if (selectedPlan) {
        e.preventDefault();
        e.stopPropagation();
        closePlanDrawer();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [closePlanDrawer, editorState.open, reportDrawerOpen, selectedPlan]);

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

  const resolveFromTs = useCallback((): number | undefined => {
    if (dateRange === 'all') return undefined;
    const now = Date.now();
    const tz = getLocalTzOffsetMinutes();
    if (dateRange === 'today') return computeLocalDayStartMs(now, tz);
    if (dateRange === '7d') return computeLocalDayStartMs(now - 6 * DAY_MS, tz);
    return computeLocalDayStartMs(now - 29 * DAY_MS, tz);
  }, [dateRange]);

  useEffect(() => {
    let active = true;
    const seq = ++reqSeqRef.current;
    const storeEpoch = getWorkReportsStoreEpoch();
    setLoading(true);
    setError(null);
    const filter = buildFilter();
    const fromTs = resolveFromTs();
    const request = draftOrPausedOnly
      ? listDraftAndPausedWorkPlans(filter, page, pageSize, fromTs)
      : fromTs !== undefined
        ? listWorkPlansInDateRange(filter, fromTs, page, pageSize)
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
        const message = err instanceof WorkPlanScanDriftError
          ? tRef.current('workPlans.loadFailed')
          : (err instanceof Error && err.message ? err.message : tRef.current('workPlans.loadFailed'));
        setError(message);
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
  }, [buildFilter, draftOrPausedOnly, externalRefreshTick, onProposedCountChange, page, pageSize, refreshTick, resolveFromTs, scope]);

  const replacePlanLocal = useCallback((updated: WorkPlanRecord) => {
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    setSelectedPlan((prev) => (prev?.id === updated.id ? updated : prev));
  }, []);

  const loadPlanDetail = useCallback(async (
    planId: string,
    options?: { fallbackPlan?: WorkPlanRecord | null; silent?: boolean },
  ) => {
    const silent = options?.silent === true;
    // Do not let a silent poll/visibility refresh preempt an already in-flight GET for the same plan.
    if (silent && detailInFlightRef.current?.planId === planId) {
      return;
    }
    const seq = ++detailSeqRef.current;
    detailInFlightRef.current = { planId, seq };
    const storeEpoch = getWorkReportsStoreEpoch();
    if (options?.fallbackPlan) {
      selectedPlanIdRef.current = options.fallbackPlan.id;
      setSelectedPlan(options.fallbackPlan);
    }
    if (!silent) {
      setFeedbackLoading(true);
    }
    setFeedbackError(null);
    try {
      const detail = await getWorkPlan(planId);
      if (!mountedRef.current || detailSeqRef.current !== seq) return;
      if (getWorkReportsStoreEpoch() !== storeEpoch) return;
      if (deletedPlanIdsRef.current.has(planId)) return;
      selectedPlanIdRef.current = detail.plan.id;
      setSelectedPlan(detail.plan);
      setItems((prev) => prev.map((it) => (it.id === detail.plan.id ? detail.plan : it)));
      setFeedbackReports(detail.feedbackReports ?? []);
      setFeedbackError(null);
    } catch (err) {
      if (!mountedRef.current || detailSeqRef.current !== seq) return;
      if (getWorkReportsStoreEpoch() !== storeEpoch) return;
      const msg = err instanceof Error && err.message ? err.message : tRef.current('workPlans.loadFailed');
      setFeedbackError(msg);
      if (!options?.fallbackPlan && !selectedPlanIdRef.current) {
        setNotice({ kind: 'error', text: msg, planId });
      }
    } finally {
      if (detailInFlightRef.current?.seq === seq) {
        detailInFlightRef.current = null;
      }
      // Always clear loading for the active winning request (even if it started silently).
      if (mountedRef.current && detailSeqRef.current === seq) {
        setFeedbackLoading(false);
      }
    }
  }, []);

  // Consume jump request in parent immediately so switching tabs never replays an old jump.
  useEffect(() => {
    if (!openPlanRequest) return;
    const { planId, seq } = openPlanRequest;
    onConsumeOpenPlanRequest?.(seq);
    const existing = items.find((it) => it.id === planId) ?? null;
    void loadPlanDetail(planId, { fallbackPlan: existing });
  }, [items, loadPlanDetail, onConsumeOpenPlanRequest, openPlanRequest]);

  // Refresh open plan's feedback reports when reports change externally (e.g. edited/deleted inside report drawer).
  const lastExtRefreshRef = useRef(externalRefreshTick);
  useEffect(() => {
    if (externalRefreshTick === lastExtRefreshRef.current) return;
    lastExtRefreshRef.current = externalRefreshTick;
    if (selectedPlanIdRef.current) {
      void loadPlanDetail(selectedPlanIdRef.current, { silent: true });
    }
  }, [externalRefreshTick, loadPlanDetail]);

  // Keep open plan drawer live with delayed MCP feedback reports while page is visible.
  const openPlanId = selectedPlan?.id ?? null;
  useEffect(() => {
    if (!openPlanId) return;
    const pollIfVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!mountedRef.current || selectedPlanIdRef.current !== openPlanId) return;
      void loadPlanDetail(openPlanId, { silent: true });
    };
    const timer = setInterval(pollIfVisible, WORK_PLAN_DETAIL_POLL_MS);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        pollIfVisible();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [loadPlanDetail, openPlanId]);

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
        deletedPlanIdsRef.current.add(id);
        setItems((prev) => prev.filter((it) => it.id !== id));
        if (selectedPlanIdRef.current === id) {
          closePlanDrawer();
        }
        clearRetryForPlan(id);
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
  }, [closePlanDrawer, triggerReload]);

  // Unified dispatch handler owned by WorkPlansView so closing the drawer mid-request
  // never drops a `send_failed` error or its retry handle.
  const handleExecutePlan = useCallback(async (
    plan: WorkPlanRecord,
    options: ExecuteWorkPlanInSessionOptions = {},
  ): Promise<boolean> => {
    if (plan.accessRole !== WORK_REPORT_ACCESS_ROLES.OWNER) return false;
    const effectiveServerId = (options.serverId ?? plan.serverId ?? '').trim();
    const effectiveSessionName = (options.sessionName ?? plan.sessionName ?? '').trim();
    if (!effectiveServerId || !effectiveSessionName) {
      const msg = tRef.current('workPlans.selectTargetBeforeExecute');
      setNotice({ kind: 'warn', text: msg, planId: plan.id });
      setDispatchFeedback({ planId: plan.id, kind: 'warn', text: msg });
      if (selectedPlanIdRef.current !== plan.id) {
        void loadPlanDetail(plan.id, { fallbackPlan: plan });
      }
      return false;
    }

    const startEpoch = getWorkReportsStoreEpoch();
    const startBindingEpoch = planBindingEpochRef.current.get(plan.id) ?? 0;
    setDispatching(true);
    setNotice(null);
    setDispatchFeedback((prev) => (prev?.planId === plan.id ? null : prev));
    if (pendingRetryRef.current?.planId === plan.id) {
      pendingRetryRef.current = null;
      setPendingRetry(null);
    }

    try {
      const res = await executeWorkPlanInSession(plan, {
        ...options,
        serverId: effectiveServerId,
        sessionName: effectiveSessionName,
      });
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return false;
      if (deletedPlanIdsRef.current.has(plan.id)) return false;
      const bindingChangedInFlight = (planBindingEpochRef.current.get(plan.id) ?? 0) !== startBindingEpoch;

      if (res.ok) {
        const text = tRef.current('workPlans.executeSent', { session: res.targetSessionName });
        if (!bindingChangedInFlight) {
          replacePlanLocal(res.plan);
        }
        setNotice({ kind: 'ok', text, planId: plan.id });
        setDispatchFeedback({ planId: plan.id, kind: 'ok', text });
        triggerReload();
        return true;
      }

      if (res.stage === 'missing_target') {
        const text = tRef.current('workPlans.selectTargetBeforeExecute');
        setNotice({ kind: 'warn', text, planId: plan.id });
        setDispatchFeedback({ planId: plan.id, kind: 'warn', text });
        if (selectedPlanIdRef.current !== plan.id) {
          void loadPlanDetail(plan.id, { fallbackPlan: plan });
        }
        return false;
      }

      if (!bindingChangedInFlight && res.plan) replacePlanLocal(res.plan);
      // Do not resurrect a retry handle targeting an old session if the plan was rebound/unbound mid-flight.
      if (!bindingChangedInFlight && res.executionPrompt && res.targetServerId && res.targetSessionName) {
        const retry: WorkPlanPendingRetry = {
          planId: plan.id,
          serverId: res.targetServerId,
          sessionName: res.targetSessionName,
          boundServerId: (plan.serverId ?? '').trim(),
          boundSessionName: (plan.sessionName ?? '').trim(),
          executionPrompt: res.executionPrompt,
          error: res.error,
        };
        pendingRetryRef.current = retry;
        setPendingRetry(retry);
      }
      const errText = tRef.current('workPlans.executeSendFailed', { error: res.error });
      setNotice({ kind: 'error', text: errText, planId: plan.id });
      setDispatchFeedback({ planId: plan.id, kind: 'error', text: errText });
      triggerReload();
      return false;
    } catch (err) {
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return false;
      const errText = err instanceof Error && err.message ? err.message : tRef.current('workPlans.actionFailed');
      setNotice({ kind: 'error', text: errText, planId: plan.id });
      setDispatchFeedback({ planId: plan.id, kind: 'error', text: errText });
      return false;
    } finally {
      if (mountedRef.current) setDispatching(false);
    }
  }, [loadPlanDetail, replacePlanLocal, triggerReload]);

  const handleRetryPendingSend = useCallback(async () => {
    const retry = pendingRetryRef.current;
    if (!retry || dispatching || deletedPlanIdsRef.current.has(retry.planId)) return;
    const currentPlan = findKnownPlan(retry.planId);
    if (currentPlan && !doesRetryMatchPlanBinding(retry, currentPlan)) {
      clearRetryForPlan(retry.planId);
      return;
    }
    const startEpoch = getWorkReportsStoreEpoch();
    const startBindingEpoch = planBindingEpochRef.current.get(retry.planId) ?? 0;
    setDispatching(true);
    try {
      await sendWorkPlanExecutionPrompt(
        retry.serverId,
        retry.sessionName,
        retry.executionPrompt,
      );
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return;
      if (deletedPlanIdsRef.current.has(retry.planId)) return;
      if ((planBindingEpochRef.current.get(retry.planId) ?? 0) !== startBindingEpoch) return;
      const okText = tRef.current('workPlans.executeSent', { session: retry.sessionName });
      pendingRetryRef.current = null;
      setPendingRetry(null);
      setNotice({ kind: 'ok', text: okText, planId: retry.planId });
      setDispatchFeedback({ planId: retry.planId, kind: 'ok', text: okText });
    } catch (err) {
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return;
      if (deletedPlanIdsRef.current.has(retry.planId)) return;
      if ((planBindingEpochRef.current.get(retry.planId) ?? 0) !== startBindingEpoch) return;
      const msg = err instanceof Error && err.message ? err.message : tRef.current('workPlans.actionFailed');
      const errText = tRef.current('workPlans.executeSendFailed', { error: msg });
      const updatedRetry = { ...retry, error: msg };
      pendingRetryRef.current = updatedRetry;
      setPendingRetry(updatedRetry);
      setNotice({ kind: 'error', text: errText, planId: retry.planId });
      setDispatchFeedback({ planId: retry.planId, kind: 'error', text: errText });
    } finally {
      if (mountedRef.current) setDispatching(false);
    }
  }, [clearRetryForPlan, dispatching, findKnownPlan]);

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
    || dateRange !== 'all'
    || statusFilter
    || draftOrPausedOnly
    || cadenceFilter
    || projectName
    || starredOnly,
  );
  const activeFilterCount = Number(dateRange !== 'all')
    + Number(Boolean(statusFilter || draftOrPausedOnly))
    + Number(Boolean(cadenceFilter))
    + Number(Boolean(projectName))
    + Number(starredOnly);

  const clearFilters = () => {
    setSearchInput('');
    setDebouncedQuery('');
    setDateRange('all');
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
      <div class="work-reports-content" data-testid="work-plans-scroll-container">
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

        <div class="work-reports-filter-bar" data-testid="work-plans-filter-bar">
          <div class="work-reports-filter-row">
            {showInlineCreateButton && (
              <button
                type="button"
                class="work-report-btn is-primary"
                data-testid="work-plans-create-btn"
                onClick={() => setEditorState({ open: true, mode: 'create', plan: null })}
              >
                + {t('workPlans.newPlan')}
              </button>
            )}
            <input
              type="search"
              class="work-reports-search"
              data-testid="work-plans-search"
              placeholder={t('workPlans.searchPlaceholder')}
              value={searchInput}
              onInput={(e) => setSearchInput((e.currentTarget as HTMLInputElement).value)}
            />
            <button
              type="button"
              class={`work-report-btn work-reports-filter-toggle${filtersExpanded || activeFilterCount > 0 ? ' is-active' : ''}`}
              data-testid="work-plans-filter-toggle"
              aria-expanded={filtersExpanded}
              onClick={() => setFiltersExpanded((prev) => !prev)}
            >
              <span>{t('workReports.filters')}</span>
              {activeFilterCount > 0 && (
                <span class="work-reports-filter-badge" data-testid="work-plans-filter-badge">
                  {activeFilterCount}
                </span>
              )}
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

          {filtersExpanded && (
            <div class="work-reports-filter-panel" data-testid="work-plans-filter-panel">
              <div class="work-reports-date-pills">
                {(['today', '7d', '30d', 'all'] as const).map((range) => (
                  <button
                    key={range}
                    type="button"
                    data-testid={`work-plans-date-${range}`}
                    class={`work-reports-seg-btn${dateRange === range ? ' is-active' : ''}`}
                    onClick={() => {
                      setDateRange(range);
                      setPage(1);
                    }}
                  >
                    {t(`workReports.date_${range}`)}
                  </button>
                ))}
              </div>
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
                aria-label={t('workReports.filterSource')}
                value={projectName}
                onChange={(e) => {
                  setProjectName((e.currentTarget as HTMLSelectElement).value);
                  setPage(1);
                }}
              >
                <option value="">{t('workReports.allSources')}</option>
                {counts.byProject.map((p) => {
                  const label = formatWorkReportSourceFilterOption(p.projectName, p.count);
                  if (!label) return null;
                  return (
                    <option key={p.projectName} value={p.projectName}>
                      {label}
                    </option>
                  );
                })}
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
            </div>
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
              {notice.kind === 'error' && pendingRetry && notice.planId === pendingRetry.planId && (
                <button
                  type="button"
                  class="work-report-btn is-primary"
                  data-testid="work-plans-retry-send"
                  disabled={dispatching}
                  onClick={() => { void handleRetryPendingSend(); }}
                >
                  {t('workPlans.retrySend')}
                </button>
              )}
              <button
                type="button"
                class="work-report-icon-btn"
                aria-label={t('common.close')}
                onClick={() => {
                  if (notice.planId && pendingRetryRef.current?.planId === notice.planId) {
                    pendingRetryRef.current = null;
                    setPendingRetry(null);
                    setDispatchFeedback((prev) => (prev?.planId === notice.planId ? null : prev));
                  }
                  setNotice(null);
                }}
              >
                ✕
              </button>
            </div>
          </div>
        )}

        <div class="work-reports-list-wrap">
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
                const originLabel = formatWorkReportOriginLabel({
                  serverName: plan.serverName,
                  projectName: plan.projectName,
                  sessionLabel: plan.sessionLabel,
                  sessionName: plan.sessionName,
                });
                const canJumpOrigin = Boolean(isOwner && plan.serverId && plan.sessionName && onJumpToSession);
                const originDisplay = originLabel || (canJumpOrigin ? t('workReports.jumpToSession') : '');
                const progressPct = plan.stepCounts.total > 0
                  ? Math.round((plan.stepCounts.done / plan.stepCounts.total) * 100)
                  : 0;
                const isPaused = plan.status === WORK_PLAN_STATUSES.PAUSED;

                return (
                  <article
                    key={plan.id}
                    class="work-report-card"
                    data-testid={`work-plan-card-${plan.id}`}
                    onClick={() => { void loadPlanDetail(plan.id, { fallbackPlan: plan }); }}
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
                      <div class="work-report-card-top-right">
                        <span class="work-report-card-time">{formatRelativeTime(plan.updatedAt, t)}</span>
                        {isOwner && (
                          <button
                            type="button"
                            class={`work-report-star-icon-btn${plan.starred ? ' is-starred' : ''}`}
                            data-testid={`work-plan-star-btn-${plan.id}`}
                            aria-label={plan.starred ? t('workReports.unstar') : t('workReports.star')}
                            disabled={actionBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleUpdatePlan(plan.id, { starred: !plan.starred });
                            }}
                          >
                            {plan.starred ? '★' : '☆'}
                          </button>
                        )}
                      </div>
                    </div>

                    <h3 class="work-report-card-title">{plan.title}</h3>

                    {originDisplay && (
                      canJumpOrigin ? (
                        <button
                          type="button"
                          class="work-report-card-origin is-clickable"
                          data-testid={`work-plan-origin-btn-${plan.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onJumpToSession!(plan.serverId!, plan.sessionName!, plan.title);
                          }}
                        >
                          {originDisplay}
                        </button>
                      ) : (
                        <div class="work-report-card-origin">{originDisplay}</div>
                      )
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
                          disabled={dispatching}
                          onClick={() => { void handleExecutePlan(plan); }}
                        >
                          {t('workPlans.putIntoExecution')}
                        </button>
                        <button
                          type="button"
                          class="work-report-mini-btn work-report-card-desktop-action"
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
      </div>

      <WorkPlanDetailDrawer
        open={Boolean(selectedPlan)}
        plan={selectedPlan}
        feedbackReports={feedbackReports}
        feedbackLoading={feedbackLoading}
        feedbackError={feedbackError}
        onRetryFeedback={() => {
          if (selectedPlanIdRef.current) {
            void loadPlanDetail(selectedPlanIdRef.current);
          }
        }}
        busy={actionBusy}
        dispatching={dispatching}
        dispatchFeedback={dispatchFeedback}
        availableSessions={availableSessions}
        defaultTarget={defaultTarget}
        pendingRetry={pendingRetry}
        onExecute={handleExecutePlan}
        onRetrySend={handleRetryPendingSend}
        onClose={closePlanDrawer}
        onDismissOverlay={onDismissOverlay}
        onEdit={(plan) => setEditorState({ open: true, mode: 'edit', plan })}
        onUpdate={handleUpdatePlan}
        onDelete={handleDeletePlan}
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
            const prevPlan = findKnownPlan(savedPlan.id);
            const prevServerId = (prevPlan?.serverId ?? '').trim();
            const prevSessionName = (prevPlan?.sessionName ?? '').trim();
            const nextServerId = (savedPlan.serverId ?? '').trim();
            const nextSessionName = (savedPlan.sessionName ?? '').trim();
            const bindingChanged = prevServerId !== nextServerId || prevSessionName !== nextSessionName;
            const retryMismatch = pendingRetryRef.current?.planId === savedPlan.id
              && !doesRetryMatchPlanBinding(pendingRetryRef.current, savedPlan);
            if (bindingChanged || retryMismatch) {
              bumpPlanBindingEpoch(savedPlan.id);
              clearRetryForPlan(savedPlan.id);
            }
            replacePlanLocal(savedPlan);
          } else {
            selectedPlanIdRef.current = savedPlan.id;
            setSelectedPlan(savedPlan);
            setFeedbackReports([]);
            setFeedbackError(null);
          }
          setNotice({
            kind: 'ok',
            text: savedMode === 'edit' ? t('workPlans.planUpdated') : t('workPlans.planCreated'),
            planId: savedPlan.id,
          });
          triggerReload();
        }}
      />
    </div>
  );
}
