import { normalizeTaskPairEventVerb, taskPairEventAction } from '../task-pair-event-action.js';
import {
  buildTaskPairProgression,
  type TaskPairMergedEventEntry,
  type TaskPairProgressionStep,
} from '../task-pair-progression.js';
import { isTaskPairChecklistCounts, type TaskPairChecklistCounts } from '@shared/task-pair-checklist.js';
import { resolveTaskPairMergedReworkCount } from '../task-pair-rework.js';
import { formatTaskPairBriefSourceVersion, TaskPairBrief } from './TaskPairBrief.js';
import { TaskPairEventDecisions } from './TaskPairEventDecisions.js';
import {
  redactTaskPairInternalTaskIds,
  taskPairDisplayTitle,
  taskPairResolveDisplaySessionLabel,
} from '@shared/task-pair-display.js';
import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { isHoverPreviewSuppressed, onHoverPreviewSuppressed } from '../hover-preview-gate.js';
import { isMobileLayout, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { AUDIT_SEVERITY_LEVELS } from '@shared/audit-convergence.js';
import {
  isTaskPairAggregateId,
  TASK_PAIR_BRAIN_NOTICE_STATUSES,
  TASK_PAIR_NOTICE_VERB,
  TASK_PAIR_STATUSES,
  TASK_PAIR_WORKSPACE_EVENT_VERB,
  type TaskPairEventPayload,
  type TaskPairStatus,
} from '@shared/task-pair.js';
import { normalizeTaskPairAuditDetails, parseTaskPairAuditDetails } from '@shared/task-pair-notification.js';
import { ProAiSummaryBadge } from './ProBadge.js';
import { useNativeProUnlocked } from '../hooks/useNativeProUnlocked.js';
import { isNativeProTaskSummarySupported } from '../pro-extension.js';
import {
  buildTaskProEventChipArgs,
  resolveTaskProSummaryLocale,
  scheduleTaskEventChipPrewarm,
  useTaskProSummaryText,
} from '../task-pro-summary.js';

type SessionModelEntry = { name: string; label?: string | null; activeModel?: string | null; requestedModel?: string | null; effort?: string | null };

const HOVER_PREVIEW_OPEN_DELAY_MS = 180;
const HOVER_PREVIEW_CLOSE_DELAY_MS = 140;
let hoverPreviewSequence = 0;

function isStatus(value: unknown): value is TaskPairStatus {
  return typeof value === 'string' && (TASK_PAIR_STATUSES as readonly string[]).includes(value);
}

// Diagnostic text is still a display surface; protocol IDs and role runtime
// metadata remain in the event, not in the rendered payload dump.
const DISPLAY_OMITTED_KEYS = new Set(['taskId', 'topLevelTaskId', 'pairTaskId', 'executorModel', 'auditorModel', 'executorThinking', 'auditorThinking']);

const SENSITIVE_KEY_RE = /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|password|secret|authorization|cookie|credential)/iu;

/** Redact credentials and private home-directory components before audit text
 * reaches the browser. Notices and payloads are daemon-authored but can carry
 * command output, paths, or credentials from a real workspace. */
function safeDetailText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/((?:["']?(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|password|secret|authorization|cookie|credential)["']?\s*[:=]\s*))(?:["']?)[^\s,;}"']+/giu, '$1•••')
    .replace(/((?:authorization)\s+bearer\s+)[^\s,;}]+/giu, '$1•••')
    .replace(/\/(?:Users|home)\/[^/\s]+/gu, '/<user-home>')
    .replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s]+/gu, '<user-home>');
}

/** Strip raw internal `tsk_...` IDs before rendering visible notice text. */
function safeNoticeText(value: unknown): string {
  return redactTaskPairInternalTaskIds(safeDetailText(value));
}

function safePayloadValue(value: unknown, key?: string): unknown {
  if (key && SENSITIVE_KEY_RE.test(key)) return '•••';
  if (typeof value === 'string') {
    const cleaned = safeDetailText(value);
    return key === 'brief' || key === 'title' ? redactTaskPairInternalTaskIds(cleaned) : cleaned;
  }
  if (Array.isArray(value)) return value.map((entry) => safePayloadValue(entry));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([entryKey]) => !DISPLAY_OMITTED_KEYS.has(entryKey))
      .map(([entryKey, entryValue]) => [entryKey, safePayloadValue(entryValue, entryKey)]));
  }
  return value;
}

export type { TaskPairMergedEventEntry };

function formatClockTime(timestamp: number | undefined, language?: string): string {
  return typeof timestamp === 'number' && Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat(language || undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp))
    : '';
}

function resolveStatusMeta(
  t: (key: string, opts?: Record<string, unknown>) => string,
  itemPayload: Record<string, unknown>,
) {
  const itemEvent = itemPayload as Partial<TaskPairEventPayload>;
  const itemVerb = normalizeTaskPairEventVerb(itemEvent.verb);
  // A notice that states no lifecycle shows a neutral badge, never a guessed status.
  const label = isStatus(itemEvent.toStatus)
    ? t(`taskPair.status.${itemEvent.toStatus}`)
    : itemVerb === TASK_PAIR_NOTICE_VERB
      ? t('taskPair.card_notice_status')
      : t('taskPair.card_unknown_status');
  const badgeClass = isStatus(itemEvent.toStatus) ? itemEvent.toStatus : 'unknown';
  return { label, badgeClass, itemVerb, itemEvent };
}

function buildEventSummarySnippet(
  t: (key: string, opts?: Record<string, unknown>) => string,
  itemPayload: Record<string, unknown>,
): string {
  const itemEvent = itemPayload as Partial<TaskPairEventPayload>;
  const truncate = (text: string) => (text.length > 220 ? `${text.slice(0, 219)}…` : text);
  const notice = typeof itemPayload.noticeText === 'string' ? safeNoticeText(itemPayload.noticeText).trim() : '';
  if (notice) return truncate(notice);
  const blocked = typeof itemEvent.blockedNote === 'string' ? safeNoticeText(itemEvent.blockedNote).trim() : '';
  if (blocked) return truncate(blocked);
  const details = normalizeTaskPairAuditDetails(itemEvent);
  const rawSummary = details?.summary ?? details?.reason ?? details?.validation ?? details?.nextStep ?? details?.findings?.[0]?.summary;
  const summary = rawSummary ? safeNoticeText(rawSummary).trim() : '';
  if (summary) return truncate(summary);
  if (itemEvent.toStatus === 'cancelled' && typeof itemEvent.cancelReason === 'string' && itemEvent.cancelReason.trim()) {
    return truncate(t('taskPair.card_cancel_reason', { value: safeNoticeText(itemEvent.cancelReason.trim()) }));
  }
  return '';
}

/** Compact chat chip for one task-pair marker event (or merged task lifecycle card). */
export function TaskPairEventChip({
  eventId,
  payload,
  timestamp,
  sessions,
  mergedEvents,
  serverId,
}: {
  eventId: string;
  payload: Record<string, unknown>;
  timestamp?: number;
  sessions?: readonly SessionModelEntry[];
  mergedEvents?: readonly TaskPairMergedEventEntry[];
  serverId?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [payloadOpen, setPayloadOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(isMobileLayout);
  const [inViewport, setInViewport] = useState(() => typeof IntersectionObserver !== 'function');
  const [docHidden, setDocHidden] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  const [activeSplitTaskId, setActiveSplitTaskId] = useState<string | null>(() => {
    return (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId ?? null;
  });
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      setActiveSplitTaskId(detail?.activeTaskId ?? null);
    };
    window.addEventListener('deck:pair-split-state', handler);
    return () => window.removeEventListener('deck:pair-split-state', handler);
  }, []);
  useEffect(() => {
    const onChange = () => setIsMobile(isMobileLayout());
    onChange();
    return subscribeDeviceLayoutChange(onChange);
  }, []);
  const [hoverPreviewAnchor, setHoverPreviewAnchor] = useState<DOMRect | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const keyboardPreviewRef = useRef(false);
  const focusPreviewRef = useRef(false);
  const hoverOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverPreviewIdRef = useRef<string | null>(null);
  if (hoverPreviewIdRef.current === null) hoverPreviewIdRef.current = `task-pair-hover-preview-${++hoverPreviewSequence}`;
  const hoverPreviewId = hoverPreviewIdRef.current;
  const proUnlocked = useNativeProUnlocked();
  const event = payload as Partial<TaskPairEventPayload>;
  const taskId = typeof event.taskId === 'string' ? event.taskId : '—';
  const isAggregate = event.aggregate === true || isTaskPairAggregateId(taskId);
  const canOpenSplit = !isMobile
    && !isAggregate
    && typeof event.executor === 'string' && !!event.executor && event.executor !== 'none'
    && typeof event.auditor === 'string' && !!event.auditor && event.auditor !== 'none'
    && activeSplitTaskId !== String(taskId);
  const writer = typeof event.writer === 'string' ? event.writer.trim() : '';
  const isCancelledEvent = event.toStatus === 'cancelled';
  const cancelActor = typeof event.cancelActor === 'string' && event.cancelActor.trim()
    ? event.cancelActor.trim()
    : event.cancelProvenanceTrusted ? writer : '';
  const cancelSource = typeof event.cancelSource === 'string' && event.cancelSource.trim()
    ? event.cancelSource.trim()
    : event.cancelProvenanceTrusted && typeof event.source === 'string' ? event.source : '';
  const cancelReason = typeof event.cancelReason === 'string' && event.cancelReason.trim()
    ? event.cancelReason.trim()
    : t('taskPair.card_cancel_reason_unknown');
  const normalizedVerb = normalizeTaskPairEventVerb(event.verb);
  const action = taskPairEventAction(t, event);
  const verb = action?.label;
  const { label: status, badgeClass: statusBadgeClass } = resolveStatusMeta(t, payload);
  const mergedList: readonly TaskPairMergedEventEntry[] = mergedEvents && mergedEvents.length > 0
    ? mergedEvents
    : [{ eventId, payload, ts: timestamp }];
  let resolvedBrief: string | undefined;
  let resolvedBriefRevision: string | undefined;
  let resolvedChecklist: TaskPairChecklistCounts | undefined;
  for (let i = mergedList.length - 1; i >= 0; i -= 1) {
    const entryPayload = mergedList[i]!.payload as Partial<TaskPairEventPayload> & Record<string, unknown>;
    if (!resolvedChecklist && isTaskPairChecklistCounts(entryPayload.checklist)) {
      resolvedChecklist = entryPayload.checklist;
    }
    if (resolvedBrief === undefined && resolvedBriefRevision === undefined) {
      const entryBrief = typeof entryPayload.brief === 'string' && entryPayload.brief.trim() ? entryPayload.brief : undefined;
      const entryRev = typeof entryPayload.briefRevision === 'string' && entryPayload.briefRevision ? entryPayload.briefRevision : undefined;
      if (entryBrief || entryRev) {
        resolvedBrief = entryBrief;
        resolvedBriefRevision = entryRev;
      }
    }
    if (resolvedChecklist && (resolvedBrief !== undefined || resolvedBriefRevision !== undefined)) break;
  }
  if (!resolvedChecklist && isTaskPairChecklistCounts(event.checklist)) {
    resolvedChecklist = event.checklist;
  }
  if (resolvedBrief === undefined && resolvedBriefRevision === undefined) {
    const fallbackBrief = (event as Record<string, unknown>).brief;
    if (typeof fallbackBrief === 'string' && fallbackBrief.trim()) resolvedBrief = fallbackBrief;
    if (typeof event.briefRevision === 'string' && event.briefRevision) resolvedBriefRevision = event.briefRevision;
  }
  const mergedCount = mergedList.length;
  const latestMergedEntry = mergedList[mergedCount - 1];
  const latestMergedPayload = (latestMergedEntry?.payload ?? payload) as Partial<TaskPairEventPayload>;
  const briefSourceVersion = formatTaskPairBriefSourceVersion({
    ts: latestMergedEntry?.ts ?? timestamp,
    toStatus: latestMergedPayload.toStatus ?? event.toStatus,
    round: latestMergedPayload.round ?? event.round,
  });
  const reworkCount = isAggregate ? 0 : resolveTaskPairMergedReworkCount(mergedList);
  const reworkBadgeLabel = t('taskPair.panel_rework_badge_label', { count: reworkCount });
  const progression = buildTaskPairProgression(mergedList, t);
  const renderStepBadges = (step: TaskPairProgressionStep, fallbackLabel = step.label) => {
    if (step.p0Count === undefined && step.p0Delta === undefined) return fallbackLabel;
    const p0Aria = step.p0Count !== undefined ? t('taskPair.progression_p0_aria', { count: step.p0Count }) : '';
    let deltaNode = null;
    if (step.p0Delta !== undefined) {
      const tone = step.p0Delta < 0 ? 'improved' : step.p0Delta > 0 ? 'worsened' : 'unchanged';
      const deltaOpts = step.p0Delta === 0 ? undefined : { count: Math.abs(step.p0Delta) };
      const deltaText = t(`taskPair.progression_delta_${tone}`, deltaOpts);
      const deltaAria = t(`taskPair.progression_delta_${tone}_aria`, deltaOpts);
      deltaNode = (
        <span class={`task-pair-progression-delta is-${tone}`} title={deltaAria} aria-label={deltaAria}>
          {deltaText}
        </span>
      );
    }
    return (
      <>
        <span class="task-pair-progression-step-label">{fallbackLabel}</span>
        {step.p0Count !== undefined && (
          <span class="task-pair-progression-p0" title={p0Aria} aria-label={p0Aria}>
            {t('taskPair.progression_p0', { count: step.p0Count })}
          </span>
        )}
        {deltaNode}
      </>
    );
  };
  const hasRoleMetadata = (typeof event.executor === 'string' && event.executor.length > 0)
    || (typeof event.auditor === 'string' && event.auditor.length > 0);
  const showRoles = !isAggregate && (normalizedVerb !== TASK_PAIR_NOTICE_VERB || hasRoleMetadata);
  const isGenericNoticeStatus = !isStatus(event.toStatus) && normalizedVerb === TASK_PAIR_NOTICE_VERB;
  const showDistinctOverviewVerb = Boolean(verb && verb !== status && !isGenericNoticeStatus);
  const counts = event.severityCounts
    ? AUDIT_SEVERITY_LEVELS
      .filter((level) => (event.severityCounts?.[level] ?? 0) > 0)
      .map((level) => t('taskPair.severity', { level, count: event.severityCounts?.[level] }))
      .join(' · ')
    : '';
  const held = event.verdictJudgement === 'inconsistent' || event.verdictJudgement === 'missing_severity';
  const verdict = typeof event.verdictJudgement === 'string' ? event.verdictJudgement : '';
  const title = isAggregate
    ? t('taskPair.card_aggregate_title')
    : taskPairDisplayTitle(event.title, taskId, resolvedBrief ?? (event as Record<string, unknown>).brief) ?? t('taskPair.card_untitled');
  const shouldFormatPayload = expanded && payloadOpen;
  const payloadJson = useMemo(() => {
    if (!shouldFormatPayload) return '{}';
    const displayPayload = {
      ...payload,
      title,
      executorLabel: typeof event.executor === 'string' ? taskPairResolveDisplaySessionLabel(event.executor, event.executorLabel, sessions?.find((entry) => entry.name === event.executor)) : undefined,
      auditorLabel: typeof event.auditor === 'string' ? taskPairResolveDisplaySessionLabel(event.auditor, event.auditorLabel, sessions?.find((entry) => entry.name === event.auditor)) : undefined,
    };
    const payloadForDetails = typeof timestamp === 'number' && Number.isFinite(timestamp)
      ? { ...displayPayload, _eventTimestamp: new Date(timestamp).toISOString() }
      : displayPayload;
    return JSON.stringify(safePayloadValue(payloadForDetails), null, 2) ?? '{}';
  }, [shouldFormatPayload, payload, title, event.executor, event.executorLabel, event.auditor, event.auditorLabel, sessions, timestamp]);
  const eventTime = formatClockTime(timestamp, i18n?.language);
  // Only a daemon that records Brain notices sends this; its absence shows nothing.
  const brainNotice = event.brainNotice;
  const brainNoticeShown = !!brainNotice
    && (TASK_PAIR_BRAIN_NOTICE_STATUSES as readonly unknown[]).includes(brainNotice.status)
    && typeof brainNotice.at === 'number' && Number.isFinite(brainNotice.at);
  const brainNoticeText = brainNoticeShown
    ? t(`taskPair.brain_notice_${brainNotice!.status}`, {
      time: formatClockTime(brainNotice!.at, i18n?.language),
    })
    : '';
  const noticeText = typeof (event as Record<string, unknown>).noticeText === 'string'
    ? (event as Record<string, unknown>).noticeText as string
    : '';
  const fromEvent = normalizeTaskPairAuditDetails(event);
  const fromNotice = parseTaskPairAuditDetails(noticeText);
  const parsedAuditDetails = fromEvent && fromNotice ? {
    findings: fromEvent.findings?.length ? fromEvent.findings : fromNotice.findings,
    summary: fromEvent.summary ?? fromNotice.summary,
    validation: fromEvent.validation ?? fromNotice.validation,
    reason: fromEvent.reason ?? fromNotice.reason,
    nextStep: fromEvent.nextStep ?? fromNotice.nextStep,
  } : (fromEvent ?? fromNotice);
  const blockedNote = typeof event.blockedNote === 'string' ? event.blockedNote.trim() : '';
  const auditDetails = parsedAuditDetails || blockedNote
    ? {
      ...(parsedAuditDetails ?? {}),
      ...(!parsedAuditDetails?.reason && blockedNote ? { reason: blockedNote } : {}),
    }
    : undefined;
  const findings = auditDetails?.findings ?? [];
  const hasAuditDetails = Boolean(auditDetails && Object.values(auditDetails).some((value) => Array.isArray(value) ? value.length > 0 : Boolean(value)));
  const blockingLevels = Array.isArray(event.blocking) && event.blocking.length > 0
    ? event.blocking
    : ['P0', 'P1'] as const;
  const noBlockingFindings = (event.toStatus === 'passed' || event.toStatus === 'done')
    && findings.length === 0
    && (event.severityCounts ? blockingLevels.every((level) => (event.severityCounts?.[level] ?? 0) === 0) : true);
  const rawPreviewNotice = safeNoticeText(noticeText);
  const previewNoticeText = rawPreviewNotice.slice(0, 320);
  const rawOverviewNotice = writer === 'daemon' && (normalizedVerb === 'DISPATCH' || normalizedVerb === 'QUEUE')
    ? safeDetailText(auditDetails?.reason)
    : rawPreviewNotice;
  const overviewNoticeText = rawOverviewNotice.slice(0, 320);
  const proLocale = resolveTaskProSummaryLocale(i18n?.language, i18n?.resolvedLanguage);
  const chipSummaryArgs = proUnlocked && !isAggregate
    ? buildTaskProEventChipArgs({
        taskId,
        title,
        status: typeof event.toStatus === 'string' ? event.toStatus : undefined,
        verb: normalizedVerb,
        round: typeof event.round === 'number' ? event.round : undefined,
        locale: proLocale,
        auditDetails,
        overviewNoticeText,
        rawPreviewNotice,
      })
    : null;
  const aiChipSummary = useTaskProSummaryText(chipSummaryArgs, proUnlocked);
  const chipSummaryArgsRef = useRef(chipSummaryArgs);
  chipSummaryArgsRef.current = chipSummaryArgs;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const inViewportRef = useRef(inViewport);
  inViewportRef.current = inViewport;
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    const onVis = () => setDocHidden(document.visibilityState === 'hidden');
    onVis();
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver !== 'function') {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === el) {
          setInViewport(entry.isIntersecting);
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const chipPrewarmKey = chipSummaryArgs
    ? `${chipSummaryArgs.taskId}\0${chipSummaryArgs.status ?? ''}\0${chipSummaryArgs.round ?? ''}\0${chipSummaryArgs.locale ?? ''}\0${chipSummaryArgs.rawText}`
    : '';
  useEffect(() => {
    const currentArgs = chipSummaryArgsRef.current;
    if (!proUnlocked || !currentArgs || !chipPrewarmKey || expanded || !inViewport || docHidden || !isNativeProTaskSummarySupported()) return;
    const isRework = event.toStatus === 'rework' || normalizedVerb === 'REWORK';
    const isAttention = normalizedVerb === 'BLOCKED' || normalizedVerb === 'NEEDS_INPUT' || event.toStatus === 'awaiting_brain_decision';
    const isNonTerminal = !isStatus(event.toStatus) || (event.toStatus !== 'done' && event.toStatus !== 'cancelled');
    if (!isRework && !isAttention && !isNonTerminal) return;
    let active = true;
    const cancel = scheduleTaskEventChipPrewarm(currentArgs, {
      isRework,
      isAttention,
      isNonTerminal,
      timestamp,
      shouldStart: () => (
        active
        && !expandedRef.current
        && inViewportRef.current
        && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
      ),
    });
    return () => {
      active = false;
      cancel();
    };
  }, [proUnlocked, chipPrewarmKey, expanded, inViewport, docHidden]);
  // One colour per status (styles.css `.task-pair-chip--<status>`).
  const statusClass = isStatus(event.toStatus) ? ` task-pair-chip--${event.toStatus}` : '';
  const clearHoverTimers = () => {
    if (hoverOpenTimerRef.current) clearTimeout(hoverOpenTimerRef.current);
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverOpenTimerRef.current = null;
    hoverCloseTimerRef.current = null;
  };
  const closeHoverPreview = () => {
    clearHoverTimers();
    keyboardPreviewRef.current = false;
    focusPreviewRef.current = false;
    setHoverPreviewAnchor(null);
  };
  const supportsDesktopHover = () => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  const scheduleHoverPreview = (pointerType?: string) => {
    // Only the shrink-wrapped title/icon calls this. Keyboard preview is an
    // explicit shortcut, never a side effect of mouse/touch focus.
    if (isHoverPreviewSuppressed()) return;
    if (pointerType && pointerType !== 'mouse' && pointerType !== 'pen') return;
    if (!supportsDesktopHover()) return;
    keyboardPreviewRef.current = false;
    if (!cardRef.current || expanded) return;
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = null;
    if (hoverPreviewAnchor) return;
    if (hoverOpenTimerRef.current) clearTimeout(hoverOpenTimerRef.current);
    hoverOpenTimerRef.current = setTimeout(() => {
      hoverOpenTimerRef.current = null;
      if (!cardRef.current || expanded) return;
      setHoverPreviewAnchor(cardRef.current.getBoundingClientRect());
    }, HOVER_PREVIEW_OPEN_DELAY_MS);
  };
  const scheduleHoverPreviewClose = () => {
    if (hoverOpenTimerRef.current) clearTimeout(hoverOpenTimerRef.current);
    hoverOpenTimerRef.current = null;
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = setTimeout(() => {
      hoverCloseTimerRef.current = null;
      if (keyboardPreviewRef.current && document.getElementById(hoverPreviewId)?.contains(document.activeElement)) return;
      setHoverPreviewAnchor(null);
    }, HOVER_PREVIEW_CLOSE_DELAY_MS);
  };
  const showHoverPreviewForKeyboard = () => {
    if (!cardRef.current || expanded) return;
    clearHoverTimers();
    keyboardPreviewRef.current = true;
    focusPreviewRef.current = true;
    setHoverPreviewAnchor(cardRef.current.getBoundingClientRect());
  };
  useEffect(() => {
    const unsubscribe = onHoverPreviewSuppressed(closeHoverPreview);
    return () => {
      unsubscribe();
      clearHoverTimers();
    };
  }, []);
  useEffect(() => { closeHoverPreview(); }, [eventId, taskId, expanded]);
  useEffect(() => {
    if (hoverPreviewAnchor && focusPreviewRef.current) {
      focusPreviewRef.current = false;
      document.getElementById(hoverPreviewId)?.focus({ preventScroll: true });
    }
  }, [hoverPreviewAnchor]);
  useEffect(() => {
    if (!hoverPreviewAnchor) return;
    const syncAnchor = () => {
      if (cardRef.current) setHoverPreviewAnchor(cardRef.current.getBoundingClientRect());
    };
    const onEscape = (key: KeyboardEvent) => { if (key.key === 'Escape') closeHoverPreview(); };
    window.addEventListener('keydown', onEscape);
    window.addEventListener('scroll', syncAnchor, true);
    window.addEventListener('resize', syncAnchor);
    return () => {
      window.removeEventListener('keydown', onEscape);
      window.removeEventListener('scroll', syncAnchor, true);
      window.removeEventListener('resize', syncAnchor);
    };
  }, [Boolean(hoverPreviewAnchor)]);
  const sessionLabel = (id: unknown, label: unknown, compact = false) => {
    if (typeof id !== 'string' || !id || id === 'none') return null;
    const name = taskPairResolveDisplaySessionLabel(id, label, sessions?.find((entry) => entry.name === id));
    const fullName = name ? `${name} (${id})` : id;
    const text = compact && name ? name : fullName;
    return <button type="button" class="task-pair-chip-session" title={fullName} aria-label={fullName} onClick={(click) => {
      click.stopPropagation();
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: { session: id, preferWorkspaceAggregate: true },
      }));
    }}>{text}</button>;
  };
  const resolveModel = (id: unknown, payloadModel: unknown): string | undefined => {
    if (typeof payloadModel === 'string' && payloadModel.trim()) return payloadModel.trim();
    if (typeof id !== 'string' || !id) return undefined;
    const session = sessions?.find((entry) => entry.name === id);
    return session?.activeModel?.trim() || session?.requestedModel?.trim() || undefined;
  };
  const roleLabel = (id: unknown, label: unknown, modelValue: unknown, _thinking: unknown, role: 'executor' | 'auditor', compact = false) => {
    const session = sessionLabel(id, label, compact);
    const model = resolveModel(id, modelValue);
    return <span class="task-pair-card-role">
      <span class="task-pair-card-role-label">{t(`taskPair.card_${role}`)}</span>
      {session ?? <span class="task-pair-card-unassigned">{t(id === 'none' ? 'taskPair.panel_no_audit' : 'taskPair.card_unassigned')}</span>}
      {session && model && <span class="task-pair-card-role-model" title={model}>{t('taskPair.card_model', { value: model })}</span>}
    </span>;
  };
  const previewRole = (id: unknown, label: unknown, modelValue: unknown, _thinking: unknown, role: 'executor' | 'auditor') => {
    const session = sessionLabel(id, label);
    const model = resolveModel(id, modelValue);
    return <div class="task-pair-card-hover-role">
      <span class="task-pair-card-hover-role-name">{t(`taskPair.card_${role}`)}</span>
      {session ?? <span class="task-pair-card-unassigned">{t(id === 'none' ? 'taskPair.panel_no_audit' : 'taskPair.card_unassigned')}</span>}
      {session && model && <span class="task-pair-card-hover-role-meta">{t('taskPair.card_model', { value: model })}</span>}
    </div>;
  };
  const renderHoverPreview = () => {
    if (!hoverPreviewAnchor || typeof document === 'undefined' || expanded) return null;
    const margin = 10;
    const width = Math.min(960, Math.max(180, window.innerWidth - margin * 2));
    const spaceAbove = hoverPreviewAnchor.top;
    const placeBelow = spaceAbove < 250 && window.innerHeight - hoverPreviewAnchor.bottom > spaceAbove;
    const maxHeight = Math.max(150, (placeBelow ? window.innerHeight - hoverPreviewAnchor.bottom : hoverPreviewAnchor.top) - margin * 2);
    const left = Math.min(Math.max(margin, hoverPreviewAnchor.left), Math.max(margin, window.innerWidth - width - margin));
    const position = placeBelow
      ? { top: `${hoverPreviewAnchor.bottom + margin}px` }
      : { bottom: `${window.innerHeight - hoverPreviewAnchor.top + margin}px` };
    return createPortal(<div
      id={hoverPreviewId}
      class="task-pair-card-hover-preview"
      role="dialog"
      aria-modal="false"
      tabIndex={-1}
      aria-label={title}
      onFocusIn={() => { if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current); hoverCloseTimerRef.current = null; }}
      onFocusOut={(focus) => { if (!focus.currentTarget.contains(focus.relatedTarget as Node | null)) scheduleHoverPreviewClose(); }}
      onKeyDown={(key) => { if (key.key === 'Escape') { key.preventDefault(); closeHoverPreview(); toggleRef.current?.focus({ preventScroll: true }); } }}
      style={{ left: `${left}px`, width: `${width}px`, maxHeight: `${maxHeight}px`, ...position }}
      onPointerEnter={() => { keyboardPreviewRef.current = false; if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current); hoverCloseTimerRef.current = null; }}
      onPointerLeave={scheduleHoverPreviewClose}
    >
      <div class="task-pair-card-hover-preview-head">
        <strong>{title}</strong>
        <span class={`task-pair-chip-status status-${statusBadgeClass}`}>{status}</span>
        {eventTime && <time dateTime={new Date(timestamp!).toISOString()}>{eventTime}</time>}
      </div>
      <div class="task-pair-card-hover-preview-body">
        {showDistinctOverviewVerb && <span class="task-pair-card-hover-preview-event">{verb}</span>}
        {showRoles && previewRole(event.executor, event.executorLabel, event.executorModel, event.executorThinking, 'executor')}
        {showRoles && previewRole(event.auditor, event.auditorLabel, event.auditorModel, event.auditorThinking, 'auditor')}
        {previewNoticeText && <p>{previewNoticeText}{rawPreviewNotice.length > 320 ? '…' : ''}</p>}
        {isCancelledEvent && <p>{t('taskPair.card_cancel_reason', { value: cancelReason })}</p>}
        {!isAggregate && isStatus(event.toStatus) && <TaskPairEventDecisions key={taskId} taskId={taskId} status={event.toStatus} scheduling={event.scheduling as never} />}
      </div>
    </div>, document.body);
  };
  const isVerdictEvent = normalizedVerb === 'PASS' || normalizedVerb === 'REWORK';
  const renderAuditDetails = () => {
    if (!hasAuditDetails && !noBlockingFindings && !isVerdictEvent) return null;
    return <section class="task-pair-card-audit-details" aria-label={t('taskPair.card_audit_details')}>
      <h4>{t('taskPair.card_audit_details')}</h4>
      {proUnlocked && aiChipSummary && (
        <p class="task-pair-card-detail-line" data-testid={`task-pair-chip-expanded-ai-${taskId}`}>
          <ProAiSummaryBadge size={10} testId={`task-pair-chip-expanded-ai-badge-${taskId}`} />
          {aiChipSummary}
        </p>
      )}
      {findings.length > 0 ? findings.map((finding, index) => <article class="task-pair-card-finding" key={`${index}-${finding.severity ?? ''}`}>
        <div class="task-pair-card-finding-head">
          <strong>{t('taskPair.card_finding', { index: index + 1 })}</strong>
          {finding.severity && <span class="task-pair-card-finding-severity">{safeDetailText(finding.severity)}</span>}
        </div>
        {finding.summary && <p class="task-pair-card-finding-summary">{safeDetailText(finding.summary)}</p>}
        {finding.invariant && <p><b>{t('taskPair.card_invariant')}:</b> {safeDetailText(finding.invariant)}</p>}
        {finding.location && <p><b>{t('taskPair.card_location')}:</b> {safeDetailText(finding.location)}</p>}
        {finding.evidence && <p><b>{t('taskPair.card_evidence')}:</b> {safeDetailText(finding.evidence)}</p>}
        {finding.proposal && <p><b>{t('taskPair.card_proposal')}:</b> {safeDetailText(finding.proposal)}</p>}
        {finding.tradeoffs && <p><b>{t('taskPair.card_tradeoffs')}:</b> {safeDetailText(finding.tradeoffs)}</p>}
      </article>) : null}
      {auditDetails?.summary && <p class="task-pair-card-detail-line"><b>{t('taskPair.card_summary')}:</b> {safeDetailText(auditDetails.summary)}</p>}
      {auditDetails?.validation && <p class="task-pair-card-detail-line"><b>{t('taskPair.card_validation')}:</b> {safeDetailText(auditDetails.validation)}</p>}
      {auditDetails?.reason && <p class="task-pair-card-detail-line"><b>{t('taskPair.card_reason')}:</b> {safeDetailText(auditDetails.reason)}</p>}
      {auditDetails?.nextStep && <p class="task-pair-card-detail-line"><b>{t('taskPair.card_next_step')}:</b> {safeDetailText(auditDetails.nextStep)}</p>}
      {noBlockingFindings && <p class="task-pair-card-detail-line">{t('taskPair.card_no_blocking')}</p>}
      {!hasAuditDetails && !noBlockingFindings && isVerdictEvent && <p class="task-pair-card-details-unavailable">{t('taskPair.card_details_unavailable')}</p>}
    </section>;
  };
  return (
    <section
      ref={cardRef}
      class={`chat-event chat-system task-pair-chip task-pair-event-card${expanded ? ' is-expanded' : ''}${statusClass}${event.unusual ? ' task-pair-chip--unusual' : ''}${held ? ' task-pair-chip--held' : ''}`}
      data-task-status={isStatus(event.toStatus) ? event.toStatus : undefined}
      data-event-id={eventId}
      data-task-id={taskId}
      data-merged-count={mergedCount > 1 ? String(mergedCount) : undefined}
    >
      <header class={`task-pair-card-head${canOpenSplit ? ' has-split' : ''}`}>
        <button
          ref={toggleRef}
          type="button"
          class="task-pair-card-toggle"
          aria-label={expanded ? t('taskPair.card_collapse') : t('taskPair.card_expand')}
          title={expanded ? t('taskPair.card_collapse') : t('taskPair.card_expand')}
          aria-expanded={expanded}
          aria-describedby={hoverPreviewAnchor ? hoverPreviewId : undefined}
          aria-description={`${title}. ${t('taskPair.card_preview_hint')}`}
          aria-keyshortcuts="ArrowDown"
          onKeyDown={(key) => {
            if (key.key === 'ArrowDown' && !expanded) { key.preventDefault(); showHoverPreviewForKeyboard(); }
            else if (key.key === 'Escape') closeHoverPreview();
          }}
          onBlur={scheduleHoverPreviewClose}
          onFocusOut={scheduleHoverPreviewClose}
          onClick={() => { closeHoverPreview(); setExpanded((value) => !value); }}
        >
          <span class="task-pair-card-top-row">
            <span class="task-pair-card-heading">
              <span class="task-pair-card-kicker">{t('taskPair.card_kicker')}</span>
              {!isAggregate && (
                <span
                  class={`task-pair-card-rework-badge${reworkCount > 0 ? ' is-reworked' : ''}`}
                  data-rework-count={reworkCount}
                  aria-label={reworkBadgeLabel}
                  title={reworkBadgeLabel}
                >{`R${reworkCount}`}</span>
              )}
            </span>
            <span class="task-pair-card-progression" data-progression-count={progression.rawCount}>
              {progression.trail.length > 0 && (
                <span class="task-pair-card-progression-trail">
                  {progression.trail.map((entry, index) => (
                    <span class="task-pair-card-progression-entry" key={entry.key}>
                      {index > 0 && <span class="task-pair-progression-arrow" aria-hidden="true">→</span>}
                      {entry.kind === 'ellipsis'
                        ? <span class="task-pair-progression-ellipsis" title={t('taskPair.progression_omitted')} aria-hidden="true">…</span>
                        : <span class={`task-pair-progression-step status-${entry.step.badgeClass}`}>{renderStepBadges(entry.step)}</span>}
                    </span>
                  ))}
                </span>
              )}
              <span class="task-pair-progression-latest">
                {progression.trail.length > 0 && <span class="task-pair-progression-arrow task-pair-progression-arrow--latest" aria-hidden="true">→</span>}
                <span class={`task-pair-chip-status status-${progression.latest.isPaused ? progression.latest.badgeClass : statusBadgeClass}`}>
                  {progression.latest.isPaused || progression.latest.badgeClass === statusBadgeClass
                    ? renderStepBadges(progression.latest, progression.latest.isPaused ? progression.latest.label : status)
                    : status}
                </span>
              </span>
            </span>
            <span class="task-pair-card-meta">
              {eventTime && <time class="task-pair-card-time" dateTime={new Date(timestamp!).toISOString()}>{eventTime}</time>}
              <span class={`task-pair-card-chevron${expanded ? ' is-expanded' : ''}`} data-copy-ignore="true" aria-hidden="true">⌄</span>
            </span>
          </span>
          <span class="task-pair-chip-task" title={title}>
            <svg class="task-pair-title-preview-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"
              onPointerEnter={(pointer) => scheduleHoverPreview(pointer.pointerType)}
              onPointerMove={(pointer) => { if (!hoverPreviewAnchor && !hoverOpenTimerRef.current) scheduleHoverPreview(pointer.pointerType); }}
              onPointerLeave={scheduleHoverPreviewClose}>
              <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" />
            </svg>
            <strong class="task-pair-title-preview-trigger"
              onPointerEnter={(pointer) => scheduleHoverPreview(pointer.pointerType)}
              onPointerMove={(pointer) => { if (!hoverPreviewAnchor && !hoverOpenTimerRef.current) scheduleHoverPreview(pointer.pointerType); }}
              onPointerLeave={scheduleHoverPreviewClose}>{title}</strong>
          </span>
          {brainNoticeText && <span class={`task-pair-card-brain-notice is-${brainNotice!.status}`} data-brain-notice={brainNotice!.status}>{brainNoticeText}</span>}
        </button>
        {canOpenSplit && <button
          type="button"
          class="task-pair-split-btn"
          data-copy-ignore="true"
          title={t('taskPair.panel_open_split')}
          aria-label={t('taskPair.panel_open_split')}
          onPointerEnter={closeHoverPreview}
          onFocus={closeHoverPreview}
          onClick={(e) => {
            e.stopPropagation();
            closeHoverPreview();
            window.dispatchEvent(new CustomEvent('deck:pair-split', {
              detail: { taskId: String(taskId), title: typeof event.title === 'string' ? event.title : undefined, executor: event.executor, auditor: event.auditor, action: 'open' },
            }));
          }}
        ><span class="task-pair-split-icon" aria-hidden="true">◫</span></button>}
      </header>
      {!isMobile && <div class="task-pair-card-overview">
        {showDistinctOverviewVerb && <span class="task-pair-card-event-meta">{verb}</span>}
        {showRoles && <div class="task-pair-card-overview-roles">
          {roleLabel(event.executor, event.executorLabel, event.executorModel, event.executorThinking, 'executor', !expanded)}
          {roleLabel(event.auditor, event.auditorLabel, event.auditorModel, event.auditorThinking, 'auditor', !expanded)}
        </div>}
        {!expanded && (proUnlocked && aiChipSummary ? (
          <p class="task-pair-card-overview-note is-ai-summary" title={overviewNoticeText || aiChipSummary} data-testid={`task-pair-chip-overview-ai-${taskId}`}>
            <ProAiSummaryBadge size={10} testId={`task-pair-chip-ai-badge-${taskId}`} />
            {aiChipSummary}
          </p>
        ) : overviewNoticeText ? (
          <p class="task-pair-card-overview-note" title={overviewNoticeText}>{overviewNoticeText}{rawOverviewNotice.length > 320 ? '…' : ''}</p>
        ) : null)}
        {!expanded && isCancelledEvent && <p class="task-pair-card-overview-note" title={cancelReason}>{t('taskPair.card_cancel_reason', { value: cancelReason })}</p>}
      </div>}
      {isMobile && !expanded && proUnlocked && aiChipSummary && (
        <div class="task-pair-card-overview">
          <p class="task-pair-card-overview-note is-ai-summary" title={overviewNoticeText || aiChipSummary} data-testid={`task-pair-chip-overview-ai-${taskId}`}>
            <ProAiSummaryBadge size={10} testId={`task-pair-chip-ai-badge-${taskId}`} />
            {aiChipSummary}
          </p>
        </div>
      )}
      {expanded && <>
        <div class="task-pair-card-body">
          {verb && <span class="task-pair-chip-text">
            {normalizedVerb === TASK_PAIR_WORKSPACE_EVENT_VERB ? (action?.detail ?? verb)
              : writer ? t('taskPair.chip', { writer: writer === 'daemon' ? t('taskPair.daemon') : writer, verb }) : verb}
          </span>}
          {mergedCount > 1 && (
            <section class="task-pair-card-history" aria-label={t('taskPair.card_merged_history', { count: mergedCount })}>
              <h4>{t('taskPair.card_merged_history', { count: mergedCount })}</h4>
              <ol class="task-pair-card-history-list">
                {mergedList.map((entry, idx) => {
                  const meta = resolveStatusMeta(t, entry.payload);
                  const entryAction = taskPairEventAction(t, meta.itemEvent);
                  const entryWriter = typeof meta.itemEvent.writer === 'string' ? meta.itemEvent.writer.trim() : '';
                  const entryActorLabel = entryAction?.label
                    ? (entryWriter ? t('taskPair.chip', { writer: entryWriter === 'daemon' ? t('taskPair.daemon') : entryWriter, verb: entryAction.label }) : entryAction.label)
                    : (entryWriter === 'daemon' ? t('taskPair.daemon') : entryWriter);
                  const entryTime = formatClockTime(entry.ts, i18n?.language);
                  const entrySummary = buildEventSummarySnippet(t, entry.payload);
                  return (
                    <li class="task-pair-card-history-item" key={`${entry.eventId}-${idx}`}>
                      <span class="task-pair-card-history-head">
                        <span class={`task-pair-card-history-status status-${meta.badgeClass}`}>{meta.label}</span>
                        {entryActorLabel && <span class="task-pair-card-history-actor">{entryActorLabel}</span>}
                        {entryTime && <time class="task-pair-card-history-time" dateTime={new Date(entry.ts!).toISOString()}>{entryTime}</time>}
                      </span>
                      {entrySummary && <p class="task-pair-card-history-note">{entrySummary}</p>}
                    </li>
                  );
                })}
              </ol>
            </section>
          )}
          {renderAuditDetails()}
          {rawPreviewNotice && <pre class="task-pair-card-notice">{rawPreviewNotice}</pre>}
          {verb && <span class="task-pair-card-event-meta"><span>{t('taskPair.card_event')}</span>{verb}</span>}
          {isMobile && showRoles && roleLabel(event.executor, event.executorLabel, event.executorModel, event.executorThinking, 'executor')}
          {isMobile && showRoles && roleLabel(event.auditor, event.auditorLabel, event.auditorModel, event.auditorThinking, 'auditor')}
          {!isAggregate && isStatus(event.toStatus) && <TaskPairEventDecisions key={taskId} taskId={taskId} status={event.toStatus} scheduling={event.scheduling as never} />}
          {!isAggregate && taskId !== '—' && (
            <TaskPairBrief
              key={`${serverId ?? ''}\0${taskId}`}
              brief={resolvedBrief}
              briefRevision={resolvedBriefRevision}
              checklist={resolvedChecklist}
              sourceVersion={briefSourceVersion}
              taskId={taskId}
              serverId={serverId}
            />
          )}
          {isCancelledEvent && <div class="task-pair-card-cancel-meta" data-cancel-provenance="true">
            <span>{t('taskPair.card_cancel_actor', { value: cancelActor || t('taskPair.card_cancel_unknown') })}</span>
            <span>{t('taskPair.card_cancel_source', { value: cancelSource ? t(`taskPair.cancel_source.${cancelSource}`, { defaultValue: cancelSource }) : t('taskPair.card_cancel_unknown') })}</span>
            <span>{t('taskPair.card_cancel_reason', { value: cancelReason })}</span>
          </div>}
        </div>
        {(counts || verdict || held || event.unusual) && <footer class="task-pair-card-flags">
          {counts && <span class="task-pair-chip-counts">{counts}</span>}
          {verdict && <span class="task-pair-chip-verdict">{t('taskPair.card_verdict', { value: verdict })}</span>}
          {held && <span class="task-pair-chip-held">{t('taskPair.verdict_held')}</span>}
          {event.unusual && <span class="task-pair-chip-unusual">{t('taskPair.unusual')}</span>}
        </footer>}
        <details
          class="task-pair-card-payload"
          open={payloadOpen}
          onToggle={(ev) => setPayloadOpen((ev.currentTarget as HTMLDetailsElement).open)}
        >
          <summary class="task-pair-card-payload-label" data-copy-ignore="true">{t('taskPair.card_payload')}</summary>
          {payloadOpen && <pre>{payloadJson}</pre>}
        </details>
        <div class="task-pair-card-bottom-actions">
          <button
            type="button"
            class="task-pair-card-collapse-bottom"
            data-copy-ignore="true"
            onClick={(event) => {
              event.stopPropagation();
              closeHoverPreview();
              setExpanded(false);
            }}
            aria-label={t('taskPair.card_collapse')}
            title={t('taskPair.card_collapse')}
          >
            <span aria-hidden="true">▲</span>
            <span>{t('taskPair.card_collapse')}</span>
          </button>
        </div>
      </>}
      {renderHoverPreview()}
    </section>
  );
}
