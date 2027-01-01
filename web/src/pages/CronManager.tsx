import { useState, useEffect, useCallback, useMemo, useRef } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { ComponentChildren } from 'preact';
import { useTranslation } from 'react-i18next';
import { apiFetch } from '../api.js';
import { normalizeRelayOrigin, relayApiFetch } from '../multi-relay.js';
import type { CronAction, CronCompletionPolicy, CronJobStatus, CronScriptPreCheck } from '@shared/cron-types';
import {
  CRON_COMPLETION_POLICY,
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_PRECHECK_DEFAULTS,
  CRON_STATUS,
  normalizeCronCompletionPolicy,
  normalizeCronExecutionDetail,
  validateCronScriptPreCheck,
} from '@shared/cron-types';
import { BUILT_IN_MODES } from '@shared/p2p-modes';
import type { SessionInfo } from '../types.js';
import { formatLabel } from '../format-label.js';
import { getAgentBadgeLabel } from '../agent-display.js';
import { FloatingPanel } from '../components/FloatingPanel.js';
import { ChatMarkdown } from '../components/ChatMarkdown.js';
import { ConfirmButton } from '../components/ConfirmButton.js';
import { useResourceEvent } from '../hooks/useResourceEvent.js';
import {
  CRON_SCOPE_CHANGE_EVENT,
  CRON_SHOW_ALL_STORAGE_KEY,
  buildCronListUrl,
  readCronShowAllPref,
} from '../hooks/useCronJobCount.js';
import { RESOURCE_TOPICS } from '@shared/resource-events.js';
import type { WsClient } from '../ws-client.js';

// A pinned CronManager lives below two overflow-clipping sidebar containers.
// Its dialogs must leave that subtree or a successful edit click renders a
// fully clipped FloatingPanel. Keep pinned dialogs above managed workspace
// windows while remaining below the app's 9999+ system-dialog layer.
const PINNED_CRON_SUBPANEL_Z_INDEX = 7900;

function placeCronSubPanel(panel: ComponentChildren, portal: boolean): ComponentChildren {
  return !portal || typeof document === 'undefined' ? panel : createPortal(panel, document.body);
}

// ── Types ────────────────────────────────────────────────────────────────

interface CronCreatorInfo {
  creator_user_id?: string | null;
  creator_name?: string | null;
  creator_is_shared?: boolean | null;
}

interface CronJob extends CronCreatorInfo {
  id: string;
  server_id: string;
  name: string;
  cron_expr: string;
  project_name: string;
  target_role: string;
  target_session_name?: string | null;
  action: string; // JSON string
  status: CronJobStatus;
  last_run_at: number | null;
  next_run_at: number | null;
  expires_at: number | null;
  completion_policy?: string | null;
  created_at: number;
  has_pending_delivery?: boolean;
  pending_delivery_status?: string | null;
}

interface ServerSlim {
  id: string;
  name: string;
}

interface CronExecution {
  id: string;
  status: string;
  receipt_state?: string | null;
  detail: string | null;
  created_at: number;
}

interface CrossJobExecution extends CronExecution, CronCreatorInfo {
  job_id: string;
  job_name: string;
  server_id: string;
  project_name: string;
  cron_expr: string;
  target_role: string;
  target_session_name?: string | null;
  action: string;
}

function normalizeExecution<T extends CronExecution>(execution: T): T {
  if (typeof execution.detail !== 'string') return execution;
  const detail = normalizeCronExecutionDetail(execution.detail);
  return detail === execution.detail ? execution : { ...execution, detail };
}

interface SubSessionSlim {
  sessionName: string;
  type: string;
  label?: string | null;
  state: string;
  parentSession?: string | null;
}

interface Props {
  serverId: string;
  projectName: string;
  sessions: SessionInfo[];
  subSessions?: SubSessionSlim[];
  activeSession?: string | null;
  onBack: () => void;
  onViewDiscussion?: (fileId: string) => void;
  onNavigateSession?: (sessionName: string, quote?: string) => void;
  servers?: ServerSlim[];
  /** WS client used to subscribe to server-pushed cron `resource.changed` events. */
  ws?: WsClient | null;
  /** Optional explicit external relay origin (null = primary relay). */
  externalRelayOrigin?: string | null;
  /** Optional explicit companion account userId (primary relay only). */
  accountUserId?: string | null;
  /** Concrete covered session used to authorize a received share. */
  sharedSessionName?: string;
  /** Any incoming share (server-wide or session-scoped), used to keep list scope fixed. */
  sharedScope?: boolean;
  /** Viewer shares can inspect schedules and history but cannot mutate them. */
  readOnly?: boolean;
  /**
   * Managed z-index of the owning cron window. The nested form/history/detail
   * panels sit one band above it; without this they fell back to
   * FloatingPanel's default 2000 and were trapped in the cron window's
   * stacking context, so raising any other window buried the dialog you were
   * editing.
   */
  windowZIndex?: number;
  /** Raise the owning cron window, so clicking a nested dialog lifts both. */
  onWindowFocus?: () => void;
  /** Escape an overflow-clipping host such as the pinned sidebar panel. */
  portalSubPanels?: boolean;
}

type CronSendActionView = Extract<CronAction, { type: 'send' }>;

// ── Shared Creator & Icon Helpers ────────────────────────────────────────

function resolveCronCreatorLabel(info: CronCreatorInfo | null | undefined): string | null {
  const name = typeof info?.creator_name === 'string' ? info.creator_name.trim() : '';
  if (name) return name;
  const id = typeof info?.creator_user_id === 'string' ? info.creator_user_id.trim() : '';
  return id || null;
}

function CronCreatorChip({
  info,
  t,
  labelKey = 'cron.creator',
  showPrefix = true,
  className = '',
}: {
  info: CronCreatorInfo | null | undefined;
  t: (key: string) => string;
  labelKey?: string;
  showPrefix?: boolean;
  className?: string;
}) {
  const label = resolveCronCreatorLabel(info);
  if (!label) return null;
  const hasSharedFlag = typeof info?.creator_is_shared === 'boolean';
  const isShared = info?.creator_is_shared === true;
  const roleLabel = hasSharedFlag ? t(isShared ? 'cron.creator_participant' : 'cron.creator_owner') : null;
  return (
    <span
      class={`cron-creator-chip${isShared ? ' cron-creator-chip--participant' : ' cron-creator-chip--owner'}${className ? ` ${className}` : ''}`}
      title={roleLabel ? `${t(labelKey)}: ${label} (${roleLabel})` : `${t(labelKey)}: ${label}`}
    >
      <svg class="cron-creator-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <circle cx="8" cy="5.2" r="2.6" fill="none" stroke="currentColor" stroke-width="1.4" />
        <path d="M3 13.5c.6-2.4 2.5-3.7 5-3.7s4.4 1.3 5 3.7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      </svg>
      {showPrefix && <span class="cron-creator-label">{t(labelKey)}:</span>}
      <span class="cron-creator-name">{label}</span>
      {roleLabel && (
        <span class={`cron-creator-role${isShared ? ' is-participant' : ' is-owner'}`}>
          {roleLabel}
        </span>
      )}
    </span>
  );
}

function CronActionSvg({ kind }: { kind: 'play' | 'edit' | 'delete' }) {
  if (kind === 'play') {
    return (
      <svg class="cron-btn-svg" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path d="M5 3.4l7.5 4.6L5 12.6V3.4z" fill="currentColor" />
      </svg>
    );
  }
  if (kind === 'edit') {
    return (
      <svg class="cron-btn-svg" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <path d="M11.3 2.5l2.2 2.2-7.8 7.8-2.7.5.5-2.7 7.8-7.8z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
      </svg>
    );
  }
  return (
    <svg class="cron-btn-svg" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────

function parseAction(raw: string): CronAction | null {
  try { return JSON.parse(raw); } catch { return null; }
}

function compactMessage(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncateSummary(text: unknown, max = 96): string {
  if (typeof text !== 'string') return '';
  const compact = compactMessage(text);
  return compact.length > max ? `${compact.slice(0, max).trimEnd()}…` : compact;
}

function sendTargetText(action: CronSendActionView, t: (key: string) => string): string {
  return action.broadcast
    ? t('cron.send_broadcast')
    : typeof action.target === 'string' && action.target.trim()
      ? action.target
      : '—';
}

function sendActionSummary(action: CronSendActionView, t: (key: string) => string): string {
  const message = typeof action.message === 'string' ? compactMessage(action.message) : '';
  const target = sendTargetText(action, t);
  return message ? `${t('common.send')} → ${target}: ${message}` : `${t('common.send')} → ${target}`;
}

function executionActionSummary(action: CronAction | null, t: (key: string) => string): string | null {
  if (!action) return null;
  if (action.type === 'command') return truncateSummary(action.command) || null;
  if (action.type === 'p2p') return truncateSummary(action.topic) || null;
  return truncateSummary(sendActionSummary(action, t)) || null;
}

function fmtTime(ts: number | null): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

function formatDateTimeLocalInput(ts: number | null | undefined): string {
  if (!ts) return '';
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const statusRawHex: Record<string, string> = {
  [CRON_STATUS.ACTIVE]: '#4ade80',
  [CRON_STATUS.PAUSED]: '#94a3b8',
  [CRON_STATUS.EXPIRED]: '#fbbf24',
  [CRON_STATUS.ERROR]: '#f87171',
};

const statusColors: Record<string, string> = {
  [CRON_STATUS.ACTIVE]: 'var(--light-success, #4ade80)',
  [CRON_STATUS.PAUSED]: 'var(--light-text-muted, #94a3b8)',
  [CRON_STATUS.EXPIRED]: 'var(--light-warn, #fbbf24)',
  [CRON_STATUS.ERROR]: 'var(--light-danger, #f87171)',
};

function jobStatusDisplay(job: CronJob, t: (key: string) => string): { label: string; color: string; borderColor: string; background: string; variant: string } {
  const hasPending = Boolean(job.has_pending_delivery || job.pending_delivery_status);
  if (job.pending_delivery_status === 'awaiting_retry') {
    return {
      label: t('cron.pending_retry'),
      color: 'var(--light-info, #38bdf8)',
      borderColor: '#38bdf844',
      background: '#38bdf814',
      variant: 'retrying',
    };
  }
  if (hasPending && (job.status === CRON_STATUS.EXPIRED || (job.expires_at != null && job.expires_at <= Date.now()))) {
    return {
      label: t('cron.pending_delivery'),
      color: 'var(--light-info, #38bdf8)',
      borderColor: '#38bdf844',
      background: '#38bdf814',
      variant: 'pending',
    };
  }
  const rawHex = statusRawHex[job.status] ?? '#94a3b8';
  return {
    label: t(`cron.${job.status}`),
    color: statusColors[job.status] ?? 'var(--light-text-muted, #94a3b8)',
    borderColor: `${rawHex}44`,
    background: `${rawHex}14`,
    variant: job.status,
  };
}

function execStatusLabel(status: string, t: (key: string) => string, receiptState?: string | null): string {
  if (status === 'dispatched') {
    if (receiptState === 'awaiting_receipt' || receiptState === 'accepted') {
      return t('cron.status_awaiting_receipt');
    }
    return t('cron.status_sent');
  }
  if (status === 'awaiting_retry') return t('cron.status_awaiting_retry');
  if (status === 'pending_dispatch' || status === 'dispatching' || status === 'sending') {
    return t('cron.status_pending_dispatch');
  }
  if (status === 'skipped_offline') return t('cron.status_skipped_offline');
  if (status === 'skipped_busy') return t('cron.status_skipped_busy');
  if (status === CRON_EXECUTION_STATUS_SKIPPED_OK) return t('cron.status_skipped_ok');
  if (status === 'error') return t('cron.status_error');
  if (status === 'manual_trigger') return t('cron.status_manual_trigger');
  return status;
}

/** Get main sessions (brain + workers) for a specific project, excluding sub-sessions. */
function mainSessions(sessions: SessionInfo[], projectName: string): SessionInfo[] {
  return sessions.filter(s => /^(brain|w\d+)$/.test(s.role) && !s.name.startsWith('deck_sub_') && s.project === projectName);
}

/** Display label for a session: label or project/W{N}, like P2P config panel. */
function sessionDisplayLabel(s: SessionInfo): string {
  if (s.label) return formatLabel(s.label);
  return s.role === 'brain' ? s.project : `W${s.name.split('_w')[1] ?? '?'}`;
}

function agentBadge(agentType: string): string {
  return getAgentBadgeLabel(agentType);
}

/** Resolve a role to its display label from sessions list, scoped to project. */
function roleToDisplay(role: string, sessions: SessionInfo[], projectName?: string): string {
  const s = sessions.find(x => x.role === role && !x.name.startsWith('deck_sub_') && (!projectName || x.project === projectName));
  if (!s) return role;
  return `${sessionDisplayLabel(s)} (${agentBadge(s.agentType)})`;
}

/** Resolve the target session name from an execution record. */
function resolveExecSession(exec: CrossJobExecution): string {
  if (exec.target_session_name) return exec.target_session_name;
  return `deck_${exec.project_name}_${exec.target_role}`;
}

function isCurrentContextJob(job: Pick<CronJob, 'server_id' | 'project_name'>, serverId: string, projectName: string): boolean {
  return job.server_id === serverId && job.project_name === projectName;
}

function canManageCronJob(
  job: Pick<CronJob, 'server_id' | 'project_name'>,
  serverId: string,
  projectName: string,
  opts: { readOnly?: boolean; allowCrossProjectOnCurrentServer?: boolean },
): boolean {
  if (opts.readOnly) return false;
  if (opts.allowCrossProjectOnCurrentServer) return job.server_id === serverId;
  return isCurrentContextJob(job, serverId, projectName);
}

// ── Component ────────────────────────────────────────────────────────────

function cronFetch<T = unknown>(
  path: string,
  init: RequestInit | undefined,
  externalRelayOrigin: string | null | undefined,
  accountUserId: string | null | undefined,
): Promise<T> {
  if (externalRelayOrigin) {
    return relayApiFetch<T>(externalRelayOrigin, path, init);
  }
  if (init === undefined && accountUserId === undefined) {
    return apiFetch<T>(path);
  }
  return apiFetch<T>(path, {
    ...(init ?? {}),
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  });
}

export function CronManager(props: Props) {
  const { serverId, projectName, ws, externalRelayOrigin: externalRelayOriginProp, accountUserId: accountUserIdProp, sharedSessionName, sharedScope = false } = props;
  const normalizedPropRelayOrigin = externalRelayOriginProp !== undefined
    ? (externalRelayOriginProp ? normalizeRelayOrigin(externalRelayOriginProp) : null)
    : undefined;
  const resolvedExternalRelayOrigin = normalizedPropRelayOrigin !== undefined
    ? normalizedPropRelayOrigin
    : (ws?.getExternalRelayOrigin?.() ? normalizeRelayOrigin(ws.getExternalRelayOrigin()) : null);
  const resolvedAccountUserId = resolvedExternalRelayOrigin
    ? undefined
    : (accountUserIdProp !== undefined ? accountUserIdProp : ws?.getExplicitAccountUserId?.());
  const scopeKey = `${resolvedExternalRelayOrigin ?? ''}\0${resolvedAccountUserId ?? ''}\0${serverId}\0${projectName}\0${sharedSessionName ?? ''}\0${sharedScope ? '1' : '0'}`;
  return (
    <CronManagerInner
      key={scopeKey}
      {...props}
      resolvedExternalRelayOrigin={resolvedExternalRelayOrigin}
      resolvedAccountUserId={resolvedAccountUserId}
    />
  );
}

function CronManagerInner({ serverId, projectName, sessions, subSessions = [], activeSession, onBack: _onBack, onViewDiscussion, onNavigateSession, servers = [], ws, resolvedExternalRelayOrigin, resolvedAccountUserId, sharedSessionName, sharedScope = false, readOnly = false, windowZIndex, onWindowFocus, portalSubPanels = false }: Props & {
  resolvedExternalRelayOrigin: string | null;
  resolvedAccountUserId: string | null | undefined;
}) {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const jobsGenRef = useRef(0);
  const execsGenRef = useRef(0);
  const historyGenRef = useRef(0);
  const subPanelZIndex = windowZIndex !== undefined
    ? windowZIndex + 1
    : portalSubPanels ? PINNED_CRON_SUBPANEL_Z_INDEX : undefined;
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAllServers, setShowAllServers] = useState(readCronShowAllPref);
  // Sub-panel state: 'form' for create/edit, 'history:jobId' for execution log
  const [subPanel, setSubPanel] = useState<string | null>(null);
  const [editingJob, setEditingJob] = useState<CronJob | null>(null);
  const [historyData, setHistoryData] = useState<Record<string, CronExecution[]>>({});
  // Tab: 'tasks' or 'executions'
  const [tab, setTab] = useState<'tasks' | 'executions'>('tasks');
  const [execMode, setExecMode] = useState<'latest' | 'all'>('latest');
  const [crossExecs, setCrossExecs] = useState<CrossJobExecution[] | null>(null);
  const [crossExecsLoading, setCrossExecsLoading] = useState(false);

  const serverNameMap = new Map(servers.map(s => [s.id, s.name]));
  const scopedUrl = useCallback((path: string) => {
    if (!sharedSessionName) return path;
    const join = path.includes('?') ? '&' : '?';
    return `${path}${join}sessionName=${encodeURIComponent(sharedSessionName)}`;
  }, [sharedSessionName]);
  const effectiveShowAllServers = !sharedScope && !sharedSessionName && showAllServers;
  const wholeServerSharedScope = sharedScope && !sharedSessionName;

  // Wrap onNavigateSession to close internal panels before navigating
  const handleNavigateSession = useMemo(() => {
    if (!onNavigateSession) return undefined;
    return (sessionName: string, quote?: string) => {
      setSubPanel(null);
      onNavigateSession(sessionName, quote);
    };
  }, [onNavigateSession]);

  const toggleShowAll = () => {
    setShowAllServers((prev) => {
      const v = !prev;
      localStorage.setItem(CRON_SHOW_ALL_STORAGE_KEY, v ? '1' : '');
      if (typeof window !== 'undefined') window.dispatchEvent(new Event(CRON_SCOPE_CHANGE_EVENT));
      return v;
    });
  };

  // ── Load jobs ──────────────────────────────────────────────────────────
  const loadJobs = useCallback(async (silent = false) => {
    const reqGen = ++jobsGenRef.current;
    try {
      const url = buildCronListUrl({
        serverId,
        projectName,
        sharedSessionName,
        sharedScope,
        showAllServers,
      }) ?? scopedUrl(
        effectiveShowAllServers || wholeServerSharedScope
          ? (effectiveShowAllServers ? '/api/cron?' : `/api/cron?serverId=${encodeURIComponent(serverId)}`)
          : `/api/cron?serverId=${encodeURIComponent(serverId)}&projectName=${encodeURIComponent(projectName)}`,
      );
      const res = await cronFetch<{ jobs: CronJob[] }>(url, undefined, resolvedExternalRelayOrigin, resolvedAccountUserId);
      if (!mountedRef.current || reqGen !== jobsGenRef.current) return;
      setJobs(res.jobs);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || reqGen !== jobsGenRef.current) return;
      // A background poll/focus refetch must not flash an error banner; only the
      // foreground (mount / explicit) load surfaces failures.
      if (!silent) setError(String(err));
    } finally {
      if (mountedRef.current && reqGen === jobsGenRef.current) setLoading(false);
    }
  }, [serverId, projectName, sharedSessionName, sharedScope, showAllServers, effectiveShowAllServers, wholeServerSharedScope, scopedUrl, resolvedExternalRelayOrigin, resolvedAccountUserId]);

  useEffect(() => { loadJobs(); }, [loadJobs]);

  // Real-time refresh: the server pushes a `resource.changed` (topic: cron)
  // whenever any cron is created/updated/deleted — including crons created
  // externally via MCP/agent — so the list updates instantly, no page reload.
  useResourceEvent(ws, RESOURCE_TOPICS.cron, () => { void loadJobs(true); });

  // Cheap event-driven fallback for a WS message missed during a reconnect:
  // refetch silently when the window regains focus/visibility. (Not polling.)
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadJobs(true);
    };
    const onVisibility = () => { if (document.visibilityState === 'visible') void loadJobs(true); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [loadJobs]);

  // ── Load cross-job executions ──────────────────────────────────────────
  const loadCrossExecs = useCallback(async () => {
    const reqGen = ++execsGenRef.current;
    setCrossExecsLoading(true);
    try {
      const q = effectiveShowAllServers ? `mode=${execMode}` : `mode=${execMode}&serverId=${encodeURIComponent(serverId)}`;
      const res = await cronFetch<{ executions: CrossJobExecution[] }>(
        scopedUrl(`/api/cron/executions?${q}`),
        undefined,
        resolvedExternalRelayOrigin,
        resolvedAccountUserId,
      );
      if (!mountedRef.current || reqGen !== execsGenRef.current) return;
      // Keep the browser compatible with an older server during rolling
      // deploys, and immediately repair legacy rows already stored in history.
      setCrossExecs(res.executions.map(normalizeExecution));
    } catch (err) {
      if (!mountedRef.current || reqGen !== execsGenRef.current) return;
      setError(String(err));
    } finally {
      if (mountedRef.current && reqGen === execsGenRef.current) setCrossExecsLoading(false);
    }
  }, [serverId, effectiveShowAllServers, execMode, scopedUrl, resolvedExternalRelayOrigin, resolvedAccountUserId]);

  useEffect(() => { if (tab === 'executions') loadCrossExecs(); }, [tab, loadCrossExecs]);

  // ── Actions ────────────────────────────────────────────────────────────
  const handlePauseResume = async (job: CronJob) => {
    const newStatus = job.status === CRON_STATUS.ACTIVE ? CRON_STATUS.PAUSED : CRON_STATUS.ACTIVE;
    try {
      await cronFetch(
        scopedUrl(`/api/cron/${job.id}/status`),
        { method: 'PATCH', body: JSON.stringify({ status: newStatus }) },
        resolvedExternalRelayOrigin,
        resolvedAccountUserId,
      );
      if (!mountedRef.current) return;
      await loadJobs();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(String(err));
    }
  };

  const handleDelete = async (job: CronJob) => {
    if (!canManageCronJob(job, serverId, projectName, {
      readOnly,
      allowCrossProjectOnCurrentServer: wholeServerSharedScope || effectiveShowAllServers,
    })) return;
    try {
      await cronFetch(
        scopedUrl(`/api/cron/${job.id}`),
        { method: 'DELETE' },
        resolvedExternalRelayOrigin,
        resolvedAccountUserId,
      );
      if (!mountedRef.current) return;
      setJobs(prev => prev.filter(j => j.id !== job.id));
    } catch (err) {
      if (!mountedRef.current) return;
      setError(String(err));
    }
  };

  const handleTriggerNow = async (job: CronJob) => {
    if (!canManageCronJob(job, serverId, projectName, {
      readOnly,
      allowCrossProjectOnCurrentServer: wholeServerSharedScope || effectiveShowAllServers,
    })) return;
    try {
      await cronFetch(
        scopedUrl(`/api/cron/${job.id}/trigger`),
        { method: 'POST' },
        resolvedExternalRelayOrigin,
        resolvedAccountUserId,
      );
      if (!mountedRef.current) return;
      await loadJobs();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(String(err));
    }
  };

  const handleEdit = (job: CronJob) => {
    setEditingJob(job);
    setSubPanel('form');
  };

  const handleFormDone = () => {
    if (!mountedRef.current) return;
    setSubPanel(null);
    setEditingJob(null);
    loadJobs();
  };

  const openHistory = async (jobId: string) => {
    setSubPanel(`history:${jobId}`);
    if (!historyData[jobId]) {
      const reqGen = ++historyGenRef.current;
      try {
        const res = await cronFetch<{ executions: CronExecution[] }>(
          scopedUrl(`/api/cron/${jobId}/executions?limit=20`),
          undefined,
          resolvedExternalRelayOrigin,
          resolvedAccountUserId,
        );
        if (!mountedRef.current || reqGen !== historyGenRef.current) return;
        setHistoryData(prev => ({ ...prev, [jobId]: res.executions.map(normalizeExecution) }));
      } catch { /* ignore */ }
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────
  const formProjectName = editingJob?.project_name ?? projectName;
  const formMainSessions = mainSessions(sessions, formProjectName);
  // Sub-sessions scoped to the active/editing project's main sessions
  const formMainNames = new Set(formMainSessions.map(s => s.name));
  const formScopedSubs = subSessions.filter(s => s.parentSession && formMainNames.has(s.parentSession));

  const historyJobId = subPanel?.startsWith('history:') ? subPanel.slice(8) : null;
  const historyJob = historyJobId ? jobs.find(j => j.id === historyJobId) : null;

  const displayTarget = (job: CronJob) => {
    if (job.target_session_name) {
      const sub = subSessions.find(s => s.sessionName === job.target_session_name);
      return sub?.label ? formatLabel(sub.label) : sub?.type || job.target_session_name.replace('deck_sub_', '');
    }
    return roleToDisplay(job.target_role, sessions, job.project_name);
  };

  return (
    <div class={tab === 'executions' ? 'cron-manager cron-manager--history' : 'cron-manager'}>
      {/* Toolbar: tabs + show-all toggle + add button */}
      <div class="cron-manager-toolbar">
        <div class="cron-segmented">
          <button type="button" onClick={() => setTab('tasks')}
            class={`cron-segmented-btn${tab === 'tasks' ? ' is-active' : ''}`}>
            {t('cron.title')}
          </button>
          <button type="button" onClick={() => setTab('executions')}
            class={`cron-segmented-btn${tab === 'executions' ? ' is-active' : ''}`}>
            {t('cron.history')}
          </button>
        </div>
        {!sharedScope && !sharedSessionName && (
          <label class="cron-scope-toggle">
            <input type="checkbox" checked={showAllServers} onChange={toggleShowAll} />
            <span>{t('cron.show_all_servers')}</span>
          </label>
        )}
        <div class="cron-toolbar-spacer" />
        {tab === 'executions' && (
          <div class="cron-segmented cron-segmented--compact">
            <button type="button" onClick={() => setExecMode('latest')}
              class={`cron-segmented-btn${execMode === 'latest' ? ' is-active' : ''}`}>
              {t('cron.exec_latest')}
            </button>
            <button type="button" onClick={() => setExecMode('all')}
              class={`cron-segmented-btn${execMode === 'all' ? ' is-active' : ''}`}>
              {t('cron.exec_all')}
            </button>
          </div>
        )}
        {tab === 'tasks' && !readOnly && (
          <button type="button" onClick={() => { setEditingJob(null); setSubPanel('form'); }}
            class="cron-create-btn"
            aria-label={t('cron.create')}
            title={t('cron.create')}>+</button>
        )}
      </div>

      {error && <div class="cron-error-banner">{error}</div>}

      {/* ── Executions tab ── */}
      {tab === 'executions' && (
        <CrossJobExecutionList
          subPanelZIndex={subPanelZIndex}
          onWindowFocus={onWindowFocus}
          executions={crossExecs}
          loading={crossExecsLoading}
          serverNameMap={serverNameMap}
          showAllServers={effectiveShowAllServers || wholeServerSharedScope}
          onViewDiscussion={onViewDiscussion}
          onNavigateSession={handleNavigateSession}
          t={t}
          portalSubPanels={portalSubPanels}
        />
      )}

      {/* ── Tasks tab ── */}
      {tab === 'tasks' && loading && (
        <div class="cron-execution-empty cron-execution-empty--loading">
          <span class="cron-execution-spinner" />
          {t('common.loading')}
        </div>
      )}

      {tab === 'tasks' && !loading && jobs.length === 0 && (
        <div class="cron-execution-empty">
          <span class="cron-execution-empty-icon">◇</span>
          {t('cron.no_tasks')}
        </div>
      )}

      {tab === 'tasks' && jobs.length > 0 && (
        <div class="cron-task-list">
          {jobs.map(job => {
            const action = parseAction(job.action);
            const isReadOnly = !canManageCronJob(job, serverId, projectName, {
              readOnly,
              allowCrossProjectOnCurrentServer: wholeServerSharedScope || effectiveShowAllServers,
            });
            const statusDisplay = jobStatusDisplay(job, t);
            const statusColor = statusDisplay.color;
            const policy = normalizeCronCompletionPolicy(job.completion_policy);
            return (
              <article key={job.id} class={`cron-task-card cron-task-card--${statusDisplay.variant}`}>
                <div class="cron-task-header">
                  <div class="cron-task-title-wrap">
                    <span class="cron-task-status-dot" style={{ background: statusColor, color: statusColor }} aria-hidden="true" />
                    <span class="cron-task-title" title={job.name}>{job.name}</span>
                  </div>
                  <div class="cron-task-badges">
                    {(effectiveShowAllServers || wholeServerSharedScope) && (
                      <span
                        class="cron-task-scope-chip"
                        title={effectiveShowAllServers
                          ? `${serverNameMap.get(job.server_id) ?? job.server_id.slice(0, 6)} / ${job.project_name}`
                          : job.project_name}
                      >
                        {effectiveShowAllServers
                          ? `${serverNameMap.get(job.server_id) ?? job.server_id.slice(0, 6)} / ${job.project_name}`
                          : job.project_name}
                      </span>
                    )}
                    {isReadOnly && (
                      <span title={t('cron.read_only_scope')} class="cron-task-readonly-pill">
                        {t('cron.read_only')}
                      </span>
                    )}
                    <span
                      class="cron-task-status-pill"
                      style={{ color: statusColor, borderColor: statusDisplay.borderColor, background: statusDisplay.background }}
                    >
                      {statusDisplay.label}
                    </span>
                  </div>
                </div>

                <div class="cron-task-meta">
                  <code class="cron-task-expr">{job.cron_expr}</code>
                  <span class="cron-task-target">→ {displayTarget(job)}</span>
                  <span class="cron-task-policy">
                    {t(`cron.completion_${policy}`)}
                  </span>
                  {action && action.type !== 'p2p' && action.onlyWhenIdle !== false && (
                    <span title={t('cron.send_only_when_idle_help')} class="cron-task-idle-pill">
                      {t('cron.only_when_idle_badge')}
                    </span>
                  )}
                  <CronCreatorChip info={job} t={t} />
                </div>

                {action?.type === 'p2p' && <div class="cron-task-action-summary">Team {action.mode}</div>}
                {action?.type === 'command' && <div class="cron-task-action-summary" title={action.command}>{action.command}</div>}
                {action?.type === 'send' && <div class="cron-task-action-summary" title={sendActionSummary(action, t)}>{sendActionSummary(action, t)}</div>}

                {isReadOnly && (
                  <div class="cron-task-readonly-note">
                    {t('cron.read_only_scope')}
                  </div>
                )}

                <div class="cron-task-actions">
                  {(job.status === CRON_STATUS.ACTIVE || job.status === CRON_STATUS.PAUSED) && (
                    <button type="button" disabled={isReadOnly} onClick={() => handlePauseResume(job)}
                      class="cron-btn cron-btn--secondary cron-btn--sm">
                      {job.status === CRON_STATUS.ACTIVE ? t('cron.pause') : t('cron.resume')}
                    </button>
                  )}
                  <ConfirmButton
                    resetKey={job.id}
                    disabled={isReadOnly}
                    className="cron-btn cron-btn--secondary cron-btn--icon"
                    confirmClassName="cron-btn cron-btn--secondary cron-btn--sm"
                    label={<><CronActionSvg kind="play" />▶</>}
                    confirmLabel={t('cron.confirm_trigger_short')}
                    title={t('cron.run_now')}
                    confirmTitle={t('cron.confirm_trigger')}
                    ariaLabel={t('cron.run_now')}
                    confirmAriaLabel={t('cron.confirm_trigger')}
                    onConfirm={() => { void handleTriggerNow(job); }}
                  />
                  <button type="button" disabled={isReadOnly} onClick={() => handleEdit(job)}
                    class="cron-btn cron-btn--secondary cron-btn--icon"
                    title={t('cron.edit')}
                    aria-label={t('cron.edit')}>
                    <CronActionSvg kind="edit" />✎
                  </button>
                  <ConfirmButton
                    resetKey={job.id}
                    disabled={isReadOnly}
                    className="cron-btn cron-btn--danger cron-btn--icon"
                    confirmClassName="cron-btn cron-btn--danger cron-btn--sm"
                    label={<><CronActionSvg kind="delete" />✕</>}
                    confirmLabel={t('cron.confirm_delete_short')}
                    title={t('cron.delete_task')}
                    confirmTitle={t('cron.confirm_delete')}
                    ariaLabel={t('cron.delete_task')}
                    confirmAriaLabel={t('cron.confirm_delete')}
                    onConfirm={() => { void handleDelete(job); }}
                  />
                  <button type="button" onClick={() => openHistory(job.id)}
                    class="cron-btn cron-btn--secondary cron-btn--sm cron-btn--history">
                    {t('cron.history')}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Sub-panel: Create/Edit form — FloatingPanel */}
      {subPanel === 'form' && placeCronSubPanel(
        <FloatingPanel
          id="cron-form"
          zIndex={subPanelZIndex}
          onFocus={onWindowFocus}
          title={editingJob ? t('cron.edit') : t('cron.create')}
          onClose={() => { setSubPanel(null); setEditingJob(null); }}
          defaultW={520} defaultH={620}
          className="cron-floating-panel cron-form-panel"
        >
          <div class="cron-form-scroll">
            <CronForm
              serverId={editingJob?.server_id ?? serverId}
              projectName={formProjectName}
              sessions={formMainSessions}
              subSessions={formScopedSubs}
              activeSession={activeSession}
              sharedSessionName={sharedSessionName}
              externalRelayOrigin={resolvedExternalRelayOrigin}
              accountUserId={resolvedAccountUserId}
              job={editingJob}
              onDone={handleFormDone}
              onCancel={() => { setSubPanel(null); setEditingJob(null); }}
            />
          </div>
        </FloatingPanel>
      , portalSubPanels)}

      {/* Sub-panel: Execution history — FloatingPanel */}
      {historyJobId && historyJob && placeCronSubPanel(
        <FloatingPanel
          id={`cron-history-${historyJobId}`}
          zIndex={subPanelZIndex}
          onFocus={onWindowFocus}
          title={`${t('cron.history')} · ${historyJob.name}`}
          onClose={() => setSubPanel(null)}
          defaultW={660} defaultH={580}
          className="cron-floating-panel"
        >
          <CronHistoryPanel
            subPanelZIndex={subPanelZIndex}
            onWindowFocus={onWindowFocus}
            executions={historyData[historyJobId] ?? null}
            job={historyJob}
            onViewDiscussion={onViewDiscussion}
            onNavigateSession={handleNavigateSession}
            t={t}
            portalSubPanels={portalSubPanels}
          />
        </FloatingPanel>
      , portalSubPanels)}
    </div>
  );
}

// ── Cross-Job Execution List ─────────────────────────────────────────────

function CrossJobExecutionList({ executions, loading, serverNameMap, showAllServers, onViewDiscussion, onNavigateSession, t, subPanelZIndex, onWindowFocus, portalSubPanels }: {
  executions: CrossJobExecution[] | null;
  loading: boolean;
  serverNameMap: Map<string, string>;
  showAllServers: boolean;
  onViewDiscussion?: (fileId: string) => void;
  onNavigateSession?: (sessionName: string, quote?: string) => void;
  t: (key: string) => string;
  subPanelZIndex?: number;
  onWindowFocus?: () => void;
  portalSubPanels: boolean;
}) {
  const [detailExec, setDetailExec] = useState<CrossJobExecution | null>(null);

  if (loading) return <div class="cron-execution-empty cron-execution-empty--loading"><span class="cron-execution-spinner" />{t('common.loading')}</div>;
  if (!executions || executions.length === 0) return <div class="cron-execution-empty"><span class="cron-execution-empty-icon">◇</span>{t('cron.no_history')}</div>;

  return (
    <div class="cron-execution-page">
      <div class="cron-execution-hero">
        <div class="cron-execution-hero-icon" aria-hidden="true">⌁</div>
        <div class="cron-execution-hero-copy">
          <strong>{t('cron.history')}</strong>
          <span>{t('cron.final_output_hint')}</span>
        </div>
        <span class="cron-execution-count"><b>{executions.length}</b> {t('cron.runs')}</span>
      </div>
      <div class="cron-execution-list">
        {executions.map((exec, index) => {
        const hasDetail = !!exec.detail && !exec.detail.startsWith('p2p:');
        const hasP2p = !!exec.detail?.startsWith('p2p:');
        const action = parseAction(exec.action);
        const actionSummary = executionActionSummary(action, t);

        return (
          <article key={exec.id}
            class={`cron-execution-card${hasDetail ? ' cron-execution-card--interactive' : ''}`}
            onClick={() => hasDetail && setDetailExec(exec)}
            onKeyDown={(event) => {
              if (hasDetail && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                setDetailExec(exec);
              }
            }}
            tabIndex={hasDetail ? 0 : undefined}
          >
            <div class="cron-execution-rail" aria-hidden="true">
              <span class="cron-execution-index">{String(index + 1).padStart(2, '0')}</span>
              <span class="cron-execution-dot" style={{ background: execStatusColor(exec.status, exec.receipt_state), boxShadow: `0 0 12px ${execStatusColor(exec.status, exec.receipt_state)}` }} />
              <span class="cron-execution-line" />
            </div>
            <div class="cron-execution-card-body">
              <div class="cron-execution-card-title-row">
                <span class="cron-execution-card-title">
                {exec.job_name}
                </span>
                <span class="cron-execution-status" style={execStatusPillStyle(exec.status, exec.receipt_state)}>
                {execStatusLabel(exec.status, t, exec.receipt_state)}
                </span>
              </div>
              <div class="cron-execution-meta">
                <span class="cron-execution-time">◷ {fmtTime(exec.created_at)}</span>
                {showAllServers && <span>◈ {serverNameMap.get(exec.server_id) ?? exec.server_id.slice(0, 6)} / {exec.project_name}</span>}
                <span>⌁ {exec.target_session_name ?? exec.target_role}</span>
                {action?.type === 'p2p' && <span>Team · {action.mode}</span>}
                <CronCreatorChip info={exec} t={t} />
              </div>
              {actionSummary && <div class="cron-execution-prompt-summary"><span>›</span>{actionSummary}</div>}
              {hasDetail && <div class="cron-execution-preview">{exec.detail!.slice(0, 240)}</div>}
              <div class="cron-execution-actions">
              {hasP2p && onViewDiscussion && (
                <button type="button" onClick={(e) => { e.stopPropagation(); onViewDiscussion(exec.detail!.slice(4)); }}
                  class="cron-execution-link">
                  {t('cron.view_discussion')}
                </button>
              )}
              {onNavigateSession && (exec.status === 'dispatched' || exec.status === 'manual_trigger') && (
                <button type="button" onClick={(e) => {
                  e.stopPropagation();
                  const session = resolveExecSession(exec);
                  onNavigateSession(session, hasDetail ? exec.detail!.slice(0, 500) : undefined);
                }}
                  class="cron-execution-link cron-execution-link--primary"
                  title={hasDetail ? t('cron.go_and_quote') : t('cron.go_to_session')}>
                  {t(hasDetail ? 'cron.go_and_quote' : 'cron.go_to_session')} →
                </button>
              )}
              {hasDetail && <span class="cron-execution-open-hint">{t('cron.view_output')} ↗</span>}
              </div>
            </div>
          </article>
        );
      })}
      </div>

      {/* Detail floating panel */}
      {detailExec && placeCronSubPanel(
        <FloatingPanel
          id={`exec-detail-${detailExec.id}`}
          zIndex={subPanelZIndex}
          onFocus={onWindowFocus}
          title={`${detailExec.job_name} · ${fmtTime(detailExec.created_at)}`}
          onClose={() => setDetailExec(null)}
          defaultW={960} defaultH={640}
          minW={300}
          className="cron-floating-panel cron-execution-detail-panel"
        >
          <ExecDetailView
            jobName={detailExec.job_name}
            exec={detailExec}
            targetSession={resolveExecSession(detailExec)}
            onNavigateSession={onNavigateSession ? () => onNavigateSession(resolveExecSession(detailExec), detailExec.detail?.slice(0, 500)) : undefined}
            t={t}
          />
        </FloatingPanel>
      , portalSubPanels)}
    </div>
  );
}

// ── Execution History Panel ──────────────────────────────────────────────

const execStatusColor = (status: string, receiptState?: string | null): string => {
  if (status === 'dispatched') {
    if (receiptState === 'awaiting_receipt' || receiptState === 'accepted') return 'var(--light-info, #38bdf8)';
    return 'var(--light-success, #4ade80)';
  }
  if (status === 'manual_trigger') return 'var(--light-info, #60a5fa)';
  if (status === 'awaiting_retry' || status === 'pending_dispatch' || status === 'dispatching' || status === 'sending') {
    return 'var(--light-info, #38bdf8)';
  }
  if (status === 'error') return 'var(--light-danger, #f87171)';
  if (status === CRON_EXECUTION_STATUS_SKIPPED_OK) return 'var(--light-text-muted, #94a3b8)';
  return 'var(--light-warn, #fbbf24)';
};

const execStatusRawHex = (status: string, receiptState?: string | null): string => {
  if (status === 'dispatched') {
    if (receiptState === 'awaiting_receipt' || receiptState === 'accepted') return '#38bdf8';
    return '#4ade80';
  }
  if (status === 'manual_trigger') return '#60a5fa';
  if (status === 'awaiting_retry' || status === 'pending_dispatch' || status === 'dispatching' || status === 'sending') {
    return '#38bdf8';
  }
  if (status === 'error') return '#f87171';
  if (status === CRON_EXECUTION_STATUS_SKIPPED_OK) return '#94a3b8';
  return '#fbbf24';
};

const execStatusPillStyle = (status: string, receiptState?: string | null): { color: string; borderColor: string; background: string } => {
  const color = execStatusColor(status, receiptState);
  const rawHex = execStatusRawHex(status, receiptState);
  return { color, borderColor: `${rawHex}55`, background: `${rawHex}12` };
};

function CronHistoryPanel({ executions, job, onViewDiscussion, onNavigateSession, t, subPanelZIndex, onWindowFocus, portalSubPanels }: {
  executions: CronExecution[] | null;
  job: CronJob;
  onViewDiscussion?: (fileId: string) => void;
  onNavigateSession?: (sessionName: string, quote?: string) => void;
  t: (key: string) => string;
  subPanelZIndex?: number;
  onWindowFocus?: () => void;
  portalSubPanels: boolean;
}) {
  const jobSessionName = job.target_session_name ?? `deck_${job.project_name}_${job.target_role}`;
  const [detailExec, setDetailExec] = useState<CronExecution | null>(null);
  const action = parseAction(job.action);

  const creatorLabel = resolveCronCreatorLabel(job);

  return (
    <div class="cron-history-panel">
      {/* Job summary header */}
      <div class="cron-history-summary">
        <div class="cron-history-summary-grid">
          <span><small>{t('cron.schedule')}</small><code>{job.cron_expr}</code></span>
          <span><small>{t('cron.target')}</small><b>{job.target_session_name ?? job.target_role}</b></span>
          {creatorLabel && (
            <span>
              <small>{t('cron.creator')}</small>
              <CronCreatorChip info={job} t={t} showPrefix={false} className="cron-creator-chip--inline" />
            </span>
          )}
          {job.next_run_at && <span><small>{t('cron.next_run')}</small><b>{fmtTime(job.next_run_at)}</b></span>}
        </div>
        {executionActionSummary(action, t) && (
          <div class="cron-execution-prompt-summary cron-history-prompt-summary">
            <span>›</span>{executionActionSummary(action, t)}
          </div>
        )}
      </div>

      {/* Execution list */}
      {!executions && <div class="cron-execution-empty cron-execution-empty--loading"><span class="cron-execution-spinner" />{t('common.loading')}</div>}
      {executions?.length === 0 && <div class="cron-execution-empty"><span class="cron-execution-empty-icon">◇</span>{t('cron.no_history')}</div>}
      <div class="cron-history-list">
      {executions?.map((exec, index) => {
        const hasDetail = !!exec.detail && !exec.detail.startsWith('p2p:');
        const hasP2p = !!exec.detail?.startsWith('p2p:');

        return (
          <article key={exec.id}
            class={`cron-execution-card cron-execution-card--compact${hasDetail ? ' cron-execution-card--interactive' : ''}`}
            onClick={() => hasDetail && setDetailExec(exec)}
            onKeyDown={(event) => {
              if (hasDetail && (event.key === 'Enter' || event.key === ' ')) {
                event.preventDefault();
                setDetailExec(exec);
              }
            }}
            tabIndex={hasDetail ? 0 : undefined}
          >
            <div class="cron-execution-rail" aria-hidden="true">
              <span class="cron-execution-index">{String(index + 1).padStart(2, '0')}</span>
              <span class="cron-execution-dot" style={{ background: execStatusColor(exec.status, exec.receipt_state), boxShadow: `0 0 12px ${execStatusColor(exec.status, exec.receipt_state)}` }} />
              <span class="cron-execution-line" />
            </div>
            <div class="cron-execution-card-body">
              <div class="cron-execution-card-title-row">
                <span class="cron-execution-time">◷ {fmtTime(exec.created_at)}</span>
                <span class="cron-execution-status" style={execStatusPillStyle(exec.status, exec.receipt_state)}>
                {execStatusLabel(exec.status, t, exec.receipt_state)}
                </span>
              </div>
              {hasDetail && <div class="cron-execution-preview">{exec.detail!.slice(0, 240)}</div>}
              <div class="cron-execution-actions">
              {hasP2p && onViewDiscussion && (
                <button type="button" onClick={(e) => { e.stopPropagation(); onViewDiscussion(exec.detail!.slice(4)); }}
                  class="cron-execution-link">
                  {t('cron.view_discussion')}
                </button>
              )}
              {onNavigateSession && (exec.status === 'dispatched' || exec.status === 'manual_trigger') && (
                <button type="button" onClick={(e) => {
                  e.stopPropagation();
                  onNavigateSession(jobSessionName, hasDetail ? exec.detail!.slice(0, 500) : undefined);
                }}
                  class="cron-execution-link cron-execution-link--primary"
                  title={hasDetail ? t('cron.go_and_quote') : t('cron.go_to_session')}>
                  {t(hasDetail ? 'cron.go_and_quote' : 'cron.go_to_session')} →
                </button>
              )}
              {hasDetail && <span class="cron-execution-open-hint">{t('cron.view_output')} ↗</span>}
              </div>
            </div>
          </article>
        );
      })}
      </div>

      {/* Detail floating panel */}
      {detailExec && placeCronSubPanel(
        <FloatingPanel
          id={`exec-detail-${detailExec.id}`}
          zIndex={subPanelZIndex}
          onFocus={onWindowFocus}
          title={`${job.name} · ${fmtTime(detailExec.created_at)}`}
          onClose={() => setDetailExec(null)}
          defaultW={960} defaultH={640}
          minW={300}
          className="cron-floating-panel cron-execution-detail-panel"
        >
          <ExecDetailView
            jobName={job.name}
            exec={detailExec}
            targetSession={jobSessionName}
            creatorName={job.creator_name}
            creatorUserId={job.creator_user_id}
            creatorIsShared={job.creator_is_shared}
            onNavigateSession={onNavigateSession ? () => onNavigateSession(jobSessionName, detailExec.detail?.slice(0, 500)) : undefined}
            t={t}
          />
        </FloatingPanel>
      , portalSubPanels)}
    </div>
  );
}

// ── Execution Detail View (FloatingPanel content, renders markdown) ──────

export function ExecDetailView({
  jobName,
  exec,
  targetSession,
  creatorName,
  creatorUserId,
  creatorIsShared,
  onNavigateSession,
  t,
}: {
  jobName?: string;
  exec: {
    id?: string;
    status: string;
    receipt_state?: string | null;
    detail: string | null;
    created_at: number;
    action?: any;
    target_role?: string | null;
    target_session_name?: string | null;
    creator_user_id?: string | null;
    creator_name?: string | null;
    creator_is_shared?: boolean | null;
  };
  targetSession?: string;
  creatorName?: string | null;
  creatorUserId?: string | null;
  creatorIsShared?: boolean | null;
  onNavigateSession?: () => void;
  t: (key: string) => string;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const [canExpand, setCanExpand] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const effectiveCreator: CronCreatorInfo = {
    creator_name: creatorName ?? exec.creator_name,
    creator_user_id: creatorUserId ?? exec.creator_user_id,
    creator_is_shared: creatorIsShared ?? exec.creator_is_shared,
  };

  useEffect(() => {
    setIsExpanded(false);
    setCopiedOutput(false);
  }, [exec.id, exec.created_at]);

  const lineCount = useMemo(() => {
    if (!exec.detail) return 0;
    return exec.detail.split('\n').length;
  }, [exec.detail]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !exec.detail) {
      setCanExpand(false);
      return;
    }

    const checkOverflow = () => {
      const target = bodyRef.current;
      if (!target) return;

      // In jsdom without layout engine, clientHeight and scrollHeight are 0
      const isZeroLayout = target.scrollHeight === 0 && target.clientHeight === 0;
      if (isZeroLayout) {
        setCanExpand(lineCount > 5);
        return;
      }

      const style = window.getComputedStyle(target);
      const fontSize = parseFloat(style.fontSize) || 13;
      // 5 lines max height defined in CSS: calc(5 * 1.65em + 24px)
      const collapsedMaxHeight = 5 * 1.65 * fontSize + 24;

      // In collapsed mode, check if scrollHeight overflows visible clientHeight.
      // In expanded mode, check if scrollHeight still overflows collapsedMaxHeight.
      const threshold = isExpanded ? (collapsedMaxHeight + 1) : (target.clientHeight + 1);
      const overflows = target.scrollHeight > threshold;

      setCanExpand(overflows);

      // If container resized wider such that content naturally fits in <= 5 lines, reset expanded
      if (!overflows && isExpanded) {
        setIsExpanded(false);
      }
    };

    checkOverflow();
    const rafId = requestAnimationFrame(checkOverflow);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        checkOverflow();
      });
      observer.observe(el);
    } else {
      window.addEventListener('resize', checkOverflow);
    }

    return () => {
      cancelAnimationFrame(rafId);
      if (observer) {
        observer.disconnect();
      } else {
        window.removeEventListener('resize', checkOverflow);
      }
    };
  }, [exec.detail, exec.id, exec.created_at, isExpanded, lineCount]);

  return (
    <div class="cron-execution-detail">
      <div class="cron-execution-detail-header">
        <div class="cron-execution-detail-title-row">
          <span class="cron-execution-detail-job-name" title={jobName || t('cron.title')}>
            <span class="cron-execution-hero-icon" style={{ fontSize: '13px', width: '20px', height: '20px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>⌁</span>
            {jobName || t('cron.title')}
          </span>
          <span class="cron-execution-status" style={execStatusPillStyle(exec.status, exec.receipt_state)}>
            <span class="cron-execution-status-dot" style={{ background: execStatusColor(exec.status, exec.receipt_state) }} />
            {execStatusLabel(exec.status, t, exec.receipt_state)}
          </span>
        </div>
        <div class="cron-execution-detail-toolbar">
          <span class="cron-execution-time">◷ {fmtTime(exec.created_at)}</span>
          {targetSession && (
            <span class="cron-execution-target-badge" title={`${t('cron.target_session')}: ${targetSession}`}>
              🎯 {targetSession}
            </span>
          )}
          <CronCreatorChip info={effectiveCreator} t={t} />
          {onNavigateSession && exec.detail && (
            <button type="button" onClick={onNavigateSession}
              class="cron-execution-detail-action">
              {t('cron.go_and_quote')} →
            </button>
          )}
        </div>
      </div>
      {exec.detail ? (
        <section class={`cron-execution-output ${isExpanded ? 'cron-execution-output--expanded' : 'cron-execution-output--collapsed'}`}>
          <div class="cron-execution-output-heading">
            <span class="cron-execution-output-pulse" />
            <span>{t('cron.final_output')}</span>
            <small>
              {exec.detail.length.toLocaleString()} {t('cron.characters')}
              {lineCount > 1 ? ` · ${lineCount} ${t('cron.lines_count')}` : ''}
            </small>
            <button
              type="button"
              class="cron-execution-copy-btn"
              onClick={() => {
                if (!exec.detail) return;
                void navigator.clipboard?.writeText(exec.detail);
                setCopiedOutput(true);
                window.setTimeout(() => setCopiedOutput(false), 1500);
              }}
            >
              {copiedOutput ? t('cron.copied') : t('cron.copy_output')}
            </button>
          </div>
          <div
            ref={bodyRef}
            class="cron-execution-output-body chat-markdown"
            data-testid="cron-execution-output-body"
            data-expanded={isExpanded ? 'true' : 'false'}
            data-overflows={canExpand ? 'true' : 'false'}
          >
            <ChatMarkdown text={exec.detail} />
          </div>
          {canExpand && (
            <div class="cron-execution-expand-bar">
              <button
                type="button"
                class="cron-execution-expand-btn"
                onClick={() => {
                  const next = !isExpanded;
                  setIsExpanded(next);
                  if (!next && bodyRef.current) {
                    bodyRef.current.scrollTop = 0;
                  }
                }}
                aria-expanded={isExpanded}
              >
                <span class="cron-execution-expand-icon">{isExpanded ? '▴' : '▾'}</span>
                <span class="cron-execution-expand-text">
                  {isExpanded ? t('cron.collapse_view') : t('cron.expand_view')}
                </span>
                <span class="cron-execution-expand-hint">
                  ({isExpanded ? t('cron.max_15_lines') : t('cron.default_5_lines')})
                </span>
              </button>
            </div>
          )}
        </section>
      ) : (
        <div class="cron-execution-empty"><span class="cron-execution-empty-icon">◇</span>{t('cron.no_detail')}</div>
      )}
    </div>
  );
}

// ── Auto-resizing Textarea (Default 5 lines, max 15 lines) ─────────────────

export function AutoResizeTextarea({
  value,
  onInput,
  placeholder,
  required,
  style,
  className,
  ...props
}: {
  value: string;
  onInput: (e: any) => void;
  placeholder?: string;
  required?: boolean;
  style?: Record<string, any>;
  className?: string;
  [key: string]: any;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useEffect(() => {
    adjustHeight();
  }, [value, adjustHeight]);

  return (
    <textarea
      ref={textareaRef}
      className={`cron-auto-textarea ${className || ''}`}
      style={style}
      value={value}
      onInput={(e) => {
        adjustHeight();
        onInput(e);
      }}
      placeholder={placeholder}
      required={required}
      {...props}
    />
  );
}

// ── Cron Schedule Picker ─────────────────────────────────────────────────

const MINUTE_OPTS = ['0', '5', '10', '15', '20', '30', '45', '*/5', '*/10', '*/15', '*/30'];
const HOUR_OPTS = ['*', ...Array.from({ length: 24 }, (_, i) => String(i))];
const DOM_OPTS = ['*', ...Array.from({ length: 31 }, (_, i) => String(i + 1))];
const MONTH_OPTS = ['*', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'];
const DOW_OPTS = [
  { value: '*', label: 'Any' },
  { value: '1-5', label: 'Weekdays' },
  { value: '0,6', label: 'Weekends' },
  { value: '1', label: 'Mon' }, { value: '2', label: 'Tue' },
  { value: '3', label: 'Wed' }, { value: '4', label: 'Thu' },
  { value: '5', label: 'Fri' }, { value: '6', label: 'Sat' }, { value: '0', label: 'Sun' },
];

/** Check if all 5 fields can be represented by the picker dropdowns. */
function isPickerCompatible(expr: string): boolean {
  const p = parseCronParts(expr);
  if (!p) return false;
  const dowValues = DOW_OPTS.map(w => w.value);
  return MINUTE_OPTS.includes(p.minute)
    && HOUR_OPTS.includes(p.hour)
    && DOM_OPTS.includes(p.dom)
    && MONTH_OPTS.includes(p.month)
    && dowValues.includes(p.dow);
}

const PRESETS = [
  { label: 'Every 5 min', value: '*/5 * * * *' },
  { label: 'Every 30 min', value: '*/30 * * * *' },
  { label: 'Hourly', value: '0 * * * *' },
  { label: 'Daily 9am', value: '0 9 * * *' },
  { label: 'Weekdays 9am', value: '0 9 * * 1-5' },
  { label: 'Weekly Mon 9am', value: '0 9 * * 1' },
];

function parseCronParts(expr: string): { minute: string; hour: string; dom: string; month: string; dow: string } | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  return { minute: parts[0], hour: parts[1], dom: parts[2], month: parts[3], dow: parts[4] };
}

interface CronPickerProps {
  value: string;
  onChange: (v: string) => void;
  t: (key: string) => string;
}

function CronSchedulePicker({ value, onChange, t }: CronPickerProps) {
  const [mode, setMode] = useState<'picker' | 'advanced'>(() =>
    isPickerCompatible(value) ? 'picker' : 'advanced',
  );

  const parts = parseCronParts(value) ?? { minute: '0', hour: '9', dom: '*', month: '*', dow: '*' };

  const update = (field: string, val: string) => {
    const p = { ...parts, [field]: val };
    onChange(`${p.minute} ${p.hour} ${p.dom} ${p.month} ${p.dow}`);
  };

  /** Build options list, injecting the current value if it's not in the standard list. */
  const withCurrent = (opts: string[], current: string) =>
    opts.includes(current) ? opts : [...opts, current];

  const minuteLabel = (m: string) => m.startsWith('*/') ? m : (m === '0' ? ':00' : `:${m.padStart(2, '0')}`);
  const hourLabel = (h: string) => h === '*' ? t('cron.every_hour') : `${h.padStart(2, '0')}:00`;

  const dowValues = DOW_OPTS.map(w => w.value);
  const currentDowInList = dowValues.includes(parts.dow);

  return (
    <div class="cron-picker">
      {/* Mode toggle + presets */}
      <div class="cron-picker-toolbar">
        <button type="button" onClick={() => setMode(m => m === 'picker' ? 'advanced' : 'picker')}
          class="cron-picker-mode-btn">
          {mode === 'picker' ? t('cron.mode_advanced') : t('cron.mode_picker')}
        </button>
        {mode === 'picker' && (
          <div class="cron-preset-row">
            {PRESETS.map(p => (
              <button key={p.value} type="button" onClick={() => onChange(p.value)}
                class={`cron-preset-btn${value === p.value ? ' is-selected' : ''}`}>
                {p.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {mode === 'advanced' ? (
        <>
          <input class="cron-input cron-input--mono" value={value} onInput={e => onChange((e.target as HTMLInputElement).value)} placeholder="0 9 * * 1-5" required />
          <div class="cron-field-help">
            {t('cron.advanced_help')}
          </div>
        </>
      ) : (
        <div class="cron-picker-grid">
          {/* Minute */}
          <div class="cron-picker-col">
            <div class="cron-picker-col-label">{t('cron.field_minute')}</div>
            <select class="cron-select cron-select--compact" value={parts.minute} onChange={e => update('minute', (e.target as HTMLSelectElement).value)}>
              {withCurrent(MINUTE_OPTS, parts.minute).map(m => <option key={m} value={m}>{minuteLabel(m)}</option>)}
            </select>
          </div>
          {/* Hour */}
          <div class="cron-picker-col">
            <div class="cron-picker-col-label">{t('cron.field_hour')}</div>
            <select class="cron-select cron-select--compact" value={parts.hour} onChange={e => update('hour', (e.target as HTMLSelectElement).value)}>
              {withCurrent(HOUR_OPTS, parts.hour).map(h => <option key={h} value={h}>{hourLabel(h)}</option>)}
            </select>
          </div>
          {/* Day of month */}
          <div class="cron-picker-col">
            <div class="cron-picker-col-label">{t('cron.field_day')}</div>
            <select class="cron-select cron-select--compact" value={parts.dom} onChange={e => update('dom', (e.target as HTMLSelectElement).value)}>
              {withCurrent(DOM_OPTS, parts.dom).map(d => <option key={d} value={d}>{d === '*' ? t('cron.any') : d}</option>)}
            </select>
          </div>
          {/* Month */}
          <div class="cron-picker-col">
            <div class="cron-picker-col-label">{t('cron.field_month')}</div>
            <select class="cron-select cron-select--compact" value={parts.month} onChange={e => update('month', (e.target as HTMLSelectElement).value)}>
              {withCurrent(MONTH_OPTS, parts.month).map(m => <option key={m} value={m}>{m === '*' ? t('cron.any') : m}</option>)}
            </select>
          </div>
          {/* Day of week */}
          <div class="cron-picker-col cron-picker-col--wide">
            <div class="cron-picker-col-label">{t('cron.field_weekday')}</div>
            <select class="cron-select cron-select--compact" value={parts.dow} onChange={e => update('dow', (e.target as HTMLSelectElement).value)}>
              {DOW_OPTS.map(w => <option key={w.value} value={w.value}>{w.label}</option>)}
              {!currentDowInList && <option value={parts.dow}>{parts.dow}</option>}
            </select>
          </div>
        </div>
      )}

      {/* Preview: show the raw expression */}
      {mode === 'picker' && (
        <div class="cron-picker-preview">
          <code>{value || '—'}</code>
        </div>
      )}
    </div>
  );
}

// ── Create/Edit Form ─────────────────────────────────────────────────────

interface CronFormProps {
  serverId: string;
  projectName: string;
  sessions: SessionInfo[];
  subSessions?: SubSessionSlim[];
  activeSession?: string | null;
  sharedSessionName?: string;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  job: CronJob | null; // null = create, non-null = edit
  onDone: () => void;
  onCancel: () => void;
}

const CRON_COMMAND_INLINE_CHAR_LIMIT = 5000;

function formatMsAsSeconds(ms: number): string {
  return String(ms / 1000);
}

function parseSecondsInputToMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const sec = Number(trimmed);
  return Number.isFinite(sec) ? Math.round(sec * 1000) : Number.NaN;
}

function CronForm({ serverId, projectName, sessions, subSessions = [], activeSession, sharedSessionName, externalRelayOrigin, accountUserId, job, onDone, onCancel }: CronFormProps) {
  const { t } = useTranslation();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isEdit = !!job;
  const existingAction = job ? parseAction(job.action) : null;
  const hasExistingP2pAction = existingAction?.type === 'p2p';

  const [name, setName] = useState(job?.name ?? '');
  const [cronExpr, setCronExpr] = useState(job?.cron_expr ?? '');
  const activeSubSession = !job && activeSession
    ? subSessions.find((session) => session.sessionName === activeSession)
    : undefined;
  const activeMainSession = !job && activeSession
    ? sessions.find((session) => session.name === activeSession)
    : undefined;
  const [targetRole, setTargetRole] = useState(job?.target_role ?? activeMainSession?.role ?? 'brain');
  const [targetSessionName, setTargetSessionName] = useState<string | null>(job?.target_session_name ?? activeSubSession?.sessionName ?? null);
  const [actionType] = useState<'command' | 'p2p' | 'send'>(
    hasExistingP2pAction || existingAction?.type === 'send' ? existingAction.type : 'command',
  );
  const [command, setCommand] = useState(existingAction?.type === 'command' ? existingAction.command : '');
  const [p2pTopic, setP2pTopic] = useState(existingAction?.type === 'p2p' ? existingAction.topic : '');
  const [p2pMode, setP2pMode] = useState(existingAction?.type === 'p2p' ? existingAction.mode : 'discuss');
  const [p2pParticipants, setP2pParticipants] = useState<string[]>(() => {
    if (existingAction?.type !== 'p2p') return [];
    const fromLegacy = existingAction.participants ?? [];
    const fromEntries = (existingAction.participantEntries ?? []).map(e => e.value);
    return [...new Set([...fromLegacy, ...fromEntries])];
  });
  const [p2pRounds, setP2pRounds] = useState(existingAction?.type === 'p2p' ? (existingAction.rounds ?? 1) : 1);
  const [sendTarget, setSendTarget] = useState(existingAction?.type === 'send' ? existingAction.target : '');
  const [sendMessage, setSendMessage] = useState(existingAction?.type === 'send' ? existingAction.message : '');
  const [sendReply, setSendReply] = useState(existingAction?.type === 'send' ? existingAction.reply === true : false);
  const [sendBroadcast, setSendBroadcast] = useState(existingAction?.type === 'send' ? existingAction.broadcast === true : false);
  const [onlyWhenIdle, setOnlyWhenIdle] = useState<boolean>(() => {
    if (existingAction && existingAction.type !== 'p2p' && existingAction.onlyWhenIdle !== undefined) {
      return existingAction.onlyWhenIdle;
    }
    return true;
  });
  const existingPreCheck = existingAction?.type === 'command' ? existingAction.preCheck : undefined;
  const [preCheckEnabled, setPreCheckEnabled] = useState<boolean>(() => Boolean(existingPreCheck));
  const [preCheckScript, setPreCheckScript] = useState<string>(() => existingPreCheck?.script ?? '');
  const [preCheckCwd, setPreCheckCwd] = useState<string>(() => existingPreCheck?.cwd ?? '');
  const [preCheckTimeoutSec, setPreCheckTimeoutSec] = useState<string>(() => formatMsAsSeconds(existingPreCheck?.timeoutMs ?? CRON_PRECHECK_DEFAULTS.TIMEOUT_MS));
  const [preCheckNonZeroExit, setPreCheckNonZeroExit] = useState<boolean>(() => existingPreCheck?.triggerOn.nonZeroExit ?? true);
  const [preCheckTimeout, setPreCheckTimeout] = useState<boolean>(() => existingPreCheck?.triggerOn.timeout ?? true);
  const [preCheckNonEmptyOutput, setPreCheckNonEmptyOutput] = useState<boolean>(() => existingPreCheck?.triggerOn.nonEmptyOutput ?? false);
  const [preCheckExitCodesText, setPreCheckExitCodesText] = useState<string>(() => existingPreCheck?.triggerOn.exitCodes?.join(', ') ?? '');
  const [preCheckOutputContainsText, setPreCheckOutputContainsText] = useState<string>(() => existingPreCheck?.triggerOn.outputContains?.join(', ') ?? '');
  const [preCheckOutputRegex, setPreCheckOutputRegex] = useState<string>(() => existingPreCheck?.triggerOn.outputRegex ?? '');
  const [preCheckAsyncCallback, setPreCheckAsyncCallback] = useState<boolean>(() => existingPreCheck?.asyncCallback === true);
  const [preCheckCallbackTimeoutSec, setPreCheckCallbackTimeoutSec] = useState<string>(() => formatMsAsSeconds(existingPreCheck?.callbackTimeoutMs ?? CRON_PRECHECK_DEFAULTS.CALLBACK_TIMEOUT_MS));
  const [expiresAt, setExpiresAt] = useState(formatDateTimeLocalInput(job?.expires_at));
  const [completionPolicy, setCompletionPolicy] = useState<CronCompletionPolicy>(
    normalizeCronCompletionPolicy(job?.completion_policy),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const commandCharCount = Array.from(command).length;
  const commandTooLong = actionType === 'command' && commandCharCount > CRON_COMMAND_INLINE_CHAR_LIMIT;

  // Target selection: role:xxx for main sessions, sub:xxx for sub-sessions
  const targetValue = targetSessionName ? `sub:${targetSessionName}` : `role:${targetRole}`;
  const handleTargetChange = (val: string) => {
    if (val.startsWith('sub:')) {
      setTargetSessionName(val.slice(4));
      setTargetRole('brain'); // keep a default role for backward compat
    } else {
      setTargetSessionName(null);
      setTargetRole(val.slice(5)); // strip 'role:' prefix
    }
  };

  // Build participant entries: discriminated format for API
  const buildParticipantEntries = () => {
    return p2pParticipants.map(id => {
      if (id.startsWith('deck_sub_')) return { type: 'session' as const, value: id };
      return { type: 'role' as const, value: id };
    });
  };

  const resetPreCheckState = () => {
    setPreCheckScript('');
    setPreCheckCwd('');
    setPreCheckTimeoutSec(formatMsAsSeconds(CRON_PRECHECK_DEFAULTS.TIMEOUT_MS));
    setPreCheckNonZeroExit(true);
    setPreCheckTimeout(true);
    setPreCheckNonEmptyOutput(false);
    setPreCheckExitCodesText('');
    setPreCheckOutputContainsText('');
    setPreCheckOutputRegex('');
    setPreCheckAsyncCallback(false);
    setPreCheckCallbackTimeoutSec(formatMsAsSeconds(CRON_PRECHECK_DEFAULTS.CALLBACK_TIMEOUT_MS));
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (commandTooLong) {
      setError(`Command is too long (${commandCharCount}/${CRON_COMMAND_INLINE_CHAR_LIMIT}). Write the prompt to a file and reference it directly with @/path/to/file.`);
      return;
    }
    let validatedPreCheck: CronScriptPreCheck | undefined;
    if (actionType === 'command' && !sharedSessionName && preCheckEnabled) {
      const parsedTimeoutMs = parseSecondsInputToMs(preCheckTimeoutSec);
      const parsedCallbackTimeoutMs = preCheckAsyncCallback
        ? parseSecondsInputToMs(preCheckCallbackTimeoutSec)
        : undefined;
      const exitCodeTokens = preCheckExitCodesText
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const parsedExitCodes = exitCodeTokens.map((s) => Number(s));
      if (parsedExitCodes.some((n) => !Number.isInteger(n) || n < -255 || n > 255)) {
        setError(t('cron.precheck_invalid_exit_codes'));
        return;
      }
      const parsedContains = preCheckOutputContainsText
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      const candidate = {
        script: preCheckScript,
        ...(preCheckCwd.trim() ? { cwd: preCheckCwd.trim() } : {}),
        ...(parsedTimeoutMs !== undefined ? { timeoutMs: parsedTimeoutMs } : {}),
        ...(preCheckAsyncCallback ? { asyncCallback: true } : {}),
        ...(parsedCallbackTimeoutMs !== undefined ? { callbackTimeoutMs: parsedCallbackTimeoutMs } : {}),
        triggerOn: {
          nonZeroExit: preCheckNonZeroExit,
          timeout: preCheckTimeout,
          nonEmptyOutput: preCheckNonEmptyOutput,
          ...(parsedExitCodes.length > 0 ? { exitCodes: parsedExitCodes } : {}),
          ...(parsedContains.length > 0 ? { outputContains: parsedContains } : {}),
          ...(preCheckOutputRegex.trim() ? { outputRegex: preCheckOutputRegex } : {}),
        },
      };
      const checked = validateCronScriptPreCheck(candidate);
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      validatedPreCheck = checked.value;
    }
    setSaving(true);
    setError(null);

    const entries = buildParticipantEntries();
    const hasSessionEntries = entries.some(e => e.type === 'session');

    const action: CronAction = actionType === 'command'
      ? {
        type: 'command',
        command,
        onlyWhenIdle,
        ...(validatedPreCheck ? { preCheck: validatedPreCheck } : {}),
        ...(
          completionPolicy === CRON_COMPLETION_POLICY.UNTIL_COMPLETE
          || (existingAction?.type === 'command' && existingAction.selfManaged)
            ? { selfManaged: true }
            : {}
        ),
        ...(existingAction?.type === 'command' && existingAction.managedTargetOnly === true
          ? { managedTargetOnly: true }
          : {}),
        // cronControl is server-authored authority bound to this schedule.
        // Editing user-visible fields must not silently strip the v2
        // registration from an existing self-managed task.
        ...(existingAction?.type === 'command' && existingAction.cronControl
          ? { cronControl: existingAction.cronControl }
          : {}),
      }
      : actionType === 'send'
        ? {
          type: 'send',
          target: sendTarget.trim(),
          message: sendMessage,
          onlyWhenIdle,
          ...(sendReply ? { reply: true } : {}),
          ...(sendBroadcast ? { broadcast: true } : {}),
          ...(existingAction?.type === 'send' && existingAction.idempotencyKey ? { idempotencyKey: existingAction.idempotencyKey } : {}),
          ...(existingAction?.type === 'send' && existingAction.sourceSessionName ? { sourceSessionName: existingAction.sourceSessionName } : {}),
          ...(existingAction?.type === 'send' && existingAction.sourceProjectName ? { sourceProjectName: existingAction.sourceProjectName } : {}),
          ...(existingAction?.type === 'send' && existingAction.sourceServerId ? { sourceServerId: existingAction.sourceServerId } : {}),
        }
        : {
          type: 'p2p', topic: p2pTopic, mode: p2pMode, rounds: p2pRounds,
          // When any session entries exist, use only participantEntries (avoids duplication).
          // Legacy participants field only for pure-role jobs (backward compat).
          ...(hasSessionEntries
            ? { participantEntries: entries }
            : { participants: entries.map(e => e.value) }),
        };

    const payload = {
      name,
      cronExpr,
      serverId,
      projectName,
      targetRole,
      targetSessionName: targetSessionName ?? null,
      action,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      expiresAt: expiresAt ? new Date(expiresAt).getTime() : null,
      completionPolicy,
    };

    try {
      const sharedQuery = sharedSessionName ? `?sessionName=${encodeURIComponent(sharedSessionName)}` : '';
      if (isEdit) {
        await cronFetch(`/api/cron/${job.id}${sharedQuery}`, { method: 'PUT', body: JSON.stringify(payload) }, externalRelayOrigin, accountUserId);
      } else {
        await cronFetch(`/api/cron${sharedQuery}`, { method: 'POST', body: JSON.stringify(payload) }, externalRelayOrigin, accountUserId);
      }
      if (!mountedRef.current) return;
      onDone();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('cron_interval_too_short')) {
        setError(t('cron.interval_too_short'));
      } else if (msg.includes('invalid_cron_expression')) {
        setError(t('cron.invalid_cron'));
      } else {
        setError(msg);
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const p2pModes = BUILT_IN_MODES.map(m => m.key);
  const sendTargetOptions = useMemo(() => [
    ...sessions.map(s => ({ value: s.name, label: `${sessionDisplayLabel(s)} (${agentBadge(s.agentType)})` })),
    ...subSessions.map(s => ({ value: s.sessionName, label: `${s.label ? formatLabel(s.label) : s.type} (${agentBadge(s.type)})` })),
  ], [sessions, subSessions]);
  // All sessions except the selected target — include both main sessions and sub-sessions
  const otherMainSessions = sessions.filter(s => targetSessionName ? true : s.role !== targetRole);
  const otherSubSessions = subSessions.filter(s => s.sessionName !== targetSessionName);

  return (
    <div class="cron-form-card">
      <div class="cron-form-header">
        <h3 class="cron-form-title">
          <span class="cron-form-title-accent" aria-hidden="true">⌁</span>
          <span>{isEdit ? t('cron.edit') : t('cron.create')}</span>
        </h3>
        {isEdit && job && (
          <CronCreatorChip info={job} t={t} labelKey="cron.last_modified_by" className="cron-form-provenance" />
        )}
      </div>

      <form onSubmit={handleSubmit}>
        <label class="cron-field-label">{t('cron.name')}</label>
        <input class="cron-input" value={name} onInput={e => setName((e.target as HTMLInputElement).value)} placeholder={t('cron.name_placeholder')} required />

        <label class="cron-field-label">{t('cron.schedule')}</label>
        <CronSchedulePicker value={cronExpr} onChange={setCronExpr} t={t} />

        <label class="cron-field-label">{t('cron.target')}</label>
        <select class="cron-select" value={targetValue} onChange={e => handleTargetChange((e.target as HTMLSelectElement).value)}>
          {sessions.length === 0 && subSessions.length === 0 && <option value="role:brain">brain</option>}
          {sessions.map(s => (
            <option key={s.name} value={`role:${s.role}`}>
              {sessionDisplayLabel(s)} ({agentBadge(s.agentType)})
            </option>
          ))}
          {!sessions.some(s => s.role === 'brain') && (
            <option value="role:brain">brain</option>
          )}
          {!sessions.some(s => s.role === 'w1') && (
            <option value="role:w1">w1</option>
          )}
          {targetRole && targetRole !== 'brain' && targetRole !== 'w1' && !sessions.some(s => s.role === targetRole) && !targetSessionName && (
            <option value={`role:${targetRole}`}>{targetRole}</option>
          )}
          {subSessions.length > 0 && <option disabled>──────────</option>}
          {subSessions.map(s => (
            <option key={s.sessionName} value={`sub:${s.sessionName}`}>
              {s.label ? formatLabel(s.label) : s.type} ({agentBadge(s.type)})
            </option>
          ))}
          {targetSessionName && !subSessions.some(s => s.sessionName === targetSessionName) && (
            <option value={`sub:${targetSessionName}`}>{targetSessionName}</option>
          )}
        </select>

        <label class="cron-field-label">{t('cron.completion_policy')}</label>
        <select
          class="cron-select"
          value={completionPolicy}
          onInput={e => setCompletionPolicy((e.target as HTMLSelectElement).value as CronCompletionPolicy)}
        >
          <option value={CRON_COMPLETION_POLICY.RECURRING}>{t('cron.completion_recurring')}</option>
          <option value={CRON_COMPLETION_POLICY.UNTIL_COMPLETE}>{t('cron.completion_until_complete')}</option>
        </select>
        <div class="cron-field-help">
          {t(`cron.completion_${completionPolicy}_help`)}
        </div>

        {(hasExistingP2pAction || existingAction?.type === 'send') && (
          <div class="cron-legacy-note">
          {hasExistingP2pAction ? (
            <label class="cron-checkbox-row cron-checkbox-row--disabled">
              <input type="radio" name="actionType" checked={actionType === 'p2p'} disabled />
              <span>{t('cron.action_p2p')}</span>
            </label>
          ) : (
            <span class="cron-legacy-send">{t('cron.legacy_send')}</span>
          )}
          </div>
        )}

        {actionType === 'command' && (
          <>
            <label class="cron-field-label">{t('cron.send_message')}</label>
            <AutoResizeTextarea
              value={command}
              onInput={(e: any) => {
                setCommand(e.target.value);
                setError((prev) => prev?.startsWith('Command is too long') ? null : prev);
              }}
              placeholder={t('cron.send_message_placeholder')}
              required
            />
            <div class={`cron-char-counter${commandTooLong ? ' is-over' : ''}`}>
              {commandCharCount}/{CRON_COMMAND_INLINE_CHAR_LIMIT}
              {commandTooLong
                ? ' · Too long for inline entry. Write it to a file and reference it with @/path/to/file.'
                : ''}
            </div>

            {!sharedSessionName && (
              <div>
                <label class="cron-checkbox-row cron-checkbox-row--spaced">
                  <input
                    type="checkbox"
                    checked={preCheckEnabled}
                    onChange={e => {
                      const next = (e.target as HTMLInputElement).checked;
                      setPreCheckEnabled(next);
                      if (!next) resetPreCheckState();
                    }}
                  />
                  <span>{t('cron.precheck_enable')}</span>
                  <span class="cron-checkbox-help">({t('cron.precheck_enable_help')})</span>
                </label>

                {preCheckEnabled && (
                  <div class="cron-legacy-note">
                    <label class="cron-field-label">{t('cron.precheck_script')}</label>
                    <AutoResizeTextarea
                      value={preCheckScript}
                      onInput={(e: any) => setPreCheckScript(e.target.value)}
                      placeholder={t('cron.precheck_script_placeholder')}
                      required
                    />

                    <div class="cron-form-two-col">
                      <div>
                        <label class="cron-field-label">{t('cron.precheck_cwd')}</label>
                        <input
                          class="cron-input"
                          value={preCheckCwd}
                          onInput={e => setPreCheckCwd((e.target as HTMLInputElement).value)}
                          placeholder={t('cron.precheck_cwd_placeholder')}
                        />
                      </div>
                      <div>
                        <label class="cron-field-label">{t('cron.precheck_timeout_sec')}</label>
                        <input
                          type="number"
                          min={CRON_PRECHECK_DEFAULTS.MIN_TIMEOUT_MS / 1000}
                          max={CRON_PRECHECK_DEFAULTS.MAX_TIMEOUT_MS / 1000}
                          step="any"
                          class="cron-input"
                          value={preCheckTimeoutSec}
                          onInput={e => setPreCheckTimeoutSec((e.target as HTMLInputElement).value)}
                        />
                      </div>
                    </div>

                    <label class="cron-field-label">{t('cron.precheck_triggers')}</label>
                    <div class="cron-participants-grid">
                      <label class="cron-checkbox-row">
                        <input
                          type="checkbox"
                          checked={preCheckNonZeroExit}
                          onChange={e => setPreCheckNonZeroExit((e.target as HTMLInputElement).checked)}
                        />
                        <span>{t('cron.precheck_trigger_nonzero')}</span>
                      </label>
                      <label class="cron-checkbox-row">
                        <input
                          type="checkbox"
                          checked={preCheckTimeout}
                          onChange={e => setPreCheckTimeout((e.target as HTMLInputElement).checked)}
                        />
                        <span>{t('cron.precheck_trigger_timeout')}</span>
                      </label>
                      <label class="cron-checkbox-row">
                        <input
                          type="checkbox"
                          checked={preCheckNonEmptyOutput}
                          onChange={e => setPreCheckNonEmptyOutput((e.target as HTMLInputElement).checked)}
                        />
                        <span>{t('cron.precheck_trigger_nonempty')}</span>
                      </label>
                    </div>

                    <div class="cron-form-two-col">
                      <div>
                        <label class="cron-field-label">{t('cron.precheck_exit_codes')}</label>
                        <input
                          class="cron-input"
                          value={preCheckExitCodesText}
                          onInput={e => setPreCheckExitCodesText((e.target as HTMLInputElement).value)}
                          placeholder={t('cron.precheck_exit_codes_placeholder')}
                        />
                      </div>
                      <div>
                        <label class="cron-field-label">{t('cron.precheck_output_contains')}</label>
                        <input
                          class="cron-input"
                          value={preCheckOutputContainsText}
                          onInput={e => setPreCheckOutputContainsText((e.target as HTMLInputElement).value)}
                          placeholder={t('cron.precheck_output_contains_placeholder')}
                        />
                      </div>
                    </div>

                    <label class="cron-field-label">{t('cron.precheck_output_regex')}</label>
                    <input
                      class="cron-input"
                      value={preCheckOutputRegex}
                      onInput={e => setPreCheckOutputRegex((e.target as HTMLInputElement).value)}
                      placeholder={t('cron.precheck_output_regex_placeholder')}
                    />

                    <label class="cron-checkbox-row cron-checkbox-row--spaced">
                      <input
                        type="checkbox"
                        checked={preCheckAsyncCallback}
                        onChange={e => setPreCheckAsyncCallback((e.target as HTMLInputElement).checked)}
                      />
                      <span>{t('cron.precheck_async_callback')}</span>
                    </label>
                    {preCheckAsyncCallback && (
                      <>
                        <label class="cron-field-label">{t('cron.precheck_callback_timeout_sec')}</label>
                        <input
                          type="number"
                          min={CRON_PRECHECK_DEFAULTS.MIN_CALLBACK_TIMEOUT_MS / 1000}
                          max={CRON_PRECHECK_DEFAULTS.MAX_CALLBACK_TIMEOUT_MS / 1000}
                          step="any"
                          class="cron-input"
                          value={preCheckCallbackTimeoutSec}
                          onInput={e => setPreCheckCallbackTimeoutSec((e.target as HTMLInputElement).value)}
                        />
                        <div class="cron-field-help">{t('cron.precheck_async_callback_help')}</div>
                      </>
                    )}

                    <div class="cron-field-help">{t('cron.precheck_placeholders_help')}</div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {actionType === 'p2p' && (
          <>
            <label class="cron-field-label">{t('cron.p2p_topic')}</label>
            <AutoResizeTextarea
              value={p2pTopic}
              onInput={(e: any) => setP2pTopic(e.target.value)}
              placeholder={t('cron.p2p_topic_placeholder')}
              required
            />

            <div class="cron-form-two-col">
              <div>
                <label class="cron-field-label">{t('cron.p2p_mode')}</label>
                <select class="cron-select" value={p2pMode} onChange={e => setP2pMode((e.target as HTMLSelectElement).value)}>
                  {p2pModes.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label class="cron-field-label">{t('cron.p2p_rounds')}</label>
                <input type="number" min={1} max={6} class="cron-input" value={p2pRounds} onInput={e => setP2pRounds(parseInt((e.target as HTMLInputElement).value) || 1)} />
              </div>
            </div>

            <label class="cron-field-label">{t('cron.p2p_participants')}</label>
            <div class="cron-participants-grid">
              {otherMainSessions.map(s => (
                <label key={s.name} class="cron-checkbox-row">
                  <input
                    type="checkbox"
                    checked={p2pParticipants.includes(s.role)}
                    onChange={() => setP2pParticipants(prev => prev.includes(s.role) ? prev.filter(x => x !== s.role) : [...prev, s.role])}
                  />
                  <span>{sessionDisplayLabel(s)}</span>
                  <span class="cron-participant-badge">({agentBadge(s.agentType)})</span>
                </label>
              ))}
              {otherSubSessions.map(s => (
                <label key={s.sessionName} class="cron-checkbox-row">
                  <input
                    type="checkbox"
                    checked={p2pParticipants.includes(s.sessionName)}
                    onChange={() => setP2pParticipants(prev => prev.includes(s.sessionName) ? prev.filter(x => x !== s.sessionName) : [...prev, s.sessionName])}
                  />
                  <span>{s.label ? formatLabel(s.label) : s.type}</span>
                  <span class="cron-participant-badge">({agentBadge(s.type)})</span>
                </label>
              ))}
              {otherMainSessions.length === 0 && otherSubSessions.length === 0 && <span class="cron-field-empty">{t('cron.no_participants')}</span>}
            </div>
          </>
        )}

        {actionType === 'send' && (
          <>
            <label class="cron-field-label">{t('cron.send_target')}</label>
            <input
              class="cron-input"
              style={{ opacity: sendBroadcast ? '0.55' : '1' }}
              value={sendTarget}
              onInput={e => setSendTarget((e.target as HTMLInputElement).value)}
              placeholder={t('cron.send_target_placeholder')}
              list="cron-send-target-options"
              required={!sendBroadcast}
              disabled={sendBroadcast}
            />
            <datalist id="cron-send-target-options">
              {sendTargetOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </datalist>

            <label class="cron-checkbox-row">
              <input
                type="checkbox"
                checked={sendBroadcast}
                onChange={e => setSendBroadcast((e.target as HTMLInputElement).checked)}
              />
              <span>{t('cron.send_broadcast')}</span>
            </label>

            <label class="cron-field-label">{t('cron.send_message')}</label>
            <AutoResizeTextarea
              value={sendMessage}
              onInput={(e: any) => setSendMessage(e.target.value)}
              placeholder={t('cron.send_message_placeholder')}
              required
            />

            <label class="cron-checkbox-row">
              <input
                type="checkbox"
                checked={sendReply}
                onChange={e => setSendReply((e.target as HTMLInputElement).checked)}
              />
              <span>{t('cron.send_reply')}</span>
            </label>
          </>
        )}

        {actionType !== 'p2p' && (
          <label class="cron-checkbox-row cron-checkbox-row--spaced">
            <input
              type="checkbox"
              checked={onlyWhenIdle}
              onChange={e => setOnlyWhenIdle((e.target as HTMLInputElement).checked)}
            />
            <span>{t('cron.send_only_when_idle')}</span>
            <span class="cron-checkbox-help">({t('cron.send_only_when_idle_help')})</span>
          </label>
        )}

        <label class="cron-field-label">{t('cron.expires_at')}</label>
        <input
          type="datetime-local"
          class="cron-input"
          value={expiresAt}
          onInput={e => setExpiresAt((e.target as HTMLInputElement).value)}
        />
        <div class="cron-field-help">{t('cron.expires_never')}</div>

        {error && <div class="cron-error-banner">{error}</div>}

        <div class="cron-form-actions">
          <button type="button" onClick={onCancel} class="cron-btn cron-btn--secondary">{t('cron.cancel')}</button>
          <button type="submit" disabled={saving} class="cron-btn cron-btn--primary">
            {saving ? t('common.loading') : t('cron.save')}
          </button>
        </div>
      </form>
    </div>
  );
}
