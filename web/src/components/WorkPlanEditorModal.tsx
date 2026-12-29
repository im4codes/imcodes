import { useEffect, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_PLAN_CADENCES,
  WORK_PLAN_CADENCE_LIST,
  WORK_PLAN_LIMITS,
  WORK_PLAN_STATUSES,
  WORK_PLAN_STATUS_LIST,
  type SubmitWorkPlanInput,
  type UpdateWorkPlanInput,
  type WorkPlanCadence,
  type WorkPlanRecord,
  type WorkPlanStatus,
  type WorkPlanStepInput,
} from '@shared/work-plans.js';
import {
  decodeWorkPlanTarget,
  encodeWorkPlanTarget,
  generateStableStepId,
  submitWorkPlan,
  updateWorkPlan,
  type WorkPlanSessionOption,
} from '../api/work-plans.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';
import { isLegacyWorkerSessionKey } from '../util/agent-session-picker.js';

export interface WorkPlanEditorModalProps {
  open: boolean;
  mode: 'create' | 'edit';
  editingPlan?: WorkPlanRecord | null;
  availableSessions?: WorkPlanSessionOption[];
  defaultTarget?: WorkPlanSessionOption | null;
  onClose: () => void;
  onSaved: (plan: WorkPlanRecord, mode: 'create' | 'edit') => void;
}

interface EditableStepRow {
  localKey: string;
  id: string;
  isExisting: boolean;
  title: string;
  detail: string;
}

const CREATE_STATUS_OPTIONS: readonly WorkPlanStatus[] = [
  WORK_PLAN_STATUSES.PROPOSED,
  WORK_PLAN_STATUSES.DRAFT,
  WORK_PLAN_STATUSES.ACTIVE,
];

const makeTargetValue = encodeWorkPlanTarget;
const parseTargetValue = decodeWorkPlanTarget;

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const cleaned = part.trim().slice(0, WORK_PLAN_LIMITS.MAX_TAG_CHARS);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= WORK_PLAN_LIMITS.MAX_TAGS) break;
  }
  return out;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface WorkPlanEditorModalBodyProps {
  mode: 'create' | 'edit';
  editingPlan: WorkPlanRecord | null;
  availableSessions: WorkPlanSessionOption[];
  defaultTarget: WorkPlanSessionOption | null;
  onClose: () => void;
  onSaved: (plan: WorkPlanRecord, mode: 'create' | 'edit') => void;
}

let nextLocalStepKey = 1;

function makeLocalStepKey(): string {
  const key = `local-step-${nextLocalStepKey}`;
  nextLocalStepKey += 1;
  return key;
}

type ProjectMode =
  | { kind: 'auto' }
  | { kind: 'pending_resolve' }
  | { kind: 'custom'; value: string };

function WorkPlanEditorModalBody({
  mode,
  editingPlan,
  availableSessions,
  defaultTarget,
  onClose,
  onSaved,
}: WorkPlanEditorModalBodyProps) {
  const { t } = useTranslation();
  const isEdit = mode === 'edit' && Boolean(editingPlan);
  const validDefaultTarget = defaultTarget?.serverId
    && defaultTarget?.sessionName
    && !isLegacyWorkerSessionKey(defaultTarget.sessionName)
    ? defaultTarget
    : null;
  const createInitialTarget = !isEdit ? validDefaultTarget : null;

  const initialTarget = isEdit
    ? (editingPlan!.serverId && editingPlan!.sessionName
        ? makeTargetValue(editingPlan!.serverId, editingPlan!.sessionName)
        : '')
    : (createInitialTarget
        ? makeTargetValue(createInitialTarget.serverId, createInitialTarget.sessionName)
        : '');

  // Track every step ID that ever existed in this edit session (including deleted ones)
  // so newly added steps can NEVER reuse a deleted step's ID and inherit stale progress.
  const reservedStepIdsRef = useRef<Set<string>>(
    new Set(isEdit ? editingPlan!.steps.map((s) => s.id) : []),
  );

  const [title, setTitle] = useState(isEdit ? editingPlan!.title : '');
  const [goal, setGoal] = useState(isEdit ? editingPlan!.goal : '');
  const [cadence, setCadence] = useState<WorkPlanCadence>(
    isEdit ? editingPlan!.cadence : WORK_PLAN_CADENCES.ONE_SHOT,
  );
  const [status, setStatus] = useState<WorkPlanStatus>(
    isEdit ? editingPlan!.status : WORK_PLAN_STATUSES.PROPOSED,
  );
  const [targetValue, setTargetValue] = useState(initialTarget);
  const [selectedSessionOverride, setSelectedSessionOverride] = useState<WorkPlanSessionOption | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const realInitialSession = (() => {
    const parsed = parseTargetValue(initialTarget);
    if (!parsed) return null;
    return availableSessions.find(
      (s) => s.serverId === parsed.serverId && s.sessionName === parsed.sessionName,
    ) ?? null;
  })();

  const planInitialProject = (editingPlan?.projectName ?? '').trim();

  const [projectMode, setProjectMode] = useState<ProjectMode>(() => {
    if (!isEdit || !editingPlan) return { kind: 'auto' };
    if (editingPlan.serverId && editingPlan.sessionName) {
      if (!realInitialSession) return { kind: 'pending_resolve' };
      const boundProject = (realInitialSession.projectName ?? '').trim();
      if (!planInitialProject) return boundProject ? { kind: 'pending_resolve' } : { kind: 'auto' };
      return planInitialProject === boundProject
        ? { kind: 'auto' }
        : { kind: 'custom', value: planInitialProject };
    }
    return planInitialProject ? { kind: 'custom', value: planInitialProject } : { kind: 'auto' };
  });

  // Resolve once when the originally bound session's real metadata arrives late so
  // matching projects follow naturally (and clear/rebind properly), differing projects
  // latch as custom, and subsequent disconnects cannot revert the resolved mode.
  const effectiveProjectMode: ProjectMode = (() => {
    if (projectMode.kind !== 'pending_resolve' || !realInitialSession) return projectMode;
    const boundProject = (realInitialSession.projectName ?? '').trim();
    if (!planInitialProject) return boundProject ? projectMode : { kind: 'auto' };
    return planInitialProject === boundProject
      ? { kind: 'auto' }
      : { kind: 'custom', value: planInitialProject };
  })();

  useEffect(() => {
    if (projectMode.kind !== 'pending_resolve' || !realInitialSession) return;
    if (effectiveProjectMode.kind !== 'pending_resolve') {
      setProjectMode(effectiveProjectMode);
    }
  }, [projectMode.kind, realInitialSession, effectiveProjectMode]);
  const [tagsText, setTagsText] = useState(isEdit ? editingPlan!.tags.join(', ') : '');
  const [steps, setSteps] = useState<EditableStepRow[]>(() => {
    if (!isEdit) return [];
    return editingPlan!.steps.map((s) => ({
      localKey: makeLocalStepKey(),
      id: s.id,
      isExisting: true,
      title: s.title,
      detail: s.detail ?? '',
    }));
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const statusOptions = isEdit ? WORK_PLAN_STATUS_LIST : CREATE_STATUS_OPTIONS;

  // Preserve both the editing plan's existing binding and defaultTarget in the dropdown
  // even when absent from `availableSessions`.
  const mergedSessionOptions = (() => {
    const out: WorkPlanSessionOption[] = [...availableSessions];
    const pushIfMissing = (opt: WorkPlanSessionOption | null | undefined) => {
      if (!opt?.serverId || !opt?.sessionName) return;
      const exists = out.some(
        (s) => s.serverId === opt.serverId && s.sessionName === opt.sessionName,
      );
      if (!exists) out.unshift(opt);
    };
    if (isEdit && editingPlan?.serverId && editingPlan?.sessionName) {
      pushIfMissing({
        serverId: editingPlan.serverId,
        serverName: editingPlan.serverName,
        sessionName: editingPlan.sessionName,
        sessionLabel: editingPlan.sessionLabel,
        projectName: editingPlan.projectName,
        projectDir: editingPlan.projectDir,
        online: null,
      });
    }
    pushIfMissing(validDefaultTarget);
    return out;
  })();

  const findSessionOption = (value: string): WorkPlanSessionOption | undefined => {
    const parsed = parseTargetValue(value);
    if (!parsed) return undefined;
    if (
      selectedSessionOverride
      && selectedSessionOverride.serverId === parsed.serverId
      && selectedSessionOverride.sessionName === parsed.sessionName
    ) {
      return selectedSessionOverride;
    }
    return mergedSessionOptions.find(
      (opt) => opt.serverId === parsed.serverId && opt.sessionName === parsed.sessionName,
    );
  };

  const selectedSession = findSessionOption(targetValue) ?? null;
  const derivedProjectName = (selectedSession?.projectName ?? '').trim();
  const effectiveProjectValue = effectiveProjectMode.kind === 'custom'
    ? effectiveProjectMode.value
    : effectiveProjectMode.kind === 'pending_resolve'
      ? planInitialProject
      : derivedProjectName;
  const effectiveProjectTrimmed = effectiveProjectMode.kind === 'custom'
    ? (effectiveProjectMode.value.trim() || derivedProjectName)
    : effectiveProjectMode.kind === 'pending_resolve'
      ? planInitialProject
      : derivedProjectName;
  const isProjectOverridden = effectiveProjectMode.kind === 'custom'
    || (effectiveProjectMode.kind === 'pending_resolve' && planInitialProject !== derivedProjectName);

  const validEditBindingHost = isEdit
    && editingPlan?.serverId
    && editingPlan?.sessionName
    && !isLegacyWorkerSessionKey(editingPlan.sessionName)
    ? { serverId: editingPlan.serverId, sessionName: editingPlan.sessionName }
    : null;
  const pickerHostServerId = validEditBindingHost?.serverId ?? validDefaultTarget?.serverId ?? null;
  const pickerHostSessionKey = validEditBindingHost?.sessionName ?? validDefaultTarget?.sessionName ?? null;

  const handleSelectTarget = (session: WorkPlanSessionOption | null) => {
    if (!session) {
      setTargetValue('');
      setSelectedSessionOverride(null);
      if (effectiveProjectMode.kind === 'pending_resolve') {
        setProjectMode(planInitialProject ? { kind: 'custom', value: planInitialProject } : { kind: 'auto' });
      } else if (effectiveProjectMode.kind === 'auto') {
        setProjectMode({ kind: 'auto' });
      }
      return;
    }
    const nextValue = makeTargetValue(session.serverId, session.sessionName);
    if (nextValue !== initialTarget) {
      if (effectiveProjectMode.kind === 'pending_resolve') {
        setProjectMode(planInitialProject ? { kind: 'custom', value: planInitialProject } : { kind: 'auto' });
      } else if (effectiveProjectMode.kind === 'auto') {
        setProjectMode({ kind: 'auto' });
      }
    }
    setTargetValue(nextValue);
    setSelectedSessionOverride(session);
  };

  const handleAddStep = () => {
    if (steps.length >= WORK_PLAN_LIMITS.MAX_STEPS) return;
    const stableId = generateStableStepId(reservedStepIdsRef.current);
    reservedStepIdsRef.current.add(stableId);
    setSteps((prev) => [
      ...prev,
      { localKey: makeLocalStepKey(), id: stableId, isExisting: false, title: '', detail: '' },
    ]);
  };

  const handleUpdateStep = (localKey: string, patch: Partial<Pick<EditableStepRow, 'title' | 'detail'>>) => {
    setSteps((prev) => prev.map((row) => (row.localKey === localKey ? { ...row, ...patch } : row)));
  };

  const handleRemoveStep = (localKey: string) => {
    setSteps((prev) => prev.filter((row) => row.localKey !== localKey));
  };

  const handleMoveStep = (index: number, delta: -1 | 1) => {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= steps.length) return;
    setSteps((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (saving) return;

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError(t('workPlans.titleRequired'));
      return;
    }

    const normalizedSteps: WorkPlanStepInput[] = [];
    for (const row of steps) {
      const stepTitle = row.title.trim();
      const stepDetail = row.detail.trim();
      if (!stepTitle) {
        if (stepDetail) {
          setError(t('workPlans.stepTitleRequired'));
          return;
        }
        continue;
      }
      // Strictly preserve each row's stable `id` and omit `status`/`note` so backend
      // `mergeWorkPlanSteps` retains live execution progress submitted concurrently.
      if (row.isExisting) {
        const orig = editingPlan?.steps.find((s) => s.id === row.id);
        const origDetail = orig?.detail ?? '';
        const stepInput: WorkPlanStepInput = { id: row.id, title: stepTitle };
        if (stepDetail !== origDetail) {
          stepInput.detail = stepDetail;
        }
        normalizedSteps.push(stepInput);
      } else {
        normalizedSteps.push({
          id: row.id,
          title: stepTitle,
          ...(stepDetail ? { detail: stepDetail } : {}),
        });
      }
    }

    const tags = parseTagsInput(tagsText);
    const trimmedGoal = goal.trim();
    const trimmedProjectName = effectiveProjectTrimmed;
    const parsedTarget = parseTargetValue(targetValue);
    const sessionMeta = selectedSession;

    setSaving(true);
    setError(null);
    try {
      if (isEdit && editingPlan) {
        const stepsChanged = (
          normalizedSteps.length !== editingPlan.steps.length
          || normalizedSteps.some((inc, idx) => {
            const orig = editingPlan.steps[idx];
            if (!orig) return true;
            if (inc.id !== orig.id || inc.title !== orig.title) return true;
            return inc.detail !== undefined && inc.detail !== (orig.detail ?? '');
          })
        );

        const nextServerId = parsedTarget ? parsedTarget.serverId : null;
        const nextSessionName = parsedTarget ? parsedTarget.sessionName : null;
        const nextProjectName = trimmedProjectName || null;
        const origServerId = editingPlan.serverId ?? null;
        const origSessionName = editingPlan.sessionName ?? null;
        const origProjectName = editingPlan.projectName ?? null;
        const bindingChanged = (
          nextServerId !== origServerId
          || nextSessionName !== origSessionName
          || nextProjectName !== origProjectName
        );

        const titleChanged = trimmedTitle !== editingPlan.title;
        const goalChanged = trimmedGoal !== editingPlan.goal;
        const cadenceChanged = cadence !== editingPlan.cadence;
        const statusChanged = status !== editingPlan.status;
        const tagsChanged = !sameStringArray(tags, editingPlan.tags);

        if (bindingChanged) {
          const payload: SubmitWorkPlanInput = {
            planId: editingPlan.id,
            ...(titleChanged ? { title: trimmedTitle } : {}),
            ...(goalChanged ? { goal: trimmedGoal } : {}),
            ...(cadenceChanged ? { cadence } : {}),
            ...(statusChanged ? { status } : {}),
            ...(tagsChanged ? { tags } : {}),
            ...(stepsChanged ? { steps: normalizedSteps } : {}),
            serverId: nextServerId,
            serverName: parsedTarget ? (sessionMeta?.serverName ?? null) : null,
            sessionName: nextSessionName,
            sessionLabel: parsedTarget ? (sessionMeta?.sessionLabel ?? sessionMeta?.sessionName ?? null) : null,
            projectDir: parsedTarget ? (sessionMeta?.projectDir ?? null) : null,
            projectName: nextProjectName,
          };
          const res = await submitWorkPlan(payload, editingPlan.serverId);
          onSaved(res.plan, 'edit');
        } else {
          const patch: UpdateWorkPlanInput = {
            ...(titleChanged ? { title: trimmedTitle } : {}),
            ...(goalChanged ? { goal: trimmedGoal } : {}),
            ...(cadenceChanged ? { cadence } : {}),
            ...(statusChanged ? { status } : {}),
            ...(tagsChanged ? { tags } : {}),
            ...(stepsChanged ? { steps: normalizedSteps } : {}),
          };
          if (Object.keys(patch).length === 0) {
            onClose();
            return;
          }
          const updated = await updateWorkPlan(editingPlan.id, patch);
          onSaved(updated, 'edit');
        }
      } else {
        const res = await submitWorkPlan({
          title: trimmedTitle,
          goal: trimmedGoal,
          cadence,
          status,
          steps: normalizedSteps,
          tags,
          ...(parsedTarget
            ? {
                serverId: parsedTarget.serverId,
                serverName: sessionMeta?.serverName ?? null,
                sessionName: parsedTarget.sessionName,
                sessionLabel: sessionMeta?.sessionLabel ?? sessionMeta?.sessionName ?? null,
                projectDir: sessionMeta?.projectDir ?? null,
              }
            : {}),
          ...(trimmedProjectName ? { projectName: trimmedProjectName } : {}),
        });
        onSaved(res.plan, 'create');
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : t('workPlans.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form class="work-plan-modal-panel" role="dialog" aria-modal="true" onSubmit={(e) => { void handleSubmit(e); }}>
      <header class="work-plan-modal-head">
        <h2 class="work-plan-modal-title">
          {isEdit ? t('workPlans.editPlanTitle') : t('workPlans.createPlanTitle')}
        </h2>
        <button
          type="button"
          class="work-report-icon-btn"
          data-testid="work-plan-editor-close"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          ✕
        </button>
      </header>

      <div class="work-plan-modal-body">
        {error && (
          <div class="work-reports-notice is-error" data-testid="work-plan-editor-error" role="alert">
            <span>{error}</span>
          </div>
        )}

        <label class="work-plan-field">
          <span class="work-plan-field-label">{t('workPlans.fieldTitle')}</span>
          <input
            type="text"
            class="work-reports-search"
            data-testid="work-plan-editor-title"
            maxLength={WORK_PLAN_LIMITS.MAX_TITLE_CHARS}
            placeholder={t('workPlans.fieldTitlePlaceholder')}
            value={title}
            onInput={(e) => {
              setTitle((e.currentTarget as HTMLInputElement).value);
              if (error) setError(null);
            }}
          />
        </label>

        <label class="work-plan-field">
          <span class="work-plan-field-label">{t('workPlans.fieldGoal')}</span>
          <textarea
            class="work-report-textarea"
            data-testid="work-plan-editor-goal"
            rows={3}
            maxLength={WORK_PLAN_LIMITS.MAX_GOAL_CHARS}
            placeholder={t('workPlans.fieldGoalPlaceholder')}
            value={goal}
            onInput={(e) => setGoal((e.currentTarget as HTMLTextAreaElement).value)}
          />
        </label>

        <div class="work-plan-field-row">
          <label class="work-plan-field">
            <span class="work-plan-field-label">{t('workPlans.fieldCadence')}</span>
            <select
              class="work-reports-select"
              data-testid="work-plan-editor-cadence"
              value={cadence}
              onChange={(e) => setCadence((e.currentTarget as HTMLSelectElement).value as WorkPlanCadence)}
            >
              {WORK_PLAN_CADENCE_LIST.map((item) => (
                <option key={item} value={item}>{t(`workPlans.cadence_${item}`)}</option>
              ))}
            </select>
          </label>

          <label class="work-plan-field">
            <span class="work-plan-field-label">{t('workPlans.fieldStatus')}</span>
            <select
              class="work-reports-select"
              data-testid="work-plan-editor-status"
              value={status}
              onChange={(e) => setStatus((e.currentTarget as HTMLSelectElement).value as WorkPlanStatus)}
            >
              {statusOptions.map((item) => (
                <option key={item} value={item}>{t(`workPlans.status_${item}`)}</option>
              ))}
            </select>
          </label>
        </div>

        <div class="work-plan-field-row">
          <div class="work-plan-field">
            <span class="work-plan-field-label">{t('workPlans.fieldTargetSession')}</span>
            <AgentSessionPickerTrigger
              selected={selectedSession}
              placeholder={t('workPlans.targetUnbound')}
              disabled={saving}
              testId="work-plan-editor-target"
              clearTestId="work-plan-editor-target-clear"
              onOpen={() => setPickerOpen(true)}
              onClear={() => handleSelectTarget(null)}
            />
          </div>

          <label class="work-plan-field">
            <span class="work-plan-field-label">{t('workPlans.fieldProject')}</span>
            <input
              type="text"
              class="work-reports-search"
              data-testid="work-plan-editor-project"
              maxLength={WORK_PLAN_LIMITS.MAX_PROJECT_NAME_CHARS}
              placeholder={derivedProjectName
                ? t('workPlans.fieldProjectFollowPlaceholder', { project: derivedProjectName })
                : t('workPlans.fieldProjectPlaceholder')}
              value={effectiveProjectValue}
              onInput={(e) => {
                const nextVal = (e.currentTarget as HTMLInputElement).value;
                setProjectMode({ kind: 'custom', value: nextVal });
              }}
            />
            {derivedProjectName && (
              <div class="work-plan-project-hint">
                {isProjectOverridden ? (
                  <button
                    type="button"
                    class="work-plan-project-reset-btn"
                    data-testid="work-plan-editor-project-reset"
                    onClick={() => {
                      setProjectMode({ kind: 'auto' });
                    }}
                  >
                    {t('workPlans.fieldProjectResetFollow', { project: derivedProjectName })}
                  </button>
                ) : (
                  <span data-testid="work-plan-editor-project-following">
                    {t('workPlans.fieldProjectFollowingHint', { project: derivedProjectName })}
                  </span>
                )}
              </div>
            )}
          </label>
        </div>

        <div class="work-plan-field">
          <div class="work-plan-feedback-item-head">
            <span class="work-plan-field-label">{t('workPlans.fieldSteps')}</span>
            <button
              type="button"
              class="work-report-mini-btn"
              data-testid="work-plan-editor-add-step"
              disabled={steps.length >= WORK_PLAN_LIMITS.MAX_STEPS}
              onClick={handleAddStep}
            >
              + {t('workPlans.addStep')}
            </button>
          </div>
          {steps.length === 0 ? (
            <div class="work-report-muted">{t('workPlans.noStepsHint')}</div>
          ) : (
            <div class="work-plan-editor-steps">
              {steps.map((row, idx) => (
                <div key={row.localKey} class="work-plan-editor-step">
                  <div class="work-plan-editor-step-head">
                    <input
                      type="text"
                      class="work-reports-search"
                      data-testid={`work-plan-editor-step-title-${idx}`}
                      maxLength={WORK_PLAN_LIMITS.MAX_STEP_TITLE_CHARS}
                      placeholder={t('workPlans.stepTitlePlaceholder', { index: idx + 1 })}
                      value={row.title}
                      onInput={(e) => handleUpdateStep(row.localKey, {
                        title: (e.currentTarget as HTMLInputElement).value,
                      })}
                    />
                    <button
                      type="button"
                      class="work-report-mini-btn"
                      data-testid={`work-plan-editor-move-up-${idx}`}
                      disabled={idx === 0}
                      aria-label={t('workPlans.moveStepUp')}
                      onClick={() => handleMoveStep(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      class="work-report-mini-btn"
                      data-testid={`work-plan-editor-move-down-${idx}`}
                      disabled={idx === steps.length - 1}
                      aria-label={t('workPlans.moveStepDown')}
                      onClick={() => handleMoveStep(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      class="work-report-mini-btn"
                      data-testid={`work-plan-editor-remove-step-${idx}`}
                      aria-label={t('common.remove')}
                      onClick={() => handleRemoveStep(row.localKey)}
                    >
                      ✕
                    </button>
                  </div>
                  <input
                    type="text"
                    class="work-reports-search"
                    data-testid={`work-plan-editor-step-detail-${idx}`}
                    maxLength={WORK_PLAN_LIMITS.MAX_STEP_DETAIL_CHARS}
                    placeholder={t('workPlans.stepDetailPlaceholder')}
                    value={row.detail}
                    onInput={(e) => handleUpdateStep(row.localKey, {
                      detail: (e.currentTarget as HTMLInputElement).value,
                    })}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        <label class="work-plan-field">
          <span class="work-plan-field-label">{t('workPlans.fieldTags')}</span>
          <input
            type="text"
            class="work-reports-search"
            data-testid="work-plan-editor-tags"
            placeholder={t('workPlans.fieldTagsPlaceholder')}
            value={tagsText}
            onInput={(e) => setTagsText((e.currentTarget as HTMLInputElement).value)}
          />
        </label>
      </div>

      <footer class="work-plan-modal-foot">
        <button
          type="button"
          class="work-report-btn"
          data-testid="work-plan-editor-cancel"
          disabled={saving}
          onClick={onClose}
        >
          {t('common.cancel')}
        </button>
        <button
          type="submit"
          class="work-report-btn is-primary"
          data-testid="work-plan-editor-save"
          disabled={saving}
        >
          {saving ? t('common.saving') : (isEdit ? t('common.save') : t('workPlans.createAction'))}
        </button>
      </footer>
      <AgentSessionPickerModal
        open={pickerOpen}
        hostServerId={pickerHostServerId}
        hostSessionKey={pickerHostSessionKey}
        availableSessions={mergedSessionOptions}
        selectedTarget={selectedSession ? { serverId: selectedSession.serverId, sessionName: selectedSession.sessionName } : null}
        testIdPrefix="work-plan-editor-picker"
        onSelect={handleSelectTarget}
        onClose={() => setPickerOpen(false)}
      />
    </form>
  );
}

export function WorkPlanEditorModal({
  open,
  mode,
  editingPlan = null,
  availableSessions = [],
  defaultTarget = null,
  onClose,
  onSaved,
}: WorkPlanEditorModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (hasOpenAgentSessionPicker()) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, open]);

  return (
    <div
      class={`work-plan-modal-backdrop${open ? ' is-open' : ''}`}
      data-testid="work-plan-editor-modal"
      aria-hidden={!open}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {open && (
        <WorkPlanEditorModalBody
          key={`${mode}-${editingPlan?.id ?? 'new'}`}
          mode={mode}
          editingPlan={editingPlan}
          availableSessions={availableSessions}
          defaultTarget={defaultTarget}
          onClose={onClose}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}
