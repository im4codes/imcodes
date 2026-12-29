import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_REPORT_ACCESS_ROLES,
  type WorkReportRecord,
} from '@shared/work-reports.js';
import {
  WORK_PLAN_LIMITS,
  WORK_PLAN_STATUS_LIST,
  WORK_PLAN_STEP_STATUSES,
  WORK_PLAN_STEP_STATUS_LIST,
  type UpdateWorkPlanInput,
  type WorkPlanRecord,
  type WorkPlanStatus,
  type WorkPlanStep,
  type WorkPlanStepStatus,
} from '@shared/work-plans.js';
import {
  DELIVERABLE_ITEM_KINDS,
  isSafeDeliverableUrl,
  type DeliverableItem,
  type DeliverableRecord,
} from '@shared/deliverables.js';
import {
  decodeWorkPlanTarget,
  encodeWorkPlanTarget,
  generateStableStepId,
  type ExecuteWorkPlanInSessionOptions,
  type WorkPlanSessionOption,
} from '../api/work-plans.js';
import { openWorkReportDeliverableItem } from './WorkReportDetailDrawer.js';
import { DeliverableItemGlyph } from './DeliverableInlineCapsules.js';
import {
  formatWorkReportOriginLabel,
  formatWorkReportReadableSession,
} from '../util/work-report-origin.js';
import { AgentSessionPickerModal, AgentSessionPickerTrigger } from './AgentSessionPicker.js';
import { isLegacyWorkerSessionKey } from '../util/agent-session-picker.js';

export interface WorkPlanPendingRetry {
  planId: string;
  /** Actual dispatch target session (may be ad-hoc when the plan itself is unbound). */
  serverId: string;
  sessionName: string;
  /** Persistent plan binding snapshot captured when dispatch began. */
  boundServerId: string;
  boundSessionName: string;
  executionPrompt: string;
  error: string;
}

export function doesRetryMatchPlanBinding(
  retry: Pick<WorkPlanPendingRetry, 'planId' | 'boundServerId' | 'boundSessionName'>,
  plan: Pick<WorkPlanRecord, 'id' | 'serverId' | 'sessionName'>,
): boolean {
  return (
    retry.planId === plan.id
    && (plan.serverId ?? '').trim() === retry.boundServerId
    && (plan.sessionName ?? '').trim() === retry.boundSessionName
  );
}

export interface WorkPlanDispatchFeedback {
  planId: string;
  kind: 'ok' | 'warn' | 'error';
  text: string;
}

export interface WorkPlanDetailDrawerProps {
  open: boolean;
  plan: WorkPlanRecord | null;
  feedbackReports: WorkReportRecord[];
  feedbackLoading?: boolean;
  feedbackError?: string | null;
  onRetryFeedback?: () => void;
  busy?: boolean;
  dispatching?: boolean;
  dispatchFeedback?: WorkPlanDispatchFeedback | null;
  availableSessions?: WorkPlanSessionOption[];
  defaultTarget?: WorkPlanSessionOption | null;
  pendingRetry?: WorkPlanPendingRetry | null;
  onExecute: (plan: WorkPlanRecord, options?: ExecuteWorkPlanInSessionOptions) => Promise<boolean>;
  onRetrySend: () => Promise<void>;
  onClose: () => void;
  onDismissOverlay?: () => void;
  onEdit: (plan: WorkPlanRecord) => void;
  onUpdate: (id: string, patch: UpdateWorkPlanInput) => Promise<WorkPlanRecord | null>;
  onDelete: (id: string) => Promise<boolean>;
  onOpenReport: (report: WorkReportRecord) => void;
  onJumpToSession?: (serverId: string, sessionName: string, title?: string) => void;
  onOpenCloudDoc?: (docId: string) => void;
  onOpenLocalDeliverable?: (item: DeliverableItem, deliverable: DeliverableRecord) => void;
}

const makeTargetValue = encodeWorkPlanTarget;
const parseTargetValue = decodeWorkPlanTarget;

function formatFullTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

interface WorkPlanDetailDrawerBodyProps {
  plan: WorkPlanRecord;
  feedbackReports: WorkReportRecord[];
  feedbackLoading: boolean;
  feedbackError: string | null;
  onRetryFeedback?: () => void;
  busy: boolean;
  dispatching: boolean;
  dispatchFeedback: WorkPlanDispatchFeedback | null;
  availableSessions: WorkPlanSessionOption[];
  defaultTarget?: WorkPlanSessionOption | null;
  pendingRetry: WorkPlanPendingRetry | null;
  onExecute: WorkPlanDetailDrawerProps['onExecute'];
  onRetrySend: WorkPlanDetailDrawerProps['onRetrySend'];
  onClose: () => void;
  onDismissOverlay?: () => void;
  onEdit: (plan: WorkPlanRecord) => void;
  onUpdate: WorkPlanDetailDrawerProps['onUpdate'];
  onDelete: WorkPlanDetailDrawerProps['onDelete'];
  onOpenReport: (report: WorkReportRecord) => void;
  onJumpToSession?: WorkPlanDetailDrawerProps['onJumpToSession'];
  onOpenCloudDoc?: WorkPlanDetailDrawerProps['onOpenCloudDoc'];
  onOpenLocalDeliverable?: WorkPlanDetailDrawerProps['onOpenLocalDeliverable'];
}

function WorkPlanDetailDrawerBody({
  plan,
  feedbackReports,
  feedbackLoading,
  feedbackError,
  onRetryFeedback,
  busy,
  dispatching,
  dispatchFeedback,
  availableSessions,
  defaultTarget = null,
  pendingRetry,
  onExecute,
  onRetrySend,
  onClose,
  onDismissOverlay,
  onEdit,
  onUpdate,
  onDelete,
  onOpenReport,
  onJumpToSession,
  onOpenCloudDoc,
  onOpenLocalDeliverable,
}: WorkPlanDetailDrawerBodyProps) {
  const { t } = useTranslation();
  const isOwner = plan.accessRole === WORK_REPORT_ACCESS_ROLES.OWNER;
  const hasBoundSession = Boolean(plan.serverId && plan.sessionName);

  const [instruction, setInstruction] = useState('');
  const [selectedTarget, setSelectedTarget] = useState('');
  const [selectedTargetOption, setSelectedTargetOption] = useState<WorkPlanSessionOption | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [localTargetNotice, setLocalTargetNotice] = useState<string | null>(null);
  const [newStepTitle, setNewStepTitle] = useState('');
  const [newStepDetail, setNewStepDetail] = useState('');
  const [stepBusy, setStepBusy] = useState(false);
  const [noteDraft, setNoteDraft] = useState(plan.userNote ?? '');
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteStatus, setNoteStatus] = useState<'idle' | 'saved' | 'error'>('idle');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const mountedRef = useRef(true);
  const noteDirtyRef = useRef(false);
  const noteDraftRef = useRef(noteDraft);
  noteDraftRef.current = noteDraft;
  const reservedStepIdsRef = useRef<Set<string>>(new Set(plan.steps.map((s) => s.id)));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    for (const s of plan.steps) {
      reservedStepIdsRef.current.add(s.id);
    }
  }, [plan.steps]);

  useEffect(() => {
    if (!noteDirtyRef.current) {
      setNoteDraft(plan.userNote ?? '');
    }
  }, [plan.userNote]);

  const originLabel = formatWorkReportOriginLabel({
    serverName: plan.serverName,
    projectName: plan.projectName,
    sessionLabel: plan.sessionLabel,
    sessionName: plan.sessionName,
  });
  const readableSession = formatWorkReportReadableSession({
    sessionLabel: plan.sessionLabel,
    projectName: plan.projectName,
    sessionName: plan.sessionName,
  });
  const progressPct = plan.stepCounts.total > 0
    ? Math.round((plan.stepCounts.done / plan.stepCounts.total) * 100)
    : 0;

  const activeFeedback = dispatchFeedback && dispatchFeedback.planId === plan.id
    ? dispatchFeedback
    : null;
  const activeRetry = pendingRetry && doesRetryMatchPlanBinding(pendingRetry, plan)
    ? pendingRetry
    : null;

  const resolveDispatchTarget = (): { serverId: string; sessionName: string } | null => {
    if (plan.serverId?.trim() && plan.sessionName?.trim()) {
      return { serverId: plan.serverId.trim(), sessionName: plan.sessionName.trim() };
    }
    return parseTargetValue(selectedTarget);
  };

  const handleDispatch = async (stepId?: string) => {
    if (!isOwner || dispatching) return;
    const target = resolveDispatchTarget();
    if (!target) {
      setLocalTargetNotice(
        availableSessions.length > 0
          ? t('workPlans.selectTargetBeforeExecute')
          : t('workPlans.missingTargetHint'),
      );
      return;
    }
    setLocalTargetNotice(null);
    const ok = await onExecute(plan, {
      stepId,
      instruction,
      serverId: target.serverId,
      sessionName: target.sessionName,
    });
    if (ok && mountedRef.current) {
      setInstruction('');
    }
  };

  const handleStepStatusChange = async (step: WorkPlanStep, nextStatus: WorkPlanStepStatus) => {
    if (!isOwner || stepBusy) return;
    setStepBusy(true);
    try {
      await onUpdate(plan.id, {
        stepPatch: { stepId: step.id, status: nextStatus },
      });
    } finally {
      if (mountedRef.current) setStepBusy(false);
    }
  };

  const handleRemoveStep = async (stepId: string) => {
    if (!isOwner || stepBusy) return;
    setStepBusy(true);
    try {
      // Omit `status` and `note` so surviving steps keep any concurrent execution progress.
      const nextSteps = plan.steps
        .filter((s) => s.id !== stepId)
        .map((s) => ({
          id: s.id,
          title: s.title,
          ...(s.detail !== undefined ? { detail: s.detail } : {}),
        }));
      await onUpdate(plan.id, { steps: nextSteps });
    } finally {
      if (mountedRef.current) setStepBusy(false);
    }
  };

  const handleAddStep = async (e: Event) => {
    e.preventDefault();
    if (!isOwner || stepBusy) return;
    const title = newStepTitle.trim();
    if (!title) return;
    if (plan.steps.length >= WORK_PLAN_LIMITS.MAX_STEPS) return;
    const stableId = generateStableStepId(reservedStepIdsRef.current);
    reservedStepIdsRef.current.add(stableId);
    const detail = newStepDetail.trim();
    setStepBusy(true);
    try {
      // Atomic single-step insert via `stepPatch` never overwrites existing steps' status/note.
      const updated = await onUpdate(plan.id, {
        stepPatch: {
          stepId: stableId,
          title,
          ...(detail ? { detail } : {}),
        },
      });
      if (updated && mountedRef.current) {
        setNewStepTitle('');
        setNewStepDetail('');
      }
    } finally {
      if (mountedRef.current) setStepBusy(false);
    }
  };

  const handleSaveNote = async () => {
    if (!isOwner || noteSaving) return;
    const savedValue = noteDraftRef.current;
    setNoteSaving(true);
    setNoteStatus('idle');
    try {
      const updated = await onUpdate(plan.id, { userNote: savedValue });
      if (!mountedRef.current) return;
      if (updated) {
        if (noteDraftRef.current === savedValue) {
          noteDirtyRef.current = false;
          setNoteDraft(updated.userNote ?? savedValue);
        }
        setNoteStatus('saved');
      } else {
        setNoteStatus('error');
      }
    } catch {
      if (mountedRef.current) setNoteStatus('error');
    } finally {
      if (mountedRef.current) setNoteSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!isOwner) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    const deleted = await onDelete(plan.id);
    if (deleted && mountedRef.current) {
      setConfirmDelete(false);
    }
  };

  return (
    <>
      <header class="work-report-drawer-header">
        <div class="work-report-drawer-head-main">
          <div class="work-report-badges-row">
            <span class={`work-plan-status-pill is-${plan.status}`}>
              {t(`workPlans.status_${plan.status}`)}
            </span>
            <span class="work-plan-cadence-pill">
              {t(`workPlans.cadence_${plan.cadence}`)}
            </span>
            {!isOwner && (
              <span class="work-report-viewer-pill" data-testid="work-plan-viewer-badge">
                {plan.ownerDisplayName || plan.groupName || t('workReports.readOnly')}
              </span>
            )}
          </div>
          <h2 class="work-report-drawer-title">{plan.title}</h2>
          <div class="work-report-drawer-meta">
            {originLabel && <span>{originLabel}</span>}
            <span>{formatFullTimestamp(plan.updatedAt)}</span>
          </div>
        </div>
        <button
          type="button"
          class="work-report-icon-btn"
          data-testid="work-plan-drawer-close"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          ✕
        </button>
      </header>

      <div class="work-report-drawer-toolbar">
        {isOwner && (
          <>
            <select
              class="work-reports-select work-plan-status-select"
              data-testid="work-plan-drawer-status-select"
              aria-label={t('workPlans.fieldStatus')}
              value={plan.status}
              disabled={busy}
              onChange={(e) => {
                const nextStatus = (e.currentTarget as HTMLSelectElement).value as WorkPlanStatus;
                void onUpdate(plan.id, { status: nextStatus });
              }}
            >
              {WORK_PLAN_STATUS_LIST.map((st) => (
                <option key={st} value={st}>{t(`workPlans.status_${st}`)}</option>
              ))}
            </select>
            <button
              type="button"
              class={`work-report-btn${plan.starred ? ' is-starred' : ''}`}
              data-testid="work-plan-drawer-star"
              disabled={busy}
              onClick={() => { void onUpdate(plan.id, { starred: !plan.starred }); }}
            >
              {plan.starred ? `★ ${t('workReports.unstar')}` : `☆ ${t('workReports.star')}`}
            </button>
            <button
              type="button"
              class="work-report-btn"
              data-testid="work-plan-drawer-edit"
              disabled={busy}
              onClick={() => onEdit(plan)}
            >
              {t('workPlans.edit')}
            </button>
            {hasBoundSession && onJumpToSession && (
              <button
                type="button"
                class="work-report-btn"
                data-testid="work-plan-drawer-jump"
                onClick={() => onJumpToSession(plan.serverId!, plan.sessionName!, plan.title)}
              >
                {t('workReports.jumpToSession')}
              </button>
            )}
            <button
              type="button"
              class={`work-report-btn is-danger${confirmDelete ? ' is-confirming' : ''}`}
              data-testid="work-plan-drawer-delete"
              disabled={busy}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {confirmDelete ? t('workReports.confirmDelete') : t('workReports.delete')}
            </button>
          </>
        )}
      </div>

      <div class="work-report-drawer-body">
        <section class="work-report-section" data-testid="work-plan-section-goal">
          <h3 class="work-report-section-title">{t('workPlans.sectionGoal')}</h3>
          {plan.goal.trim() ? (
            <p class="work-report-summary-text">{plan.goal}</p>
          ) : (
            <p class="work-report-muted">{t('workPlans.noGoal')}</p>
          )}
          <div class="work-plan-progress" style={{ marginTop: '10px' }}>
            <div class="work-plan-progress-track">
              <div class="work-plan-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <span class="work-plan-progress-text">
              {t('workPlans.stepProgress', { done: plan.stepCounts.done, total: plan.stepCounts.total })}
            </span>
          </div>
        </section>

        {isOwner && (
          <section class="work-report-section" data-testid="work-plan-dispatch-panel">
            <h3 class="work-report-section-title">{t('workPlans.sectionExecute')}</h3>
            <div class="work-plan-dispatch-box">
              {hasBoundSession ? (
                <div class="work-plan-dispatch-target">
                  <span>{t('workPlans.targetLabel')}:</span>
                  <strong>{readableSession || plan.serverName || ''}</strong>
                  {readableSession && plan.serverName && <span>({plan.serverName})</span>}
                </div>
              ) : (
                <div class="work-plan-dispatch-row">
                  <AgentSessionPickerTrigger
                    selected={selectedTargetOption}
                    placeholder={t('workPlans.selectTargetPlaceholder')}
                    disabled={dispatching}
                    testId="work-plan-drawer-target-select"
                    clearTestId="work-plan-drawer-target-clear"
                    onOpen={() => setPickerOpen(true)}
                    onClear={() => {
                      setSelectedTarget('');
                      setSelectedTargetOption(null);
                      setLocalTargetNotice(null);
                    }}
                  />
                  {availableSessions.length === 0 && !selectedTargetOption && (
                    <p class="work-report-muted" data-testid="work-plan-missing-target-hint">
                      {t('workPlans.missingTargetHint')}
                    </p>
                  )}
                  <AgentSessionPickerModal
                    open={pickerOpen}
                    hostServerId={defaultTarget && !isLegacyWorkerSessionKey(defaultTarget.sessionName) ? defaultTarget.serverId : null}
                    hostSessionKey={defaultTarget && !isLegacyWorkerSessionKey(defaultTarget.sessionName) ? defaultTarget.sessionName : null}
                    availableSessions={availableSessions}
                    selectedTarget={selectedTargetOption ? { serverId: selectedTargetOption.serverId, sessionName: selectedTargetOption.sessionName } : null}
                    testIdPrefix="work-plan-drawer-picker"
                    onSelect={(session) => {
                      setSelectedTarget(session ? makeTargetValue(session.serverId, session.sessionName) : '');
                      setSelectedTargetOption(session);
                      setLocalTargetNotice(null);
                    }}
                    onClose={() => setPickerOpen(false)}
                  />
                </div>
              )}

              <div class="work-plan-dispatch-row">
                <input
                  type="text"
                  class="work-plan-dispatch-input"
                  data-testid="work-plan-execute-instruction"
                  maxLength={WORK_PLAN_LIMITS.MAX_INSTRUCTION_CHARS}
                  placeholder={t('workPlans.executeInstructionPlaceholder')}
                  value={instruction}
                  disabled={dispatching}
                  onInput={(e) => setInstruction((e.currentTarget as HTMLInputElement).value)}
                />
                <button
                  type="button"
                  class="work-report-btn is-primary"
                  data-testid="work-plan-drawer-execute"
                  disabled={dispatching}
                  onClick={() => { void handleDispatch(); }}
                >
                  {dispatching ? t('workPlans.executing') : t('workPlans.putIntoExecution')}
                </button>
              </div>

              {localTargetNotice && (
                <div class="work-report-reply-feedback is-warn" data-testid="work-plan-dispatch-notice" role="status">
                  {localTargetNotice}
                </div>
              )}

              {!localTargetNotice && activeFeedback && (
                <div
                  class={`work-report-reply-feedback is-${activeFeedback.kind}`}
                  data-testid="work-plan-dispatch-notice"
                  role="status"
                >
                  {activeFeedback.text}
                </div>
              )}

              {activeRetry && (
                <div class="work-plan-retry-row" data-testid="work-plan-drawer-retry-banner">
                  <button
                    type="button"
                    class="work-report-btn is-primary"
                    data-testid="work-plan-drawer-retry-send"
                    disabled={dispatching}
                    onClick={() => { void onRetrySend(); }}
                  >
                    {t('workPlans.retrySend')}
                  </button>
                  <span class="work-report-muted" data-testid="work-plan-drawer-retry-target">
                    {t('workPlans.targetLabel')}: {activeRetry.sessionName}
                  </span>
                </div>
              )}
            </div>
          </section>
        )}

        <section class="work-report-section" data-testid="work-plan-section-steps">
          <h3 class="work-report-section-title">{t('workPlans.sectionSteps')}</h3>
          {plan.steps.length === 0 ? (
            <p class="work-report-muted">{t('workPlans.noSteps')}</p>
          ) : (
            <div class="work-plan-steps-list">
              {plan.steps.map((step) => {
                const isDone = step.status === WORK_PLAN_STEP_STATUSES.DONE;
                return (
                  <div
                    key={step.id}
                    class={`work-plan-step-row is-${step.status}`}
                    data-testid={`work-plan-step-${step.id}`}
                  >
                    <div class="work-plan-step-main">
                      <div class="work-plan-step-lead">
                        {isOwner && (
                          <input
                            type="checkbox"
                            class="work-plan-step-checkbox"
                            data-testid={`work-plan-step-check-${step.id}`}
                            checked={isDone}
                            disabled={stepBusy}
                            aria-label={step.title}
                            onChange={() => {
                              const next = isDone
                                ? WORK_PLAN_STEP_STATUSES.PENDING
                                : WORK_PLAN_STEP_STATUSES.DONE;
                              void handleStepStatusChange(step, next);
                            }}
                          />
                        )}
                        <div class="work-plan-step-content">
                          <div class="work-plan-step-title">{step.title}</div>
                          {step.detail && <div class="work-plan-step-detail">{step.detail}</div>}
                          {step.note && <div class="work-plan-step-note">{step.note}</div>}
                        </div>
                      </div>

                      <div class="work-plan-step-actions">
                        {isOwner ? (
                          <>
                            <select
                              class="work-reports-select"
                              data-testid={`work-plan-step-status-${step.id}`}
                              value={step.status}
                              disabled={stepBusy}
                              onChange={(e) => {
                                const next = (e.currentTarget as HTMLSelectElement).value as WorkPlanStepStatus;
                                void handleStepStatusChange(step, next);
                              }}
                            >
                              {WORK_PLAN_STEP_STATUS_LIST.map((st) => (
                                <option key={st} value={st}>{t(`workPlans.stepStatus_${st}`)}</option>
                              ))}
                            </select>
                            <button
                              type="button"
                              class="work-plan-execute-btn"
                              data-testid={`work-plan-step-exec-${step.id}`}
                              disabled={dispatching}
                              onClick={() => { void handleDispatch(step.id); }}
                            >
                              {t('workPlans.executeThisStep')}
                            </button>
                            <button
                              type="button"
                              class="work-report-mini-btn"
                              data-testid={`work-plan-step-remove-${step.id}`}
                              disabled={stepBusy}
                              aria-label={t('common.remove')}
                              onClick={() => { void handleRemoveStep(step.id); }}
                            >
                              ✕
                            </button>
                          </>
                        ) : (
                          <span class={`work-plan-step-status-badge is-${step.status}`}>
                            {t(`workPlans.stepStatus_${step.status}`)}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {isOwner && plan.steps.length < WORK_PLAN_LIMITS.MAX_STEPS && (
            <form class="work-plan-add-step-form" onSubmit={(e) => { void handleAddStep(e); }}>
              <input
                type="text"
                class="work-reports-search"
                data-testid="work-plan-add-step-title"
                maxLength={WORK_PLAN_LIMITS.MAX_STEP_TITLE_CHARS}
                placeholder={t('workPlans.newStepPlaceholder')}
                value={newStepTitle}
                disabled={stepBusy}
                onInput={(e) => setNewStepTitle((e.currentTarget as HTMLInputElement).value)}
              />
              <div class="work-plan-dispatch-row">
                <input
                  type="text"
                  class="work-reports-search"
                  data-testid="work-plan-add-step-detail"
                  maxLength={WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS}
                  placeholder={t('workPlans.stepDetailPlaceholder')}
                  value={newStepDetail}
                  disabled={stepBusy}
                  onInput={(e) => setNewStepDetail((e.currentTarget as HTMLInputElement).value)}
                />
                <button
                  type="submit"
                  class="work-report-btn"
                  data-testid="work-plan-add-step-submit"
                  disabled={stepBusy || !newStepTitle.trim()}
                >
                  + {t('workPlans.addStep')}
                </button>
              </div>
            </form>
          )}
        </section>

        {plan.linkedDeliverables.length > 0 && (
          <section class="work-report-section" data-testid="work-plan-section-deliverables">
            <h3 class="work-report-section-title">{t('workReports.linkedDeliverables')}</h3>
            <div class="work-report-deliverables-list">
              {plan.linkedDeliverables.map((del) => (
                <div key={del.id} class="work-report-deliverable-card">
                  <div class="work-report-deliverable-title">{del.title}</div>
                  <div class="work-report-deliverable-items">
                    {del.items.map((item) => {
                      const isUrl = item.kind === DELIVERABLE_ITEM_KINDS.URL;
                      const isUnsafeUrl = isUrl && !(item.targetUrl && isSafeDeliverableUrl(item.targetUrl));
                      const isLocal = item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_FILE
                        || item.kind === DELIVERABLE_ITEM_KINDS.LOCAL_DIR;
                      const disabled = isUnsafeUrl || (isLocal && !item.serverId);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          class="work-report-deliverable-chip"
                          disabled={disabled}
                          onClick={() => openWorkReportDeliverableItem(item, del, {
                            onOpenCloudDoc,
                            onOpenLocalDeliverable,
                            onDismissOverlay,
                          })}
                        >
                          <DeliverableItemGlyph item={item} />
                          <span>{item.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        <section class="work-report-section" data-testid="work-plan-section-feedback">
          <h3 class="work-report-section-title">
            {t('workPlans.sectionFeedback', { count: Math.max(plan.feedbackSummary.reportCount, feedbackReports.length) })}
          </h3>
          {feedbackError && (
            <div class="work-reports-notice is-error" data-testid="work-plan-feedback-error" role="alert">
              <span>{feedbackError}</span>
              {onRetryFeedback && (
                <button
                  type="button"
                  class="work-report-btn"
                  data-testid="work-plan-feedback-retry"
                  onClick={onRetryFeedback}
                >
                  {t('workReports.retry')}
                </button>
              )}
            </div>
          )}
          {feedbackLoading ? (
            <p class="work-report-muted">{t('common.loading')}</p>
          ) : feedbackReports.length === 0 ? (
            !feedbackError && (
              <p class="work-report-muted" data-testid="work-plan-feedback-empty">
                {t('workPlans.noFeedbackReports')}
              </p>
            )
          ) : (
            <div class="work-plan-feedback-list" data-testid="work-plan-feedback-list">
              {feedbackReports.map((rep) => {
                const metrics = (rep.structuredBody?.metrics ?? []).slice(0, 3);
                return (
                  <button
                    key={rep.id}
                    type="button"
                    class="work-plan-feedback-item"
                    data-testid={`work-plan-feedback-report-${rep.id}`}
                    onClick={() => onOpenReport(rep)}
                  >
                    <div class="work-plan-feedback-item-head">
                      <span class={`work-report-outcome is-${rep.outcome}`}>
                        {t(`workReports.outcome_${rep.outcome}`)}
                      </span>
                      <span class="work-report-card-time">{formatFullTimestamp(rep.reportedAt)}</span>
                    </div>
                    <div class="work-plan-feedback-item-title">{rep.title}</div>
                    {rep.summary.trim() && (
                      <p class="work-plan-feedback-item-summary">{rep.summary}</p>
                    )}
                    {metrics.length > 0 && (
                      <div class="work-report-metric-row">
                        {metrics.map((m, idx) => (
                          <span key={`${m.label}-${idx}`} class={`work-report-metric-capsule is-${m.tone ?? 'neutral'}`}>
                            <span class="work-report-metric-cap-label">{m.label}</span>
                            <strong>{m.value}</strong>
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {plan.tags.length > 0 && (
          <section class="work-report-section">
            <div class="work-report-tags">
              {plan.tags.map((tag) => (
                <span key={tag} class="work-report-tag">#{tag}</span>
              ))}
            </div>
          </section>
        )}

        {isOwner ? (
          <section class="work-report-section" data-testid="work-plan-note-section">
            <h3 class="work-report-section-title">{t('workReports.personalNote')}</h3>
            <textarea
              class="work-report-textarea"
              data-testid="work-plan-note-input"
              rows={3}
              maxLength={WORK_PLAN_LIMITS.MAX_USER_NOTE_CHARS}
              placeholder={t('workPlans.notePlaceholder')}
              value={noteDraft}
              onInput={(e) => {
                const next = (e.currentTarget as HTMLTextAreaElement).value;
                noteDirtyRef.current = next !== (plan.userNote ?? '');
                setNoteDraft(next);
                setNoteStatus('idle');
              }}
            />
            <div class="work-report-note-actions">
              <button
                type="button"
                class="work-report-btn is-primary"
                data-testid="work-plan-note-save"
                disabled={noteSaving || noteDraft === plan.userNote}
                onClick={() => { void handleSaveNote(); }}
              >
                {noteSaving ? t('common.saving') : t('workReports.saveNote')}
              </button>
              {noteStatus === 'saved' && (
                <span class="work-report-inline-ok">{t('workReports.noteSaved')}</span>
              )}
              {noteStatus === 'error' && (
                <span class="work-report-inline-err">{t('workReports.noteSaveFailed')}</span>
              )}
            </div>
          </section>
        ) : (
          <section class="work-report-section">
            <p class="work-report-muted" data-testid="work-plan-readonly-hint">
              {t('workPlans.viewerReadOnlyHint')}
            </p>
          </section>
        )}
      </div>
    </>
  );
}

export function WorkPlanDetailDrawer({
  open,
  plan,
  feedbackReports,
  feedbackLoading = false,
  feedbackError = null,
  onRetryFeedback,
  busy = false,
  dispatching = false,
  dispatchFeedback = null,
  availableSessions = [],
  defaultTarget = null,
  pendingRetry = null,
  onExecute,
  onRetrySend,
  onClose,
  onDismissOverlay,
  onEdit,
  onUpdate,
  onDelete,
  onOpenReport,
  onJumpToSession,
  onOpenCloudDoc,
  onOpenLocalDeliverable,
}: WorkPlanDetailDrawerProps) {
  const { t } = useTranslation();
  const isVisible = open && Boolean(plan);

  return (
    <div
      class={`work-report-drawer-backdrop${isVisible ? ' is-open' : ''}`}
      data-testid="work-plan-detail-drawer"
      aria-hidden={!isVisible}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        class="work-report-drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label={plan?.title || t('workPlans.detailTitle')}
      >
        {plan && (
          <WorkPlanDetailDrawerBody
            key={plan.id}
            plan={plan}
            feedbackReports={feedbackReports}
            feedbackLoading={feedbackLoading}
            feedbackError={feedbackError}
            onRetryFeedback={onRetryFeedback}
            busy={busy}
            dispatching={dispatching}
            dispatchFeedback={dispatchFeedback}
            availableSessions={availableSessions}
            defaultTarget={defaultTarget}
            pendingRetry={pendingRetry}
            onExecute={onExecute}
            onRetrySend={onRetrySend}
            onClose={onClose}
            onDismissOverlay={onDismissOverlay}
            onEdit={onEdit}
            onUpdate={onUpdate}
            onDelete={onDelete}
            onOpenReport={onOpenReport}
            onJumpToSession={onJumpToSession}
            onOpenCloudDoc={onOpenCloudDoc}
            onOpenLocalDeliverable={onOpenLocalDeliverable}
          />
        )}
      </aside>
    </div>
  );
}
