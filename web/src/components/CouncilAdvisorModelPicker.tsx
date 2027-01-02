/**
 * Inline expandable model switcher for an Advisory Council advisor card.
 * Reuses the live logged-in provider/model option list produced by
 * `buildAvailableCouncilModels` and always keeps the slot's current model
 * selectable even while loading or offline.
 */
import { useEffect, useMemo, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import type { AdvisoryCouncilSlotConfig } from '@shared/advisory-council.js';
import type { AdvisoryCouncilModelOption } from './AdvisoryCouncilSettingsSection.js';
import type { DepartmentCouncilAvailabilityStatus } from './opc/opc-council-models.js';

export function encodeCouncilModelKey(agentType?: string, model?: string): string {
  const a = agentType?.trim() ?? '';
  const m = model?.trim() ?? '';
  if (!a && !m) return '';
  return `${a}\0${m}`;
}

export function decodeCouncilModelKey(raw: string): { agentType: string; model: string } | null {
  if (!raw) return null;
  const idx = raw.indexOf('\0');
  if (idx < 0) return null;
  const agentType = raw.slice(0, idx).trim();
  const model = raw.slice(idx + 1).trim();
  if (!agentType || !model) return null;
  return { agentType, model };
}

export interface CouncilAdvisorModelPickerProps {
  slot: AdvisoryCouncilSlotConfig;
  availableModels: readonly AdvisoryCouncilModelOption[];
  availabilityStatus: DepartmentCouncilAvailabilityStatus;
  busy?: boolean;
  globalDisabled?: boolean;
  onApply: (next: { agentType: string; model: string; label: string }) => void;
  onCancel: () => void;
}

export function CouncilAdvisorModelPicker({
  slot,
  availableModels,
  availabilityStatus,
  busy = false,
  globalDisabled = false,
  onApply,
  onCancel,
}: CouncilAdvisorModelPickerProps) {
  const { t } = useTranslation();
  const currentKey = encodeCouncilModelKey(slot.agentType, slot.model);
  const [selectedKey, setSelectedKey] = useState(currentKey);

  useEffect(() => {
    setSelectedKey(currentKey);
  }, [currentKey, slot.slotId, slot.sessionName]);

  const options = useMemo(() => {
    const out: Array<{ key: string; agentType: string; model: string; label: string; isCurrent: boolean }> = [];
    const seen = new Set<string>();
    const currentLabelBase = [slot.agentType, slot.model].filter(Boolean).join(' · ');
    if (currentKey && currentLabelBase) {
      seen.add(currentKey);
      out.push({
        key: currentKey,
        agentType: slot.agentType ?? '',
        model: slot.model ?? '',
        label: currentLabelBase,
        isCurrent: true,
      });
    }
    for (const opt of availableModels) {
      const k = encodeCouncilModelKey(opt.agentType, opt.model);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push({
        key: k,
        agentType: opt.agentType,
        model: opt.model,
        label: opt.label,
        isCurrent: k === currentKey,
      });
    }
    return out;
  }, [availableModels, currentKey, slot.agentType, slot.model]);

  const isSelectedKeyPresent = options.some((o) => o.key === selectedKey);
  const effectiveKey = isSelectedKeyPresent ? selectedKey : currentKey;

  useEffect(() => {
    if (!isSelectedKeyPresent && selectedKey !== currentKey) {
      setSelectedKey(currentKey);
    }
  }, [currentKey, isSelectedKeyPresent, selectedKey]);

  const isControlsDisabled = busy || globalDisabled;
  const parsedSelected = decodeCouncilModelKey(effectiveKey);
  const selectedOption = options.find((o) => o.key === effectiveKey);
  const canApply = Boolean(
    availabilityStatus === 'ready'
    && selectedOption
    && parsedSelected
    && effectiveKey !== currentKey
    && !isControlsDisabled,
  );
  const selectedLabel = selectedOption?.label
    ?? (parsedSelected ? `${parsedSelected.agentType} · ${parsedSelected.model}` : '');

  return (
    <div
      class="council-advisor-model-picker"
      data-testid={`council-modal-model-picker-${slot.slotId}`}
    >
      <div class="council-advisor-model-picker-row">
        <select
          class="council-advisor-model-select"
          aria-label={t('advisoryCouncil.modal.modelPickerLabel')}
          data-testid={`council-modal-model-select-${slot.slotId}`}
          value={effectiveKey}
          disabled={isControlsDisabled || availabilityStatus !== 'ready' || options.length === 0}
          onChange={(e) => setSelectedKey((e.target as HTMLSelectElement).value)}
        >
          {options.map((opt) => (
            <option key={opt.key} value={opt.key}>
              {opt.isCurrent
                ? `${opt.label} ${t('advisoryCouncil.modal.modelPickerCurrentSuffix')}`
                : opt.label}
            </option>
          ))}
        </select>
        <div class="council-advisor-model-picker-actions">
          <button
            type="button"
            class="quick-collab-btn is-primary"
            disabled={!canApply}
            data-testid={`council-modal-model-save-${slot.slotId}`}
            onClick={() => {
              if (!canApply || !parsedSelected) return;
              onApply({ ...parsedSelected, label: selectedLabel });
            }}
          >
            {busy ? t('common.loading') : t('advisoryCouncil.modal.modelPickerApply')}
          </button>
          <button
            type="button"
            class="quick-collab-btn"
            disabled={isControlsDisabled}
            data-testid={`council-modal-model-cancel-${slot.slotId}`}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
      {availabilityStatus === 'loading' && (
        <div class="council-advisor-model-hint" role="status" data-testid={`council-modal-model-loading-${slot.slotId}`}>
          {t('common.loading')}
        </div>
      )}
      {availabilityStatus === 'empty' && (
        <div class="council-advisor-model-hint" role="status" data-testid={`council-modal-model-empty-${slot.slotId}`}>
          {t('advisoryCouncil.modal.modelPickerEmpty')}
        </div>
      )}
      {availabilityStatus === 'unavailable' && (
        <div class="council-advisor-model-hint" role="status" data-testid={`council-modal-model-unavailable-${slot.slotId}`}>
          {t('advisoryCouncil.modal.modelPickerUnavailable')}
        </div>
      )}
    </div>
  );
}
