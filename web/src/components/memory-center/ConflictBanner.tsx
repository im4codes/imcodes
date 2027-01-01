import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { IMPORTANT_MEMORY_MAX_CONTENT_CHARS, IMPORTANT_MEMORY_MAX_TITLE_CHARS, IMPORTANT_MEMORY_TIERS, type ImportantMemoryRecord } from '@shared/important-memory.js';
import { IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS, type ConflictGroupSummary } from '@shared/important-memory-compaction.js';
import type { ImportantMemoryMutationOptions } from './important-memory-api.js';
import { resolveConflictGroupApi, type CompactionApiError } from './important-memory-compaction-api.js';

export interface ConflictBannerProps {
  groups: readonly ConflictGroupSummary[];
  mutationOpts: ImportantMemoryMutationOptions;
  /** Canonical active scope token; resets drafts & rejects stale actions across switches. */
  scopeToken?: string;
  onError?: (msg: string) => void;
  onResolved?: () => void;
}

interface MergeDraft {
  groupId: string;
  title: string;
  content: string;
  category: string;
  topicKey: string;
}

/**
 * Pinned top-of-list banner for complete unresolved memory conflict groups.
 * Loaded independently of list pagination/filters, preserves real chronological
 * newer/older order, and sends `expectedMembers` so stale resolutions fail safely.
 */
export function ConflictBanner({ groups, mutationOpts, scopeToken = '', onError, onResolved }: ConflictBannerProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const [busyGroup, setBusyGroup] = useState<string | null>(null);
  const [mergeDraft, setMergeDraft] = useState<MergeDraft | null>(null);
  const scopeTokenRef = useRef(scopeToken);
  scopeTokenRef.current = scopeToken;
  const prevScopeTokenRef = useRef(scopeToken);

  useEffect(() => {
    if (prevScopeTokenRef.current !== scopeToken) {
      prevScopeTokenRef.current = scopeToken;
      setMergeDraft(null);
      setBusyGroup(null);
    }
  }, [scopeToken]);

  const normalizedGroups = useMemo(() => (
    groups
      .filter((g) => Array.isArray(g.members) && g.members.length >= 2)
      .map((g) => ({
        groupId: g.groupId,
        rows: [...g.members].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt) || b.id.localeCompare(a.id)),
      }))
  ), [groups]);

  if (normalizedGroups.length === 0) return null;

  const formatErr = (err: unknown): string => {
    const code = (err as CompactionApiError | undefined)?.errorCode;
    if (code === 'conflict_members_changed') return t('memoryCenter.compaction.errConflictChanged');
    if (code === 'important_memory_field_too_long') return t('memoryCenter.compaction.errTooLong');
    return t('memoryCenter.actionFailed');
  };

  const handleKeepOne = async (groupId: string, keepId: string, rows: readonly ImportantMemoryRecord[]) => {
    const activeToken = scopeTokenRef.current;
    if (activeToken !== scopeToken) return;
    setBusyGroup(groupId);
    try {
      await resolveConflictGroupApi(
        groupId,
        {
          resolution: IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS.KEEP_ONE,
          keepId,
          expectedMembers: rows.map((r) => ({ id: r.id, updatedAt: r.updatedAt })),
        },
        mutationOpts,
      );
      if (activeToken !== scopeTokenRef.current) return;
      if (mergeDraft?.groupId === groupId) setMergeDraft(null);
      onResolved?.();
    } catch (err) {
      if (activeToken !== scopeTokenRef.current) return;
      onError?.(formatErr(err));
    } finally {
      if (activeToken === scopeTokenRef.current) setBusyGroup(null);
    }
  };

  const openMerge = (groupId: string, rows: readonly ImportantMemoryRecord[]) => {
    const newest = rows[0]!;
    const mergedContent = rows.map((r) => r.content.trim()).filter(Boolean).join('\n');
    setMergeDraft({
      groupId,
      title: newest.title,
      content: mergedContent,
      category: newest.category,
      topicKey: newest.topicKey ?? '',
    });
  };

  const handleSaveMerge = async (e: Event, rows: readonly ImportantMemoryRecord[]) => {
    e.preventDefault();
    const activeToken = scopeTokenRef.current;
    if (activeToken !== scopeToken) return;
    if (!mergeDraft || !mergeDraft.title.trim() || !mergeDraft.content.trim()) return;
    if ([...mergeDraft.title.trim()].length > IMPORTANT_MEMORY_MAX_TITLE_CHARS || [...mergeDraft.content.trim()].length > IMPORTANT_MEMORY_MAX_CONTENT_CHARS) {
      onError?.(t('memoryCenter.compaction.errTooLong'));
      return;
    }
    setBusyGroup(mergeDraft.groupId);
    try {
      await resolveConflictGroupApi(
        mergeDraft.groupId,
        {
          resolution: IMPORTANT_MEMORY_CONFLICT_RESOLUTIONS.MERGE,
          expectedMembers: rows.map((r) => ({ id: r.id, updatedAt: r.updatedAt })),
          merged: {
            title: mergeDraft.title.trim(),
            content: mergeDraft.content.trim(),
            category: mergeDraft.category,
            topicKey: mergeDraft.topicKey.trim() || null,
            tier: rows.some((r) => r.tier === IMPORTANT_MEMORY_TIERS.ALWAYS)
              ? IMPORTANT_MEMORY_TIERS.ALWAYS
              : IMPORTANT_MEMORY_TIERS.ON_DEMAND,
          },
        },
        mutationOpts,
      );
      if (activeToken !== scopeTokenRef.current) return;
      setMergeDraft(null);
      onResolved?.();
    } catch (err) {
      if (activeToken !== scopeTokenRef.current) return;
      onError?.(formatErr(err));
    } finally {
      if (activeToken === scopeTokenRef.current) setBusyGroup(null);
    }
  };

  return (
    <section
      class="mc-conflict-banner"
      data-testid="mc-conflict-banner"
      role="region"
      aria-label={t('memoryCenter.conflict.bannerTitle', { count: normalizedGroups.length })}
    >
      <button
        type="button"
        class="mc-conflict-header"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
      >
        <span class="mc-conflict-title">
          {t('memoryCenter.conflict.bannerTitle', { count: normalizedGroups.length })}
        </span>
        <span class="mc-conflict-toggle">{expanded ? '▾' : '▸'}</span>
      </button>

      {expanded && (
        <div class="mc-conflict-groups">
          {normalizedGroups.map(({ groupId, rows }) => {
            const newest = rows[0]!;
            const oldest = rows[rows.length - 1]!;
            const isBusy = busyGroup === groupId;
            const isMerging = mergeDraft?.groupId === groupId;
            return (
              <div key={groupId} class="mc-conflict-group" data-testid="mc-conflict-group">
                <div class="mc-conflict-sides">
                  {rows.map((row, idx) => (
                    <div key={row.id} class="mc-conflict-side">
                      <div class="mc-conflict-side-head">
                        <span class={`mc-badge${idx === 0 ? ' mc-badge-always' : ' mc-badge-muted'}`}>
                          {idx === 0
                            ? t('memoryCenter.conflict.newerBadge')
                            : idx === rows.length - 1
                              ? t('memoryCenter.conflict.olderBadge')
                              : `#${idx + 1}`}
                        </span>
                        {row.locked && <span class="mc-badge mc-badge-locked">🔒 {t('memoryCenter.locked')}</span>}
                        <span class="mc-conflict-side-title">{row.title}</span>
                      </div>
                      <p class="mc-conflict-side-content">{row.content}</p>
                      {rows.length > 2 && !isMerging && (
                        <button
                          type="button"
                          class="mc-btn mc-btn-ghost mc-btn-xs"
                          disabled={isBusy}
                          onClick={() => { void handleKeepOne(groupId, row.id, rows); }}
                        >
                          {t('memoryCenter.conflict.keepThis')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                {isMerging ? (
                  <form class="mc-conflict-merge-form" onSubmit={(e) => { void handleSaveMerge(e, rows); }}>
                    <input
                      type="text"
                      class="mc-input"
                      data-testid="mc-conflict-merge-title"
                      value={mergeDraft.title}
                      onInput={(e) => setMergeDraft({ ...mergeDraft, title: (e.currentTarget as HTMLInputElement).value })}
                      required
                    />
                    <textarea
                      class="mc-textarea"
                      rows={3}
                      data-testid="mc-conflict-merge-content"
                      value={mergeDraft.content}
                      onInput={(e) => setMergeDraft({ ...mergeDraft, content: (e.currentTarget as HTMLTextAreaElement).value })}
                      required
                    />
                    <div class="mc-conflict-actions">
                      <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" disabled={isBusy} onClick={() => setMergeDraft(null)}>
                        {t('common.cancel', 'Cancel')}
                      </button>
                      <button type="submit" class="mc-btn mc-btn-primary mc-btn-xs" disabled={isBusy} data-testid="mc-conflict-merge-submit">
                        {t('memoryCenter.conflict.saveMerged')}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div class="mc-conflict-actions">
                    <button
                      type="button"
                      class="mc-btn mc-btn-secondary mc-btn-xs"
                      disabled={isBusy}
                      data-testid="mc-conflict-keep-new"
                      onClick={() => { void handleKeepOne(groupId, newest.id, rows); }}
                    >
                      {t('memoryCenter.conflict.keepNewer')}
                    </button>
                    <button
                      type="button"
                      class="mc-btn mc-btn-ghost mc-btn-xs"
                      disabled={isBusy}
                      data-testid="mc-conflict-keep-old"
                      onClick={() => { void handleKeepOne(groupId, oldest.id, rows); }}
                    >
                      {t('memoryCenter.conflict.keepOlder')}
                    </button>
                    <button
                      type="button"
                      class="mc-btn mc-btn-primary mc-btn-xs"
                      disabled={isBusy}
                      data-testid="mc-conflict-merge-open"
                      onClick={() => openMerge(groupId, rows)}
                    >
                      {t('memoryCenter.conflict.mergeSave')}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
