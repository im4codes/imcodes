import { useEffect, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  WORK_PLAN_CADENCES,
  WORK_PLAN_CADENCE_LIST,
  WORK_PLAN_LIMITS,
  WORK_PLAN_STATUSES,
  WORK_PLAN_STATUS_LIST,
  type WorkPlanCadence,
  type WorkPlanRecord,
  type WorkPlanStatus,
  type WorkPlanStepInput,
} from '@shared/work-plans.js';
import {
  submitWorkPlan,
  updateWorkPlan,
  type WorkPlanSessionOption,
} from '../api/work-plans.js';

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
  id?: string;
  title: string;
  detail: string;
  status?: WorkPlanStepInput['status'];
  note?: string;
}

const CREATE_STATUS_OPTIONS: readonly WorkPlanStatus[] = [
  WORK_PLAN_STATUSES.PROPOSED,
  WORK_PLAN_STATUSES.DRAFT,
  WORK_PLAN_STATUSES.ACTIVE,
];

function makeTargetValue(serverId: string, sessionName: string): string {
  return `${serverId}\u0000${sessionName}`;
}

function parseTargetValue(value: string): { serverId: string; sessionName: string } | null {
  if (!value) return null;
  const idx = value.indexOf('\u0000');
  if (idx <= 0) return null;
  const serverId = value.slice(0, idx).trim();
  const sessionName = value.slice(idx + 1).trim();
  if (!serverId || !sessionName) return null;
  return { serverId, sessionName };
}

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

  const initialTarget = !isEdit && defaultTarget?.serverId && defaultTarget?.sessionName
    ? makeTargetValue(defaultTarget.serverId, defaultTarget.sessionName)
    : '';

  const [title, setTitle] = useState(isEdit ? editingPlan!.title : '');
  const [goal, setGoal] = useState(isEdit ? editingPlan!.goal : '');
  const [cadence, setCadence] = useState<WorkPlanCadence>(
    isEdit ? editingPlan!.cadence : WORK_PLAN_CADENCES.ONE_SHOT,
  );
  const [status, setStatus] = useState<WorkPlanStatus>(
    isEdit ? editingPlan!.status : WORK_PLAN_STATUSES.PROPOSED,
  );
  const [targetValue, setTargetValue] = useState(initialTarget);
  const [projectName, setProjectName] = useState(
    isEdit ? (editingPlan!.projectName ?? '') : (defaultTarget?.projectName ?? ''),
  );
  const [tagsText, setTagsText] = useState(isEdit ? editingPlan!.tags.join(', ') : '');
  const [steps, setSteps] = useState<EditableStepRow[]>(() => {
    if (!isEdit) return [];
    return editingPlan!.steps.map((s) => ({
      localKey: makeLocalStepKey(),
      id: s.id,
      title: s.title,
      detail: s.detail ?? '',
      status: s.status,
      note: s.note,
    }));
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const statusOptions = isEdit ? WORK_PLAN_STATUS_LIST : CREATE_STATUS_OPTIONS;

  const findSessionOption = (value: string): WorkPlanSessionOption | undefined => {
    const parsed = parseTargetValue(value);
    if (!parsed) return undefined;
    return availableSessions.find(
      (opt) => opt.serverId === parsed.serverId && opt.sessionName === parsed.sessionName,
    ) ?? (
      defaultTarget
      && defaultTarget.serverId === parsed.serverId
      && defaultTarget.sessionName === parsed.sessionName
        ? defaultTarget
        : undefined
    );
  };

  // Ensure the default target appears in the dropdown even if absent from `availableSessions`.
  const mergedSessionOptions = (() => {
    const out: WorkPlanSessionOption[] = [...availableSessions];
    if (defaultTarget?.serverId && defaultTarget?.sessionName) {
      const exists = out.some(
        (s) => s.serverId === defaultTarget.serverId && s.sessionName === defaultTarget.sessionName,
      );
      if (!exists) out.unshift(defaultTarget);
    }
    return out;
  })();

  const handleAddStep = () => {
    if (steps.length >= WORK_PLAN_LIMITS.MAX_STEPS) return;
    setSteps((prev) => [...prev, { localKey: makeLocalStepKey(), title: '', detail: '' }]);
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

    const usedIds = new Set<string>();
    const normalizedSteps: WorkPlanStepInput[] = [];
    for (let i = 0; i < steps.length; i += 1) {
      const row = steps[i];
      const stepTitle = row.title.trim();
      const stepDetail = row.detail.trim();
      if (!stepTitle) {
        if (stepDetail) {
          setError(t('workPlans.stepTitleRequired'));
          return;
        }
        continue;
      }
      let stepId = row.id?.trim() || '';
      if (!stepId || usedIds.has(stepId)) {
        let candidate = i + 1;
        while (usedIds.has(`step-${candidate}`)) candidate += 1;
        stepId = `step-${candidate}`;
      }
      usedIds.add(stepId);
      normalizedSteps.push({
        id: stepId,
        title: stepTitle,
        detail: stepDetail,
        ...(row.status ? { status: row.status } : {}),
        ...(row.note !== undefined ? { note: row.note } : {}),
      });
    }

    const tags = parseTagsInput(tagsText);
    setSaving(true);
    setError(null);
    try {
      if (isEdit && editingPlan) {
        const updated = await updateWorkPlan(editingPlan.id, {
          title: trimmedTitle,
          goal: goal.trim(),
          cadence,
          status,
          steps: normalizedSteps,
          tags,
        });
        onSaved(updated, 'edit');
      } else {
        const parsedTarget = parseTargetValue(targetValue);
        const sessionMeta = findSessionOption(targetValue);
        const res = await submitWorkPlan({
          title: trimmedTitle,
          goal: goal.trim(),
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
          ...(projectName.trim() ? { projectName: projectName.trim() } : {}),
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

        {!isEdit ? (
          <div class="work-plan-field-row">
            <label class="work-plan-field">
              <span class="work-plan-field-label">{t('workPlans.fieldTargetSession')}</span>
              <select
                class="work-reports-select"
                data-testid="work-plan-editor-target"
                value={targetValue}
                onChange={(e) => {
                  const next = (e.currentTarget as HTMLSelectElement).value;
                  setTargetValue(next);
                  const meta = findSessionOption(next);
                  if (meta?.projectName) {
                    setProjectName(meta.projectName);
                  }
                }}
              >
                <option value="">{t('workPlans.targetUnbound')}</option>
                {mergedSessionOptions.map((opt) => {
                  const val = makeTargetValue(opt.serverId, opt.sessionName);
                  const labelParts = [
                    opt.serverName || opt.serverId,
                    opt.projectName,
                    opt.sessionLabel || opt.sessionName,
                  ].filter(Boolean);
                  return (
                    <option key={val} value={val}>{labelParts.join(' · ')}</option>
                  );
                })}
              </select>
            </label>

            <label class="work-plan-field">
              <span class="work-plan-field-label">{t('workPlans.fieldProject')}</span>
              <input
                type="text"
                class="work-reports-search"
                data-testid="work-plan-editor-project"
                maxLength={WORK_PLAN_LIMITS.MAX_PROJECT_NAME_CHARS}
                placeholder={t('workPlans.fieldProjectPlaceholder')}
                value={projectName}
                onInput={(e) => setProjectName((e.currentTarget as HTMLInputElement).value)}
              />
            </label>
          </div>
        ) : (
          <div class="work-plan-field">
            <span class="work-plan-field-label">{t('workPlans.fieldTargetSession')}</span>
            <div class="work-report-muted">
              {[editingPlan?.serverName || editingPlan?.serverId, editingPlan?.projectName, editingPlan?.sessionLabel || editingPlan?.sessionName]
                .filter(Boolean)
                .join(' · ') || t('workPlans.targetUnbound')}
            </div>
          </div>
        )}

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
                      disabled={idx === 0}
                      aria-label={t('workPlans.moveStepUp')}
                      onClick={() => handleMoveStep(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      class="work-report-mini-btn"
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
  const [openKey, setOpenKey] = useState(0);

  useEffect(() => {
    if (open) setOpenKey((n) => n + 1);
  }, [open, mode, editingPlan?.id]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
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
          key={`${mode}-${editingPlan?.id ?? 'new'}-${openKey}`}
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
