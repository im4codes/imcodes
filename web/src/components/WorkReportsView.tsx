import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_CATEGORY_LIST,
  WORK_REPORT_DIGEST_PERIODS,
  WORK_REPORT_LIMITS,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_REVIEW_STATUSES,
  WORK_REPORT_VIEW_SCOPES,
  computeLocalDayStartMs,
  emptyWorkReportCategoryCounts,
  parseHistoricalServerFilterKey,
  type WorkReportCategory,
  type WorkReportCounts,
  type WorkReportDigestPeriod,
  type WorkReportGroupInfo,
  type WorkReportListFilter,
  type WorkReportRecord,
  type WorkReportViewScope,
} from '@shared/work-reports.js';
import {
  DELIVERABLE_ITEM_KINDS,
  isSafeDeliverableUrl,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import { WORK_PLAN_SUBJECT_KIND } from '@shared/work-plans.js';
import {
  batchMarkWorkReportsRead,
  deleteWorkReport,
  downloadWorkReportsMarkdown,
  exportWorkReportsToCloudDoc,
  generateWorkReportDigest,
  getLocalTzOffsetMinutes,
  listTodayDoneWorkReportIdsForExport,
  listTodayDoneWorkReports,
  listWorkReports,
  updateWorkReport,
} from '../api/work-reports.js';
import {
  applyWorkReportCounts,
  getWorkReportsStoreEpoch,
  notifyWorkReportsChanged,
} from '../work-reports-store.js';
import {
  WorkReportDetailDrawer,
  openWorkReportDeliverableItem,
} from './WorkReportDetailDrawer.js';
import { WorkPlansView } from './WorkPlansView.js';
import { listWorkPlans, type WorkPlanSessionOption } from '../api/work-plans.js';
import {
  formatWorkReportOriginLabel,
  formatWorkReportSourceFilterOption,
} from '../util/work-report-origin.js';

export type WorkReportsDateRange = 'today' | '7d' | '30d' | 'all';
export type WorkReportsCenterTab = 'reports' | 'plans';

export interface WorkReportsViewProps {
  onClose: () => void;
  onJumpToSession?: (serverId: string, sessionName: string, title?: string) => void;
  onOpenCloudDoc?: (docId: string) => void;
  onOpenLocalDeliverable?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
  onSwitchToTaskMode?: () => void;
  initialTab?: WorkReportsCenterTab;
  availableSessions?: WorkPlanSessionOption[];
  defaultTarget?: WorkPlanSessionOption | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SEARCH_DEBOUNCE_MS = 250;

function emptyCounts(): WorkReportCounts {
  return {
    total: 0,
    unread: 0,
    needsDecision: 0,
    todayDone: 0,
    failedOrAttention: 0,
    starred: 0,
    byCategory: emptyWorkReportCategoryCounts(),
    byProject: [],
    byServer: [],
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

export function WorkReportsView({
  onClose,
  onJumpToSession,
  onOpenCloudDoc,
  onOpenLocalDeliverable,
  onSwitchToTaskMode,
  initialTab = 'reports',
  availableSessions = [],
  defaultTarget = null,
}: WorkReportsViewProps) {
  const { t } = useTranslation();

  const [activeTab, setActiveTab] = useState<WorkReportsCenterTab>(initialTab);
  const [proposedPlansCount, setProposedPlansCount] = useState(0);
  const [plansDrawerOpen, setPlansDrawerOpen] = useState(false);
  const [createPlanTriggerSeq, setCreatePlanTriggerSeq] = useState(0);
  const [openPlanRequest, setOpenPlanRequest] = useState<{ planId: string; seq: number } | null>(null);
  const [plansExternalRefreshTick, setPlansExternalRefreshTick] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [scope, setScope] = useState<WorkReportViewScope>(WORK_REPORT_VIEW_SCOPES.MINE);
  const [selectedGroupId, setSelectedGroupId] = useState<string>('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [dateRange, setDateRange] = useState<WorkReportsDateRange>('all');
  const [category, setCategory] = useState<WorkReportCategory | ''>('');
  const [serverId, setServerId] = useState('');
  const [projectName, setProjectName] = useState('');
  const [starredOnly, setStarredOnly] = useState(false);
  const [needsDecisionOnly, setNeedsDecisionOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [todayDoneOnly, setTodayDoneOnly] = useState(false);
  const [failedOrAttentionOnly, setFailedOrAttentionOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [refreshTick, setRefreshTick] = useState(0);

  const [items, setItems] = useState<WorkReportRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<WorkReportCounts>(emptyCounts);
  const [groups, setGroups] = useState<WorkReportGroupInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string; docId?: string } | null>(null);
  const [selectedReport, setSelectedReport] = useState<WorkReportRecord | null>(null);

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const queryVersionRef = useRef(0);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const autoReadInFlightRef = useRef<Set<string>>(new Set());
  const tRef = useRef(t);
  tRef.current = t;
  const pageSize = WORK_REPORT_LIMITS.DEFAULT_PAGE_SIZE;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      queryVersionRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const closeMoreMenu = useCallback((restoreFocus = false) => {
    setMoreMenuOpen(false);
    if (restoreFocus) {
      moreMenuBtnRef.current?.focus();
    }
  }, []);

  const getEnabledMoreMenuItems = useCallback((): HTMLButtonElement[] => {
    if (!moreMenuRef.current) return [];
    return [...moreMenuRef.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
  }, []);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const enabled = getEnabledMoreMenuItems();
    enabled[0]?.focus();
    const onPointerDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        closeMoreMenu(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [closeMoreMenu, getEnabledMoreMenuItems, moreMenuOpen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (moreMenuOpen) {
        e.preventDefault();
        closeMoreMenu(true);
        return;
      }
      if (selectedReport) {
        e.preventDefault();
        setSelectedReport(null);
        return;
      }
      if (activeTab === 'plans' && plansDrawerOpen) {
        return;
      }
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [activeTab, closeMoreMenu, moreMenuOpen, onClose, plansDrawerOpen, selectedReport]);

  const handleMoreMenuKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMoreMenu(true);
      return;
    }
    if (e.key === 'Tab') {
      closeMoreMenu(false);
      return;
    }
    const items = getEnabledMoreMenuItems();
    if (items.length === 0) return;
    const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(activeIdx + 1 + items.length) % items.length]?.focus();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(activeIdx - 1 + items.length) % items.length]?.focus();
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  }, [closeMoreMenu, getEnabledMoreMenuItems]);

  const handleConsumeOpenPlanRequest = useCallback((seq: number) => {
    setOpenPlanRequest((prev) => (prev?.seq === seq ? null : prev));
  }, []);

  const handleOpenWorkPlan = useCallback((planId: string) => {
    const trimmed = planId.trim();
    if (!trimmed) return;
    setSelectedReport(null);
    setActiveTab('plans');
    setOpenPlanRequest((prev) => ({ planId: trimmed, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const buildActiveFilter = useCallback((): WorkReportListFilter => {
    const filter: WorkReportListFilter = {
      scope,
      tzOffsetMinutes: getLocalTzOffsetMinutes(),
    };
    if (scope === WORK_REPORT_VIEW_SCOPES.GROUP && selectedGroupId) {
      filter.groupId = selectedGroupId;
    }
    if (debouncedQuery) filter.q = debouncedQuery;
    if (category) filter.category = category;
    if (serverId) filter.serverId = serverId;
    if (projectName) filter.projectName = projectName;
    if (starredOnly) filter.starredOnly = true;
    if (needsDecisionOnly) filter.needsDecisionOnly = true;
    if (failedOrAttentionOnly) filter.failedOrAttentionOnly = true;
    if (unreadOnly) filter.reviewStatus = WORK_REPORT_REVIEW_STATUSES.UNREAD;
    if (todayDoneOnly) {
      filter.fromTs = computeLocalDayStartMs(Date.now(), getLocalTzOffsetMinutes());
      filter.doneOnly = true;
    } else if (dateRange !== 'all') {
      const now = Date.now();
      const tz = getLocalTzOffsetMinutes();
      if (dateRange === 'today') {
        filter.fromTs = computeLocalDayStartMs(now, tz);
      } else if (dateRange === '7d') {
        filter.fromTs = computeLocalDayStartMs(now - 6 * DAY_MS, tz);
      } else if (dateRange === '30d') {
        filter.fromTs = computeLocalDayStartMs(now - 29 * DAY_MS, tz);
      }
    }
    return filter;
  }, [
    category,
    dateRange,
    debouncedQuery,
    failedOrAttentionOnly,
    needsDecisionOnly,
    projectName,
    scope,
    selectedGroupId,
    serverId,
    starredOnly,
    todayDoneOnly,
    unreadOnly,
  ]);

  // Single authoritative data-load effect: invalidates prior requests on any
  // filter/scope/refreshTick change and on unmount, and binds badge updates to
  // the store epoch captured before issuing the request.
  useEffect(() => {
    let active = true;
    const seq = ++reqSeqRef.current;
    const storeEpoch = getWorkReportsStoreEpoch();
    queryVersionRef.current += 1;
    setLoading(true);
    setError(null);
    const filter = buildActiveFilter();
    const requestPromise = todayDoneOnly
      ? listTodayDoneWorkReports(filter, page, pageSize)
      : listWorkReports({ ...filter, page, pageSize });

    void requestPromise
      .then((res) => {
        if (!active || !mountedRef.current || reqSeqRef.current !== seq) return;
        setItems(res.items);
        setTotal(res.total);
        setCounts(res.counts);
        setGroups(res.groups ?? []);
        if (scope === WORK_REPORT_VIEW_SCOPES.MINE) {
          applyWorkReportCounts(res.counts, storeEpoch);
        }
        setSelectedReport((prev) => {
          if (!prev) return null;
          return res.items.find((it) => it.id === prev.id) ?? prev;
        });
      })
      .catch((err) => {
        if (!active || !mountedRef.current || reqSeqRef.current !== seq) return;
        setError(err instanceof Error && err.message ? err.message : tRef.current('workReports.loadFailed'));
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
  }, [buildActiveFilter, page, pageSize, refreshTick, scope, todayDoneOnly]);

  // Seed the pending `proposed` plan badge after dispatching the initial reports load
  // so reports always get first request priority on mount.
  useEffect(() => {
    let active = true;
    const startEpoch = getWorkReportsStoreEpoch();
    void listWorkPlans({ scope: WORK_REPORT_VIEW_SCOPES.MINE, page: 1, pageSize: 1 })
      .then((res) => {
        if (!active || !mountedRef.current || getWorkReportsStoreEpoch() !== startEpoch) return;
        const proposed = res?.counts?.proposed;
        if (typeof proposed === 'number' && Number.isFinite(proposed)) {
          setProposedPlansCount(Math.max(0, Math.trunc(proposed)));
        }
      })
      .catch(() => {
        // Non-blocking badge hydration; Plans tab surfaces any load error directly.
      });
    return () => {
      active = false;
    };
  }, []);

  const hasActiveFilters = Boolean(
    searchInput.trim()
    || dateRange !== 'all'
    || category
    || serverId
    || projectName
    || starredOnly
    || needsDecisionOnly
    || unreadOnly
    || todayDoneOnly
    || failedOrAttentionOnly,
  );
  // Count effective active filters (excluding search input), covering KPI toggles
  // and recognizing that `todayDoneOnly` overrides `dateRange`.
  const activeFilterCount = Number(!todayDoneOnly && dateRange !== 'all')
    + Number(Boolean(category))
    + Number(Boolean(serverId))
    + Number(Boolean(projectName))
    + Number(starredOnly)
    + Number(needsDecisionOnly)
    + Number(unreadOnly)
    + Number(todayDoneOnly)
    + Number(failedOrAttentionOnly);

  const clearFilters = () => {
    setSearchInput('');
    setDebouncedQuery('');
    setDateRange('all');
    setCategory('');
    setServerId('');
    setProjectName('');
    setStarredOnly(false);
    setNeedsDecisionOnly(false);
    setUnreadOnly(false);
    setTodayDoneOnly(false);
    setFailedOrAttentionOnly(false);
    setPage(1);
  };

  const toggleKpiFilter = (kind: 'needsDecision' | 'unread' | 'todayDone' | 'failed') => {
    setPage(1);
    if (kind === 'needsDecision') {
      setNeedsDecisionOnly((prev) => !prev);
      setUnreadOnly(false);
      setTodayDoneOnly(false);
      setFailedOrAttentionOnly(false);
      return;
    }
    if (kind === 'unread') {
      setUnreadOnly((prev) => !prev);
      setNeedsDecisionOnly(false);
      setTodayDoneOnly(false);
      setFailedOrAttentionOnly(false);
      return;
    }
    if (kind === 'todayDone') {
      setTodayDoneOnly((prev) => !prev);
      setNeedsDecisionOnly(false);
      setUnreadOnly(false);
      setFailedOrAttentionOnly(false);
      return;
    }
    setFailedOrAttentionOnly((prev) => !prev);
    setNeedsDecisionOnly(false);
    setUnreadOnly(false);
    setTodayDoneOnly(false);
  };

  const replaceReportLocal = useCallback((updated: WorkReportRecord) => {
    setItems((prev) => prev.map((it) => (it.id === updated.id ? updated : it)));
    setSelectedReport((prev) => (prev?.id === updated.id ? updated : prev));
  }, []);

  const triggerReload = useCallback(() => {
    if (mountedRef.current) {
      setRefreshTick((n) => n + 1);
      setPlansExternalRefreshTick((n) => n + 1);
    }
  }, []);

  const handleOpenReport = useCallback((report: WorkReportRecord) => {
    setSelectedReport(report);
    const isOwner = report.accessRole === WORK_REPORT_ACCESS_ROLES.OWNER;
    if (!isOwner || report.reviewStatus !== WORK_REPORT_REVIEW_STATUSES.UNREAD) return;
    if (autoReadInFlightRef.current.has(report.id)) return;
    autoReadInFlightRef.current.add(report.id);
    const startStoreEpoch = getWorkReportsStoreEpoch();
    void updateWorkReport(report.id, { reviewStatus: WORK_REPORT_REVIEW_STATUSES.READ })
      .then((updated) => {
        if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
        replaceReportLocal(updated);
        notifyWorkReportsChanged();
        triggerReload();
      })
      .catch(() => {
        // Best-effort auto-mark-read on open; never blocks inspecting the report.
      })
      .finally(() => {
        autoReadInFlightRef.current.delete(report.id);
      });
  }, [replaceReportLocal, triggerReload]);

  const handleUpdateReport = useCallback(async (
    id: string,
    patch: { reviewStatus?: WorkReportRecord['reviewStatus']; starred?: boolean; userNote?: string },
  ): Promise<WorkReportRecord | null> => {
    const startStoreEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    try {
      const updated = await updateWorkReport(id, patch);
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return null;
      replaceReportLocal(updated);
      notifyWorkReportsChanged();
      triggerReload();
      return updated;
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startStoreEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : tRef.current('workReports.actionFailed'),
        });
      }
      return null;
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  }, [replaceReportLocal, triggerReload]);

  const handleDeleteReport = useCallback(async (id: string): Promise<boolean> => {
    const startStoreEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    try {
      const ok = await deleteWorkReport(id);
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return false;
      if (ok) {
        setItems((prev) => prev.filter((it) => it.id !== id));
        setSelectedReport((prev) => (prev?.id === id ? null : prev));
        notifyWorkReportsChanged();
        triggerReload();
      }
      return ok;
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startStoreEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : tRef.current('workReports.actionFailed'),
        });
      }
      return false;
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  }, [triggerReload]);

  const handleBatchMarkRead = async () => {
    const startStoreEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    setNotice(null);
    try {
      const filter = buildActiveFilter();
      if (todayDoneOnly) {
        const baseFilter = { ...filter };
        delete baseFilter.outcome;
        delete baseFilter.doneOnly;
        const results = await Promise.allSettled([
          batchMarkWorkReportsRead({ filter: { ...baseFilter, outcome: WORK_REPORT_OUTCOMES.SUCCESS } }),
          batchMarkWorkReportsRead({ filter: { ...baseFilter, outcome: WORK_REPORT_OUTCOMES.PARTIAL } }),
        ]);
        if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
        let updatedCount = 0;
        let failureCount = 0;
        let firstError: string | null = null;
        for (const r of results) {
          if (r.status === 'fulfilled') {
            updatedCount += r.value.updatedCount;
          } else {
            failureCount += 1;
            if (!firstError) {
              firstError = r.reason instanceof Error && r.reason.message
                ? r.reason.message
                : t('workReports.actionFailed');
            }
          }
        }
        if (failureCount === results.length) {
          setNotice({ kind: 'error', text: firstError ?? t('workReports.actionFailed') });
          return;
        }
        if (failureCount > 0) {
          setNotice({
            kind: 'error',
            text: `${t('workReports.batchReadDone', { count: updatedCount })} (${firstError ?? t('workReports.actionFailed')})`,
          });
        } else {
          setNotice({ kind: 'ok', text: t('workReports.batchReadDone', { count: updatedCount }) });
        }
        notifyWorkReportsChanged();
        triggerReload();
        return;
      }
      const res = await batchMarkWorkReportsRead({ filter });
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
      setNotice({ kind: 'ok', text: t('workReports.batchReadDone', { count: res.updatedCount }) });
      notifyWorkReportsChanged();
      triggerReload();
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startStoreEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : t('workReports.actionFailed'),
        });
      }
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const handleGenerateDigest = async (period: WorkReportDigestPeriod) => {
    const startStoreEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    setNotice(null);
    try {
      const res = await generateWorkReportDigest({
        period,
        scope,
        ...(scope === WORK_REPORT_VIEW_SCOPES.GROUP && selectedGroupId ? { groupId: selectedGroupId } : {}),
        ...(serverId ? { serverId } : {}),
        ...(projectName ? { projectName } : {}),
      });
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
      setNotice({
        kind: 'ok',
        text: t('workReports.digestGenerated', { count: res.sourceCount, title: res.report.title }),
      });
      handleOpenReport(res.report);
      notifyWorkReportsChanged();
      triggerReload();
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startStoreEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : t('workReports.digestFailed'),
        });
      }
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const resolveExportPayload = async () => {
    const filter = buildActiveFilter();
    if (!todayDoneOnly) {
      return { filter };
    }
    const ids = await listTodayDoneWorkReportIdsForExport(filter, WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS);
    return {
      filter,
      ids,
    };
  };

  const handleExportMarkdown = async () => {
    const startStoreEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    setNotice(null);
    try {
      const payload = await resolveExportPayload();
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
      if (payload.ids !== undefined && payload.ids.length === 0) {
        setNotice({ kind: 'error', text: t('workReports.emptyFiltered') });
        return;
      }
      await downloadWorkReportsMarkdown({
        filter: payload.filter,
        ...(payload.ids ? { ids: payload.ids } : {}),
      });
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startStoreEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : t('workReports.actionFailed'),
        });
      }
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const handleExportCloudDoc = async () => {
    const startStoreEpoch = getWorkReportsStoreEpoch();
    setActionBusy(true);
    setNotice(null);
    try {
      const payload = await resolveExportPayload();
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
      if (payload.ids !== undefined && payload.ids.length === 0) {
        setNotice({ kind: 'error', text: t('workReports.emptyFiltered') });
        return;
      }
      const res = await exportWorkReportsToCloudDoc({
        filter: payload.filter,
        ...(payload.ids ? { reportIds: payload.ids } : {}),
      });
      if (!mountedRef.current || getWorkReportsStoreEpoch() !== startStoreEpoch) return;
      setNotice({
        kind: 'ok',
        text: t('workReports.cloudDocExported', { name: res.name, count: res.reportCount }),
        docId: res.docId,
      });
    } catch (err) {
      if (mountedRef.current && getWorkReportsStoreEpoch() === startStoreEpoch) {
        setNotice({
          kind: 'error',
          text: err instanceof Error && err.message ? err.message : t('workReports.cloudDocExportFailed'),
        });
      }
    } finally {
      if (mountedRef.current) setActionBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const renderCard = (report: WorkReportRecord) => {
    const isOwner = report.accessRole === WORK_REPORT_ACCESS_ROLES.OWNER;
    const isUnread = isOwner && report.reviewStatus === WORK_REPORT_REVIEW_STATUSES.UNREAD;
    const originLabel = formatWorkReportOriginLabel({
      serverName: report.serverName,
      projectName: report.projectName,
      sessionLabel: report.sessionLabel,
      sessionName: report.sessionName,
    });
    const canJumpOrigin = Boolean(isOwner && report.serverId && report.sessionName && onJumpToSession);
    const originDisplay = originLabel || (canJumpOrigin ? t('workReports.jumpToSession') : '');
    const previewMetrics = (report.structuredBody?.metrics ?? []).slice(0, 4);
    const delItems: Array<{ del: DeliverableRecord; item: DeliverableItem }> = [];
    for (const del of report.linkedDeliverables) {
      for (const item of del.items) {
        delItems.push({ del, item });
        if (delItems.length >= 4) break;
      }
      if (delItems.length >= 4) break;
    }
    const hasPlanLink = Boolean(report.subjectKind === WORK_PLAN_SUBJECT_KIND && report.subjectId);

    return (
      <article
        key={report.id}
        class={`work-report-card${isUnread ? ' is-unread' : ''}`}
        data-testid={`work-report-card-${report.id}`}
        onClick={() => handleOpenReport(report)}
      >
        <div class="work-report-card-top">
          <div class="work-report-badges-row">
            {isUnread && <span class="work-report-unread-dot" aria-label={t('workReports.unread')} />}
            <span class={`work-report-outcome is-${report.outcome}`}>
              {t(`workReports.outcome_${report.outcome}`)}
            </span>
            <span class="work-report-category-pill">
              {t(`workReports.category_${report.category}`)}
            </span>
            {!isOwner && (
              <span class="work-report-viewer-pill" data-testid={`work-report-owner-badge-${report.id}`}>
                {report.ownerDisplayName || report.groupName || t('workReports.readOnly')}
              </span>
            )}
          </div>
          <div class="work-report-card-top-right">
            <span class="work-report-card-time">{formatRelativeTime(report.reportedAt, t)}</span>
            {isOwner && (
              <button
                type="button"
                class={`work-report-star-icon-btn${report.starred ? ' is-starred' : ''}`}
                data-testid={`work-report-star-btn-${report.id}`}
                aria-label={report.starred ? t('workReports.unstar') : t('workReports.star')}
                disabled={actionBusy}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleUpdateReport(report.id, { starred: !report.starred });
                }}
              >
                {report.starred ? '★' : '☆'}
              </button>
            )}
          </div>
        </div>

        <h3 class="work-report-card-title">{report.title}</h3>

        {originDisplay && (
          canJumpOrigin ? (
            <button
              type="button"
              class="work-report-card-origin is-clickable"
              data-testid={`work-report-origin-btn-${report.id}`}
              onClick={(e) => {
                e.stopPropagation();
                onJumpToSession!(report.serverId!, report.sessionName!, report.title);
              }}
            >
              {originDisplay}
            </button>
          ) : (
            <div class="work-report-card-origin">{originDisplay}</div>
          )
        )}

        {report.summary.trim() && (
          <p class="work-report-card-summary">{report.summary}</p>
        )}

        {previewMetrics.length > 0 && (
          <div class="work-report-metric-row">
            {previewMetrics.map((m, idx) => (
              <span key={`${m.label}-${idx}`} class={`work-report-metric-capsule is-${m.tone ?? 'neutral'}`}>
                <span class="work-report-metric-cap-label">{m.label}</span>
                <strong>{m.value}</strong>
              </span>
            ))}
          </div>
        )}

        {delItems.length > 0 && (
          <div
            class="work-report-card-deliverables"
            onClick={(e) => e.stopPropagation()}
          >
            {delItems.map(({ del, item }) => {
              const isUrl = item.kind === DELIVERABLE_ITEM_KINDS.URL;
              const isUnsafeUrl = isUrl && !(item.targetUrl && isSafeDeliverableUrl(item.targetUrl));
              const isLocal = item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
                || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
              const disabled = isUnsafeUrl || (isLocal && !item.serverId);
              return (
                <button
                  key={`${del.id}-${item.id}`}
                  type="button"
                  class="work-report-card-del-chip"
                  data-testid={`work-report-card-del-chip-${item.id}`}
                  disabled={disabled}
                  onClick={() => openWorkReportDeliverableItem(item, del, {
                    onOpenCloudDoc,
                    onOpenLocalDeliverable,
                    onDismissOverlay: onClose,
                  })}
                >
                  {item.name}
                </button>
              );
            })}
          </div>
        )}

        {(hasPlanLink || isOwner) && (
          <div
            class={`work-report-card-actions${hasPlanLink ? '' : ' is-desktop-only'}`}
            onClick={(e) => e.stopPropagation()}
          >
            {hasPlanLink && (
              <button
                type="button"
                class="work-report-plan-link-pill"
                data-testid={`work-report-open-plan-${report.id}`}
                onClick={() => handleOpenWorkPlan(report.subjectId!)}
              >
                {t('workPlans.viewParentPlan')}
              </button>
            )}
            {isOwner && (
              <>
                <button
                  type="button"
                  class="work-report-mini-btn work-report-card-desktop-action"
                  data-testid={`work-report-read-btn-${report.id}`}
                  disabled={actionBusy}
                  onClick={() => {
                    const next = report.reviewStatus === WORK_REPORT_REVIEW_STATUSES.UNREAD
                      ? WORK_REPORT_REVIEW_STATUSES.READ
                      : WORK_REPORT_REVIEW_STATUSES.UNREAD;
                    void handleUpdateReport(report.id, { reviewStatus: next });
                  }}
                >
                  {report.reviewStatus === WORK_REPORT_REVIEW_STATUSES.UNREAD
                    ? t('workReports.markRead')
                    : t('workReports.markUnread')}
                </button>
                {report.serverId && report.sessionName && onJumpToSession && (
                  <button
                    type="button"
                    class="work-report-mini-btn work-report-card-desktop-action"
                    data-testid={`work-report-jump-btn-${report.id}`}
                    onClick={() => onJumpToSession(report.serverId!, report.sessionName!, report.title)}
                  >
                    {t('workReports.jumpToSession')}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </article>
    );
  };

  return (
    <div class="work-reports-view" data-testid="work-reports-view">
      <header class="work-reports-header" aria-label={t('workReports.title')}>
        <div class="work-reports-header-left">
          <div class="work-reports-tabs" role="tablist" aria-label={t('workReports.title')}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'reports'}
              data-testid="work-reports-tab-reports"
              class={`work-reports-tab-btn${activeTab === 'reports' ? ' is-active' : ''}`}
              onClick={() => {
                setMoreMenuOpen(false);
                setActiveTab('reports');
              }}
            >
              {t('workPlans.tabReports')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'plans'}
              data-testid="work-reports-tab-plans"
              class={`work-reports-tab-btn${activeTab === 'plans' ? ' is-active' : ''}`}
              onClick={() => {
                setMoreMenuOpen(false);
                setActiveTab('plans');
              }}
            >
              <span>{t('workPlans.tabPlans')}</span>
              {proposedPlansCount > 0 && (
                <span class="work-reports-tab-badge" data-testid="work-reports-tab-plans-badge">
                  {proposedPlansCount > 99 ? '99+' : proposedPlansCount}
                </span>
              )}
            </button>
          </div>
        </div>

        <div class="work-reports-header-actions">
          {onSwitchToTaskMode && (
            <button
              type="button"
              class="work-report-icon-btn work-reports-task-mode-btn"
              data-testid="work-reports-switch-task-mode"
              aria-label={t('workReports.switchToTaskMode')}
              title={t('workReports.switchToTaskMode')}
              onClick={onSwitchToTaskMode}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="2" y="2.5" width="5" height="5" rx="1" />
                <rect x="9" y="2.5" width="5" height="5" rx="1" />
                <rect x="2" y="9" width="5" height="4.5" rx="1" />
                <rect x="9" y="9" width="5" height="4.5" rx="1" />
              </svg>
            </button>
          )}
          {activeTab === 'reports' ? (
            <div class="work-reports-more-wrap" ref={moreMenuRef}>
              <button
                ref={moreMenuBtnRef}
                type="button"
                class="work-report-icon-btn work-reports-more-btn"
                data-testid="work-reports-more-btn"
                aria-label={t('workReports.moreActions')}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => setMoreMenuOpen((prev) => !prev)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    setMoreMenuOpen(true);
                  }
                }}
              >
                ⋯
              </button>
              {moreMenuOpen && (
                <div
                  class="work-reports-more-menu"
                  data-testid="work-reports-more-menu"
                  role="menu"
                  aria-label={t('workReports.moreActions')}
                  onKeyDown={handleMoreMenuKeyDown}
                >
                  <button
                    type="button"
                    role="menuitem"
                    class="work-reports-more-item"
                    data-testid="work-reports-batch-read"
                    disabled={actionBusy || counts.unread === 0}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleBatchMarkRead();
                    }}
                  >
                    {t('workReports.markAllRead')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="work-reports-more-item"
                    data-testid="work-reports-digest-daily"
                    disabled={actionBusy}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleGenerateDigest(WORK_REPORT_DIGEST_PERIODS.DAILY);
                    }}
                  >
                    {t('workReports.generateDailyDigest')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="work-reports-more-item"
                    data-testid="work-reports-digest-weekly"
                    disabled={actionBusy}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleGenerateDigest(WORK_REPORT_DIGEST_PERIODS.WEEKLY);
                    }}
                  >
                    {t('workReports.generateWeeklyDigest')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="work-reports-more-item"
                    data-testid="work-reports-export-md"
                    disabled={actionBusy}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleExportMarkdown();
                    }}
                  >
                    {t('workReports.exportMarkdown')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="work-reports-more-item is-primary"
                    data-testid="work-reports-export-cloud-doc"
                    disabled={actionBusy}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleExportCloudDoc();
                    }}
                  >
                    {t('workReports.exportCloudDoc')}
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              class="work-report-btn is-primary work-reports-header-create-btn"
              data-testid="work-plans-create-btn"
              onClick={() => setCreatePlanTriggerSeq((n) => n + 1)}
            >
              + {t('workPlans.newPlanShort')}
            </button>
          )}
          <button
            type="button"
            class="work-report-icon-btn work-reports-close-btn"
            data-testid="work-reports-close"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ✕
          </button>
        </div>
      </header>

      {activeTab === 'plans' ? (
        <WorkPlansView
          availableSessions={availableSessions}
          defaultTarget={defaultTarget}
          openPlanRequest={openPlanRequest}
          onConsumeOpenPlanRequest={handleConsumeOpenPlanRequest}
          externalRefreshTick={plansExternalRefreshTick}
          createPlanTriggerSeq={createPlanTriggerSeq}
          reportDrawerOpen={Boolean(selectedReport)}
          onProposedCountChange={setProposedPlansCount}
          onOpenReport={(rep) => handleOpenReport(rep)}
          onDismissOverlay={onClose}
          onJumpToSession={onJumpToSession}
          onOpenCloudDoc={onOpenCloudDoc}
          onOpenLocalDeliverable={onOpenLocalDeliverable}
          onDrawerOpenChange={setPlansDrawerOpen}
        />
      ) : (
        <div class="work-reports-content" data-testid="work-reports-scroll-container">
          {/* Neutral optional group-scope bar — rendered ONLY when groups are returned */}
          {groups.length > 0 && (
            <div class="work-reports-scope-bar" data-testid="work-reports-scope-bar" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={scope === WORK_REPORT_VIEW_SCOPES.MINE}
                data-testid="work-reports-scope-mine"
                class={`work-reports-scope-pill${scope === WORK_REPORT_VIEW_SCOPES.MINE ? ' is-active' : ''}`}
                onClick={() => {
                  setScope(WORK_REPORT_VIEW_SCOPES.MINE);
                  setSelectedGroupId('');
                  setPage(1);
                }}
              >
                {t('workReports.scopeMine')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === WORK_REPORT_VIEW_SCOPES.ALL}
                data-testid="work-reports-scope-all"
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
                  data-testid={`work-reports-scope-group-${g.groupId}`}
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

          {/* Compact 1-row 4-column KPI strip */}
          <div class="work-reports-kpi-grid" data-testid="work-reports-kpi-grid">
            <button
              type="button"
              class={`work-reports-kpi-card is-warning${needsDecisionOnly ? ' is-active' : ''}`}
              data-testid="work-reports-kpi-needsDecision"
              onClick={() => toggleKpiFilter('needsDecision')}
            >
              <span class="work-reports-kpi-label">{t('workReports.kpiNeedsDecision')}</span>
              <strong class="work-reports-kpi-value">{counts.needsDecision}</strong>
            </button>
            <button
              type="button"
              class={`work-reports-kpi-card is-accent${unreadOnly ? ' is-active' : ''}`}
              data-testid="work-reports-kpi-unread"
              onClick={() => toggleKpiFilter('unread')}
            >
              <span class="work-reports-kpi-label">{t('workReports.kpiUnread')}</span>
              <strong class="work-reports-kpi-value">{counts.unread}</strong>
            </button>
            <button
              type="button"
              class={`work-reports-kpi-card is-positive${todayDoneOnly ? ' is-active' : ''}`}
              data-testid="work-reports-kpi-todayDone"
              onClick={() => toggleKpiFilter('todayDone')}
            >
              <span class="work-reports-kpi-label">{t('workReports.kpiTodayDone')}</span>
              <strong class="work-reports-kpi-value">{counts.todayDone}</strong>
            </button>
            <button
              type="button"
              class={`work-reports-kpi-card is-danger${failedOrAttentionOnly ? ' is-active' : ''}`}
              data-testid="work-reports-kpi-failed"
              onClick={() => toggleKpiFilter('failed')}
            >
              <span class="work-reports-kpi-label">{t('workReports.kpiFailedOrAttention')}</span>
              <strong class="work-reports-kpi-value">{counts.failedOrAttention}</strong>
            </button>
          </div>

          {/* Search & collapsible facet filter bar */}
          <div class="work-reports-filter-bar" data-testid="work-reports-filter-bar">
            <div class="work-reports-filter-row">
              <input
                type="search"
                class="work-reports-search"
                data-testid="work-reports-search"
                placeholder={t('workReports.searchPlaceholder')}
                value={searchInput}
                onInput={(e) => setSearchInput((e.currentTarget as HTMLInputElement).value)}
              />
              <button
                type="button"
                class={`work-report-btn work-reports-filter-toggle${filtersExpanded || activeFilterCount > 0 ? ' is-active' : ''}`}
                data-testid="work-reports-filter-toggle"
                aria-expanded={filtersExpanded}
                onClick={() => setFiltersExpanded((prev) => !prev)}
              >
                <span>{t('workReports.filters')}</span>
                {activeFilterCount > 0 && (
                  <span class="work-reports-filter-badge" data-testid="work-reports-filter-badge">
                    {activeFilterCount}
                  </span>
                )}
              </button>
              {hasActiveFilters && (
                <button
                  type="button"
                  class="work-report-btn"
                  data-testid="work-reports-clear-filters"
                  onClick={clearFilters}
                >
                  {t('workReports.clearFilters')}
                </button>
              )}
            </div>

            {filtersExpanded && (
              <div class="work-reports-filter-panel" data-testid="work-reports-filter-panel">
                <div class="work-reports-date-pills">
                  {(['today', '7d', '30d', 'all'] as const).map((range) => (
                    <button
                      key={range}
                      type="button"
                      data-testid={`work-reports-date-${range}`}
                      class={`work-reports-seg-btn${!todayDoneOnly && dateRange === range ? ' is-active' : ''}`}
                      onClick={() => {
                        setTodayDoneOnly(false);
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
                  data-testid="work-reports-category-select"
                  aria-label={t('workReports.filterCategory')}
                  value={category}
                  onInput={(e) => {
                    setCategory((e.currentTarget as HTMLSelectElement).value as WorkReportCategory | '');
                    setPage(1);
                  }}
                  onChange={(e) => {
                    setCategory((e.currentTarget as HTMLSelectElement).value as WorkReportCategory | '');
                    setPage(1);
                  }}
                >
                  <option value="">{t('workReports.allCategories')}</option>
                  {WORK_REPORT_CATEGORY_LIST.map((cat) => (
                    <option key={cat} value={cat}>{t(`workReports.category_${cat}`)}</option>
                  ))}
                </select>
                <select
                  class="work-reports-select"
                  data-testid="work-reports-server-select"
                  aria-label={t('workReports.filterServer')}
                  value={serverId}
                  onInput={(e) => {
                    setServerId((e.currentTarget as HTMLSelectElement).value);
                    setPage(1);
                  }}
                  onChange={(e) => {
                    setServerId((e.currentTarget as HTMLSelectElement).value);
                    setPage(1);
                  }}
                >
                  <option value="">{t('workReports.allServers')}</option>
                  {(() => {
                    const serverOptions = counts.byServer ?? [];
                    const hasSelected = Boolean(serverId && serverOptions.some((s) => s.serverId === serverId));
                    return (
                      <>
                        {serverId && !hasSelected && (
                          <option key={`selected:${serverId}`} value={serverId}>
                            {(() => {
                              const histName = parseHistoricalServerFilterKey(serverId);
                              return histName
                                ? t('workReports.historicalServerOption', { name: histName, count: 0 })
                                : serverId;
                            })()}
                          </option>
                        )}
                        {serverOptions.map((s) => {
                          const baseLabel = (s.serverName ?? '').trim() || s.serverId;
                          const label = parseHistoricalServerFilterKey(s.serverId)
                            ? t('workReports.historicalServerOption', { name: baseLabel, count: s.count })
                            : `${baseLabel} (${s.count})`;
                          return (
                            <option key={s.serverId} value={s.serverId}>
                              {label}
                            </option>
                          );
                        })}
                      </>
                    );
                  })()}
                </select>
                <select
                  class="work-reports-select"
                  data-testid="work-reports-project-select"
                  aria-label={t('workReports.filterSource')}
                  value={projectName}
                  onInput={(e) => {
                    setProjectName((e.currentTarget as HTMLSelectElement).value);
                    setPage(1);
                  }}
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
                  data-testid="work-reports-starred-toggle"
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
              class={`work-reports-notice is-${notice.kind}`}
              data-testid="work-reports-notice"
              role="status"
            >
              <span>{notice.text}</span>
              <div class="work-reports-notice-actions">
                {notice.docId && onOpenCloudDoc && (
                  <button
                    type="button"
                    class="work-report-btn is-primary"
                    data-testid="work-reports-open-cloud-doc"
                    onClick={() => onOpenCloudDoc(notice.docId!)}
                  >
                    {t('workReports.openCloudDoc')}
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

          {/* Main chronological report list */}
          <div class="work-reports-list-wrap">
            {loading ? (
              <div class="work-reports-state" data-testid="work-reports-loading">
                {t('common.loading')}
              </div>
            ) : error ? (
              <div class="work-reports-state is-error" data-testid="work-reports-error">
                <span>{error}</span>
                <button type="button" class="work-report-btn" onClick={triggerReload}>
                  {t('workReports.retry')}
                </button>
              </div>
            ) : items.length === 0 ? (
              <div class="work-reports-state" data-testid="work-reports-empty">
                {hasActiveFilters ? t('workReports.emptyFiltered') : t('workReports.empty')}
              </div>
            ) : (
              <div class="work-reports-list" data-testid="work-reports-list">
                {items.map(renderCard)}
              </div>
            )}

            {!loading && !error && totalPages > 1 && (
              <div class="work-reports-pagination" data-testid="work-reports-pagination">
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
      )}

      <WorkReportDetailDrawer
        open={Boolean(selectedReport)}
        report={selectedReport}
        busy={actionBusy}
        onClose={() => setSelectedReport(null)}
        onDismissOverlay={onClose}
        onUpdate={handleUpdateReport}
        onDelete={handleDeleteReport}
        onReportReplaced={(next) => {
          replaceReportLocal(next);
          notifyWorkReportsChanged();
        }}
        onJumpToSession={onJumpToSession}
        onOpenWorkPlan={handleOpenWorkPlan}
        onOpenCloudDoc={onOpenCloudDoc}
        onOpenLocalDeliverable={onOpenLocalDeliverable}
      />
    </div>
  );
}
