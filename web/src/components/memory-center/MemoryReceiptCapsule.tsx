import { useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_TIERS,
  type ImportantMemoryReceiptPayload,
  type ImportantMemoryTier,
} from '@shared/important-memory.js';
import { deleteImportantMemoryApi, patchImportantMemory } from './important-memory-api.js';
import { openMemoryCenterPanel } from './memory-center-store.js';

export interface MemoryReceiptCapsuleProps {
  payload: Record<string, unknown>;
  serverId?: string | null;
  accountUserId?: string | null;
  sharedSession?: boolean;
}

/**
 * Compact clickable inline receipt capsule rendered under assistant messages
 * whenever `memory_manage` creates, updates, deletes, or restores a memory.
 */
export function MemoryReceiptCapsule({
  payload,
  serverId,
  accountUserId,
  sharedSession = false,
}: MemoryReceiptCapsuleProps) {
  const { t } = useTranslation();
  const data = payload as unknown as ImportantMemoryReceiptPayload;
  const [locked, setLocked] = useState(Boolean(data.locked));
  const [tier, setTier] = useState<ImportantMemoryTier>(
    data.tier === IMPORTANT_MEMORY_TIERS.ON_DEMAND ? IMPORTANT_MEMORY_TIERS.ON_DEMAND : IMPORTANT_MEMORY_TIERS.ALWAYS,
  );
  const [deleted, setDeleted] = useState(data.operation === 'delete');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mutationOpts = {
    serverId: serverId ?? null,
    accountUserId: accountUserId ?? null,
    sharedSession,
  };

  const scopeLabel = data.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER
    ? t('memoryCenter.scopeUser')
    : data.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT
      ? (data.scopeLabel || t('memoryCenter.scopeOrgUnit'))
      : (data.scopeLabel || t('memoryCenter.scopeProject'));

  const tierLabel = tier === IMPORTANT_MEMORY_TIERS.ALWAYS
    ? t('memoryCenter.tierAlways')
    : t('memoryCenter.tierOnDemand');

  const verbLabel = deleted
    ? t('memoryCenter.receiptRemoved')
    : data.operation === 'update'
      ? t('memoryCenter.receiptUpdated')
      : data.operation === 'restore'
        ? t('memoryCenter.receiptRestored')
        : t('memoryCenter.receiptSaved');

  const handleOpenEdit = () => {
    openMemoryCenterPanel({
      tab: 'important',
      scopeType: data.scopeType,
      scopeId: data.scopeId,
      ...(data.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT ? { projectKey: data.scopeId } : {}),
      ...(data.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT ? { orgUnitId: data.scopeId } : {}),
      focusMemoryId: data.memoryId,
      serverId: serverId ?? null,
      accountUserId: accountUserId ?? null,
      sharedSession,
    });
  };

  const handleToggleLock = async () => {
    if (busy || deleted) return;
    setBusy(true);
    setError(null);
    try {
      const nextLocked = !locked;
      await patchImportantMemory(data.memoryId, { locked: nextLocked }, mutationOpts);
      setLocked(nextLocked);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleTier = async () => {
    if (busy || deleted) return;
    setBusy(true);
    setError(null);
    try {
      const nextTier: ImportantMemoryTier = tier === IMPORTANT_MEMORY_TIERS.ALWAYS
        ? IMPORTANT_MEMORY_TIERS.ON_DEMAND
        : IMPORTANT_MEMORY_TIERS.ALWAYS;
      await patchImportantMemory(data.memoryId, { tier: nextTier }, mutationOpts);
      setTier(nextTier);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (busy || deleted) return;
    setBusy(true);
    setError(null);
    try {
      await deleteImportantMemoryApi(data.memoryId, mutationOpts);
      setDeleted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      class={`memory-receipt-capsule${deleted ? ' is-deleted' : ''}${locked ? ' is-locked' : ''}`}
      data-testid="memory-receipt-capsule"
      data-memory-id={data.memoryId}
    >
      <button
        type="button"
        class="memory-receipt-main"
        onClick={handleOpenEdit}
        title={t('memoryCenter.receiptOpenTooltip')}
      >
        <span class="memory-receipt-icon" aria-hidden="true">{locked ? '🔒' : '✦'}</span>
        <span class="memory-receipt-summary">
          <span class="memory-receipt-prefix">{t('memoryCenter.receiptPrefix', { verb: verbLabel, scope: scopeLabel })}</span>
          <span class="memory-receipt-sep">·</span>
          <span class="memory-receipt-tier">{tierLabel}</span>
          <span class="memory-receipt-sep">：</span>
          <span class="memory-receipt-title">{data.title}</span>
        </span>
      </button>
      {!deleted && (
        <div class="memory-receipt-actions">
          <button
            type="button"
            class="memory-receipt-btn"
            disabled={busy}
            onClick={handleOpenEdit}
          >
            {t('memoryCenter.edit')}
          </button>
          <button
            type="button"
            class="memory-receipt-btn"
            disabled={busy}
            onClick={() => { void handleToggleLock(); }}
          >
            {locked ? t('memoryCenter.unlock') : t('memoryCenter.lock')}
          </button>
          <button
            type="button"
            class="memory-receipt-btn"
            disabled={busy}
            onClick={() => { void handleToggleTier(); }}
          >
            {tier === IMPORTANT_MEMORY_TIERS.ALWAYS ? t('memoryCenter.demoteOnDemand') : t('memoryCenter.promoteAlways')}
          </button>
          <button
            type="button"
            class="memory-receipt-btn is-danger"
            disabled={busy}
            onClick={() => { void handleDelete(); }}
          >
            {t('memoryCenter.delete')}
          </button>
        </div>
      )}
      {error && <span class="memory-receipt-error" role="alert">{error}</span>}
    </div>
  );
}
