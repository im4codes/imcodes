import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
  IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS,
  IMPORTANT_MEMORY_CATEGORIES,
  IMPORTANT_MEMORY_SCOPE_TYPES,
  IMPORTANT_MEMORY_TIERS,
  computeEffectiveAlwaysBudget,
  estimateImportantMemoryItemTokens,
  estimateMemoryTokens,
  exportImportantMemoriesMarkdown,
  selectEffectiveAlwaysMemories,
  type ImportantMemoryRecord,
  type ImportantMemoryScopeType,
  type ImportantMemorySimilarityHint,
  type ImportantMemoryTier,
} from '@shared/important-memory.js';
import { SESSION_IDENTITY_SCOPES, sessionIdentitySessionKey } from '@shared/session-identity.js';
import { resolveOrgUnitAncestorChain, resolveSessionOrgUnitId } from '@shared/org-units.js';
import { fetchSessionIdentityProfile } from '../../api.js';
import { saveBlobViaDownloadAnchor } from '../../browser-download.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import {
  createImportantMemory,
  deleteImportantMemoryApi,
  fetchAllActiveImportantMemories,
  fetchImportantMemories,
  patchImportantMemory,
  restoreImportantMemoryApi,
  subscribeImportantMemoriesUpdated,
} from './important-memory-api.js';
import { ConflictBanner } from './ConflictBanner.js';
import {
  CompactionStatusPanels,
  CompactionToolbarButtons,
  useCompactionController,
} from './CompactionControls.js';
import { fetchConflictGroupsApi } from './important-memory-compaction-api.js';
import type { ConflictGroupSummary } from '@shared/important-memory-compaction.js';

export interface ImportantMemoryTabProps {
  initialScopeType: ImportantMemoryScopeType;
  initialScopeId: string;
  projectKey: string | null;
  canonicalProjectKey?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  orgUnitId: string | null;
  orgUnitIds: readonly string[];
  focusMemoryId: string | null;
  onConsumeFocusMemoryId?: () => void;
  serverId: string | null;
  sharedSession?: boolean;
  accountUserId?: string | null;
  identityTokens?: number;
  onDirtyChange?: (dirty: boolean) => void;
}

interface EditorState {
  mode: 'create' | 'edit';
  id?: string;
  scopeType: ImportantMemoryScopeType;
  scopeId: string;
  title: string;
  content: string;
  category: string;
  topicKey: string;
  tier: ImportantMemoryTier;
  locked: boolean;
  snapshot: string;
}

function editorSnapshot(e: Omit<EditorState, 'snapshot'>): string {
  return JSON.stringify([e.scopeType, e.scopeId, e.title, e.content, e.category, e.topicKey, e.tier, e.locked]);
}

function downloadMarkdown(filename: string, text: string): void {
  saveBlobViaDownloadAnchor(new Blob([text], { type: 'text/markdown;charset=utf-8' }), filename);
}

export function ImportantMemoryTab({
  initialScopeType,
  initialScopeId,
  projectKey,
  canonicalProjectKey = null,
  sessionName = null,
  parentSession = null,
  orgUnitId,
  orgUnitIds,
  focusMemoryId,
  onConsumeFocusMemoryId,
  serverId,
  sharedSession = false,
  accountUserId = null,
  identityTokens: identityTokensProp,
  onDirtyChange,
}: ImportantMemoryTabProps) {
  const { t } = useTranslation();
  const orgState = useOrgUnitsSnapshot({ accountUserId });
  const orgUnits = orgState.units;
  const orgBindings = orgState.bindings;

  // Separate effective IDs per scope so switching tabs never leaks one scope's ID into another.
  const defaultProjectKey = projectKey?.trim()
    || (initialScopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT ? initialScopeId.trim() : '');
  const resolvedBoundOrgUnitId = useMemo(() => (
    resolveSessionOrgUnitId(orgBindings, {
      serverId: serverId ?? null,
      sessionName: sessionName ?? null,
      parentSession: parentSession ?? null,
      projectKey: defaultProjectKey || null,
      canonicalProjectKey: canonicalProjectKey?.trim() || null,
    })
  ), [orgBindings, serverId, sessionName, parentSession, defaultProjectKey, canonicalProjectKey]);
  const defaultOrgUnitId = orgUnitId?.trim()
    || (initialScopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT ? initialScopeId.trim() : '')
    || resolvedBoundOrgUnitId
    || '';

  const [scopeType, setScopeType] = useState<ImportantMemoryScopeType>(
    sharedSession && initialScopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER
      ? (defaultProjectKey ? IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT : IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT)
      : initialScopeType,
  );
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(defaultProjectKey);
  const [selectedOrgUnitId, setSelectedOrgUnitId] = useState<string>(defaultOrgUnitId);
  const [showInherited, setShowInherited] = useState(true);
  const [viewTrash, setViewTrash] = useState(false);
  const [tierFilter, setTierFilter] = useState<'all' | ImportantMemoryTier>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [items, setItems] = useState<ImportantMemoryRecord[]>([]);
  const [conflictGroups, setConflictGroups] = useState<ConflictGroupSummary[]>([]);
  const [unfilteredPoolItems, setUnfilteredPoolItems] = useState<ImportantMemoryRecord[]>([]);
  const [fetchedIdentityTokens, setFetchedIdentityTokens] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [collapsedCats, setCollapsedCats] = useState<Record<string, boolean>>({});
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [similarHints, setSimilarHints] = useState<ImportantMemorySimilarityHint[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const prevAccountRef = useRef<string | null>(accountUserId);
  const didAutoSelectOrgRef = useRef<boolean>(Boolean(defaultOrgUnitId));
  const userTouchedOrgRef = useRef<boolean>(false);
  const tRef = useRef(t);
  tRef.current = t;

  // Re-resolve default org unit once org bindings finish loading asynchronously,
  // using exact session -> parentSession -> canonicalProjectKey -> projectKey
  // precedence (never blindly picking orgUnits[0]).
  useEffect(() => {
    if (userTouchedOrgRef.current) return;
    const explicit = orgUnitId?.trim()
      || (initialScopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT ? initialScopeId.trim() : '');
    const next = explicit || resolvedBoundOrgUnitId || '';
    if (next && next !== selectedOrgUnitId && !didAutoSelectOrgRef.current) {
      didAutoSelectOrgRef.current = true;
      setSelectedOrgUnitId(next);
    }
  }, [resolvedBoundOrgUnitId, selectedOrgUnitId, orgUnitId, initialScopeType, initialScopeId]);

  // Estimate live combined identity tokens when the caller did not pass them directly.
  useEffect(() => {
    if (typeof identityTokensProp === 'number' && identityTokensProp > 0) {
      setFetchedIdentityTokens(identityTokensProp);
      return;
    }
    const cleanServerId = serverId?.trim();
    if (!cleanServerId) {
      setFetchedIdentityTokens(0);
      return;
    }
    const cleanSessionName = sessionName?.trim() || '';
    let cancelled = false;
    const accessCtx = {
      serverId: cleanServerId,
      ...(cleanSessionName ? { sessionName: cleanSessionName } : {}),
      ...(accountUserId ? { accountUserId } : {}),
    };
    const requests: Array<Promise<{ content?: string } | null>> = [];
    if (!sharedSession) {
      requests.push(fetchSessionIdentityProfile(SESSION_IDENTITY_SCOPES.USER, '', accessCtx).catch(() => null));
    }
    const effectiveProject = canonicalProjectKey?.trim() || selectedProjectKey.trim();
    if (effectiveProject) {
      requests.push(fetchSessionIdentityProfile(SESSION_IDENTITY_SCOPES.PROJECT, effectiveProject, accessCtx).catch(() => null));
    }
    if (cleanSessionName) {
      requests.push(fetchSessionIdentityProfile(
        SESSION_IDENTITY_SCOPES.SESSION,
        sessionIdentitySessionKey(cleanServerId, cleanSessionName),
        accessCtx,
      ).catch(() => null));
    }
    if (requests.length === 0) {
      setFetchedIdentityTokens(0);
      return;
    }
    void Promise.all(requests).then((profiles) => {
      if (cancelled) return;
      const total = profiles.reduce((sum, p) => {
        const text = typeof p?.content === 'string' ? p.content.trim() : '';
        return sum + (text ? estimateMemoryTokens(text) : 0);
      }, 0);
      setFetchedIdentityTokens(total);
    });
    return () => {
      cancelled = true;
    };
  }, [identityTokensProp, serverId, accountUserId, sharedSession, canonicalProjectKey, selectedProjectKey, sessionName]);

  const orgUnitIdentityTokens = useMemo(() => {
    const targetUnitId = resolvedBoundOrgUnitId || selectedOrgUnitId || '';
    if (!targetUnitId || orgUnits.length === 0) return 0;
    const chain = resolveOrgUnitAncestorChain(orgUnits, targetUnitId);
    return chain.reduce((sum, unit) => {
      const content = typeof unit.identityContent === 'string' ? unit.identityContent.trim() : '';
      return sum + (content ? estimateMemoryTokens(content) : 0);
    }, 0);
  }, [orgUnits, resolvedBoundOrgUnitId, selectedOrgUnitId]);

  const effectiveIdentityTokens = (typeof identityTokensProp === 'number' && identityTokensProp > 0)
    ? identityTokensProp
    : (fetchedIdentityTokens + orgUnitIdentityTokens);

  useEffect(() => {
    if (projectKey?.trim()) {
      setSelectedProjectKey(projectKey.trim());
    }
  }, [projectKey]);

  // Clear local view state immediately on account switch so rows never bleed across users.
  useEffect(() => {
    if (prevAccountRef.current !== accountUserId) {
      prevAccountRef.current = accountUserId;
      setItems([]);
      setConflictGroups([]);
      setUnfilteredPoolItems([]);
      setEditor(null);
      setSimilarHints([]);
      setError(null);
    }
  }, [accountUserId]);

  // Force non-user scope if a session turns shared.
  useEffect(() => {
    if (sharedSession && scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) {
      setScopeType(selectedProjectKey ? IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT : IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT);
    }
  }, [sharedSession, scopeType, selectedProjectKey]);

  const isEditorDirty = useMemo(() => {
    if (!editor) return false;
    return editorSnapshot(editor) !== editor.snapshot;
  }, [editor]);

  useEffect(() => {
    onDirtyChange?.(isEditorDirty);
  }, [isEditorDirty, onDirtyChange]);

  const confirmDiscardIfDirty = useCallback((): boolean => {
    if (!isEditorDirty) return true;
    return typeof window === 'undefined' || window.confirm(tRef.current('memoryCenter.unsavedDraftConfirm'));
  }, [isEditorDirty]);

  const activeScopeId = useMemo(() => {
    if (scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER) return '';
    if (scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT) return selectedOrgUnitId;
    return selectedProjectKey;
  }, [scopeType, selectedOrgUnitId, selectedProjectKey]);

  const effectiveOrgUnitAncestorIds = useMemo(() => {
    if (!selectedOrgUnitId) return orgUnitIds.length > 0 ? [...orgUnitIds] : [];
    if (orgUnits.length > 0) {
      const chain = resolveOrgUnitAncestorChain(orgUnits, selectedOrgUnitId).map((u) => u.id);
      if (chain.length > 0) return chain;
    }
    return [selectedOrgUnitId];
  }, [selectedOrgUnitId, orgUnits, orgUnitIds]);

  const mutationOpts = useMemo(() => ({
    serverId,
    accountUserId,
    sharedSession,
  }), [serverId, accountUserId, sharedSession]);

  const conflictScopeToken = `${serverId ?? ''}\0${accountUserId ?? ''}\0${sharedSession ? '1' : '0'}\0${scopeType}\0${activeScopeId}\0${viewTrash ? '1' : '0'}`;
  const conflictScopeTokenRef = useRef(conflictScopeToken);
  conflictScopeTokenRef.current = conflictScopeToken;
  const prevConflictScopeTokenRef = useRef(conflictScopeToken);
  const conflictReqGenRef = useRef(0);

  const budgetScopeToken = `${serverId ?? ''}\0${accountUserId ?? ''}\0${sharedSession ? '1' : '0'}\0${scopeType}\0${activeScopeId}\0${selectedProjectKey}\0${effectiveOrgUnitAncestorIds.join('\x1f')}`;
  const budgetScopeTokenRef = useRef(budgetScopeToken);
  budgetScopeTokenRef.current = budgetScopeToken;
  const prevBudgetScopeTokenRef = useRef(budgetScopeToken);
  const budgetReqGenRef = useRef(0);

  // Immediately clear stale conflict groups whenever server, account, shared state, scope, or trash tab changes.
  useEffect(() => {
    if (prevConflictScopeTokenRef.current !== conflictScopeToken) {
      prevConflictScopeTokenRef.current = conflictScopeToken;
      conflictReqGenRef.current += 1;
      setConflictGroups([]);
    }
  }, [conflictScopeToken]);

  // Immediately clear stale unfiltered budget pool whenever server, account, shared state, or scope changes.
  useEffect(() => {
    if (prevBudgetScopeTokenRef.current !== budgetScopeToken) {
      prevBudgetScopeTokenRef.current = budgetScopeToken;
      budgetReqGenRef.current += 1;
      setUnfilteredPoolItems([]);
    }
  }, [budgetScopeToken]);

  const compaction = useCompactionController({
    scopeType,
    scopeId: activeScopeId,
    mutationOpts,
    onError: setError,
  });

  const loadItems = useCallback(async () => {
    const reqScopeToken = conflictScopeTokenRef.current;
    const reqConflictGen = ++conflictReqGenRef.current;
    const reqBudgetScopeToken = budgetScopeTokenRef.current;
    const reqBudgetGen = ++budgetReqGenRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchImportantMemories({
        scopeType,
        scopeId: activeScopeId,
        includeInherited: showInherited && !viewTrash,
        orgUnitIds: effectiveOrgUnitAncestorIds,
        projectKey: selectedProjectKey || null,
        status: viewTrash ? 'trashed' : 'active',
        ...(tierFilter !== 'all' ? { tier: tierFilter } : {}),
        ...(searchQuery.trim() ? { q: searchQuery.trim() } : {}),
        sharedSession,
        serverId,
        accountUserId,
      });
      if (reqConflictGen !== conflictReqGenRef.current || reqScopeToken !== conflictScopeTokenRef.current) return;
      const loaded = Array.isArray(data.memories) ? data.memories : [];
      setItems(loaded);
      // Fetch complete conflict groups independently of list filters/pagination,
      // guarded by generation + scope token so late responses from old scopes never overwrite!
      if (!viewTrash) {
        void fetchConflictGroupsApi({ scopeType, scopeId: activeScopeId }, mutationOpts)
          .then((res) => {
            if (reqConflictGen !== conflictReqGenRef.current || reqScopeToken !== conflictScopeTokenRef.current) return;
            setConflictGroups(Array.isArray(res.groups) ? res.groups : []);
          })
          .catch(() => {
            if (reqConflictGen !== conflictReqGenRef.current || reqScopeToken !== conflictScopeTokenRef.current) return;
            setConflictGroups([]);
          });
      } else {
        setConflictGroups([]);
      }
      // Fetch ALL pages of the unfiltered active inherited pool and guard writeback
      // with generation + scope token; derive usage reactively from the latest identity
      // snapshot so late responses can never roll back budget, total, or warning state.
      void fetchAllActiveImportantMemories({
        scopeType,
        scopeId: activeScopeId,
        includeInherited: true,
        orgUnitIds: effectiveOrgUnitAncestorIds,
        projectKey: selectedProjectKey || null,
        sharedSession,
        serverId,
        accountUserId,
      }).then((poolItems) => {
        if (reqBudgetGen !== budgetReqGenRef.current || reqBudgetScopeToken !== budgetScopeTokenRef.current) return;
        setUnfilteredPoolItems(poolItems);
      }).catch(() => {});
    } catch (err) {
      if (reqConflictGen !== conflictReqGenRef.current || reqScopeToken !== conflictScopeTokenRef.current) return;
      setError(err instanceof Error ? err.message : tRef.current('memoryCenter.loadFailed'));
    } finally {
      if (reqConflictGen === conflictReqGenRef.current && reqScopeToken === conflictScopeTokenRef.current) {
        setLoading(false);
      }
    }
  }, [scopeType, activeScopeId, showInherited, viewTrash, effectiveOrgUnitAncestorIds, selectedProjectKey, tierFilter, searchQuery, sharedSession, serverId, accountUserId, mutationOpts]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  useEffect(() => subscribeImportantMemoriesUpdated(() => {
    void loadItems();
  }), [loadItems]);

  // Consume focusMemoryId exactly once after opening the matching item so saving/closing never reopens it.
  useEffect(() => {
    if (!focusMemoryId || items.length === 0) return;
    const match = items.find((item) => item.id === focusMemoryId);
    if (!match) return;
    const draft: Omit<EditorState, 'snapshot'> = {
      mode: 'edit',
      id: match.id,
      scopeType: match.scopeType,
      scopeId: match.scopeId,
      title: match.title,
      content: match.content,
      category: match.category,
      topicKey: match.topicKey ?? '',
      tier: match.tier,
      locked: match.locked,
    };
    setEditor({ ...draft, snapshot: editorSnapshot(draft) });
    onConsumeFocusMemoryId?.();
  }, [focusMemoryId, items, onConsumeFocusMemoryId]);

  const safeIdentityTokens = Math.max(0, effectiveIdentityTokens);
  const alwaysTokens = useMemo(() => {
    const selected = selectEffectiveAlwaysMemories(unfilteredPoolItems, {
      identityTokens: safeIdentityTokens,
      orgUnitAncestorIds: effectiveOrgUnitAncestorIds,
      projectKey: selectedProjectKey || null,
      sharedSession,
    });
    return selected.effectiveAlways.reduce((sum, m) => sum + estimateImportantMemoryItemTokens(m), 0);
  }, [unfilteredPoolItems, safeIdentityTokens, effectiveOrgUnitAncestorIds, selectedProjectKey, sharedSession]);
  const effectiveAlwaysBudget = computeEffectiveAlwaysBudget(safeIdentityTokens);
  const combinedUsedTokens = safeIdentityTokens + alwaysTokens;
  const alwaysBudgetPct = effectiveAlwaysBudget > 0
    ? Math.min(100, Math.round((alwaysTokens / effectiveAlwaysBudget) * 100))
    : 100;
  const isFloorGuaranteed = effectiveAlwaysBudget === IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS
    && safeIdentityTokens + IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS > COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS;

  const grouped = useMemo(() => {
    const map = new Map<string, ImportantMemoryRecord[]>();
    for (const item of items) {
      const key = item.category || 'other';
      const bucket = map.get(key) ?? [];
      bucket.push(item);
      map.set(key, bucket);
    }
    return [...map.entries()];
  }, [items]);

  const handleSelectScope = (nextScope: ImportantMemoryScopeType) => {
    if (nextScope === scopeType) return;
    if (!confirmDiscardIfDirty()) return;
    setEditor(null);
    setSimilarHints([]);
    setScopeType(nextScope);
  };

  const openCreate = () => {
    if (!confirmDiscardIfDirty()) return;
    setSimilarHints([]);
    const draft: Omit<EditorState, 'snapshot'> = {
      mode: 'create',
      scopeType,
      scopeId: activeScopeId,
      title: '',
      content: '',
      category: 'rule',
      topicKey: '',
      tier: IMPORTANT_MEMORY_TIERS.ALWAYS,
      locked: false,
    };
    setEditor({ ...draft, snapshot: editorSnapshot(draft) });
  };

  const openEdit = (item: ImportantMemoryRecord) => {
    if (!confirmDiscardIfDirty()) return;
    setSimilarHints([]);
    const draft: Omit<EditorState, 'snapshot'> = {
      mode: 'edit',
      id: item.id,
      scopeType: item.scopeType,
      scopeId: item.scopeId,
      title: item.title,
      content: item.content,
      category: item.category,
      topicKey: item.topicKey ?? '',
      tier: item.tier,
      locked: item.locked,
    };
    setEditor({ ...draft, snapshot: editorSnapshot(draft) });
  };

  const handleSaveEditor = async (e: Event) => {
    e.preventDefault();
    if (!editor || saving) return;
    if (!editor.title.trim() || !editor.content.trim()) {
      setError(t('memoryCenter.requiredFields'));
      return;
    }
    if (editor.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT && !editor.scopeId.trim()) {
      setError(t('memoryCenter.orgUnitRequired'));
      return;
    }
    if (editor.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT && !editor.scopeId.trim()) {
      setError(t('memoryCenter.projectRequired'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (editor.mode === 'create') {
        const res = await createImportantMemory({
          scopeType: editor.scopeType,
          scopeId: editor.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER ? '' : editor.scopeId.trim(),
          title: editor.title.trim(),
          content: editor.content.trim(),
          category: editor.category,
          topicKey: editor.topicKey.trim() || null,
          tier: editor.tier,
          locked: editor.locked,
        }, mutationOpts);
        if (res.similarExisting && res.similarExisting.length > 0) {
          setSimilarHints(res.similarExisting);
        }
        setEditor(null);
      } else if (editor.id) {
        await patchImportantMemory(editor.id, {
          title: editor.title.trim(),
          content: editor.content.trim(),
          category: editor.category,
          topicKey: editor.topicKey.trim() || null,
          tier: editor.tier,
          locked: editor.locked,
          scopeType: editor.scopeType,
          scopeId: editor.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER ? '' : editor.scopeId.trim(),
        }, mutationOpts);
        setEditor(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleQuickPatch = async (item: ImportantMemoryRecord, patch: Parameters<typeof patchImportantMemory>[1]) => {
    setBusyId(item.id);
    setError(null);
    try {
      await patchImportantMemory(item.id, patch, mutationOpts);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (item: ImportantMemoryRecord, permanent: boolean) => {
    setBusyId(item.id);
    setError(null);
    try {
      await deleteImportantMemoryApi(item.id, { permanent, ...mutationOpts });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (item: ImportantMemoryRecord) => {
    setBusyId(item.id);
    setError(null);
    try {
      await restoreImportantMemoryApi(item.id, mutationOpts);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('memoryCenter.actionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleExport = () => {
    const md = exportImportantMemoriesMarkdown(items, t('memoryCenter.title'));
    downloadMarkdown(`important-memories-${scopeType}.md`, md);
  };

  const promoteTarget = (item: ImportantMemoryRecord): { scopeType: ImportantMemoryScopeType; scopeId: string; label: string } | null => {
    if (item.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT) {
      const targetOrgId = resolvedBoundOrgUnitId || selectedOrgUnitId || '';
      if (targetOrgId) {
        return { scopeType: IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT, scopeId: targetOrgId, label: t('memoryCenter.promoteToOrg') };
      }
      if (!sharedSession) {
        return { scopeType: IMPORTANT_MEMORY_SCOPE_TYPES.USER, scopeId: '', label: t('memoryCenter.promoteToUser') };
      }
      return null;
    }
    if (item.scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT && !sharedSession) {
      return { scopeType: IMPORTANT_MEMORY_SCOPE_TYPES.USER, scopeId: '', label: t('memoryCenter.promoteToUser') };
    }
    return null;
  };

  const scopeBadgeLabel = (st: ImportantMemoryScopeType) => (
    st === IMPORTANT_MEMORY_SCOPE_TYPES.USER
      ? t('memoryCenter.scopeUser')
      : st === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT
        ? t('memoryCenter.scopeOrgUnit')
        : t('memoryCenter.scopeProject')
  );

  const missingCreateScopeId = scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER && !activeScopeId.trim();

  return (
    <div class="mc-important-tab" data-testid="mc-important-tab">
      <div class="mc-toolbar">
        <div class="mc-scope-pills" role="tablist" aria-label={t('memoryCenter.scopeSelectorAria')}>
          {!sharedSession && (
            <button
              type="button"
              class={`mc-pill${scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.USER ? ' is-active' : ''}`}
              data-testid="mc-scope-user"
              onClick={() => handleSelectScope(IMPORTANT_MEMORY_SCOPE_TYPES.USER)}
            >
              {t('memoryCenter.scopeUser')}
            </button>
          )}
          <button
            type="button"
            class={`mc-pill${scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT ? ' is-active' : ''}`}
            data-testid="mc-scope-org"
            onClick={() => handleSelectScope(IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT)}
          >
            {t('memoryCenter.scopeOrgUnit')}
          </button>
          <button
            type="button"
            class={`mc-pill${scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT ? ' is-active' : ''}`}
            data-testid="mc-scope-project"
            onClick={() => handleSelectScope(IMPORTANT_MEMORY_SCOPE_TYPES.PROJECT)}
          >
            {t('memoryCenter.scopeProject')}
          </button>
        </div>

        <div class="mc-toolbar-actions">
          <CompactionToolbarButtons controller={compaction} disabled={missingCreateScopeId || viewTrash} />
          <button type="button" class="mc-btn mc-btn-secondary mc-btn-sm" data-testid="mc-export-btn" onClick={handleExport}>
            {t('memoryCenter.exportMarkdown')}
          </button>
          <button
            type="button"
            class="mc-btn mc-btn-primary mc-btn-sm"
            data-testid="mc-add-btn"
            disabled={missingCreateScopeId}
            onClick={openCreate}
          >
            {t('memoryCenter.addMemory')}
          </button>
        </div>
      </div>

      <CompactionStatusPanels controller={compaction} />

      {!viewTrash && (
        <ConflictBanner
          groups={conflictGroups}
          mutationOpts={mutationOpts}
          scopeToken={conflictScopeToken}
          onError={setError}
          onResolved={() => { void loadItems(); }}
        />
      )}

      {scopeType === IMPORTANT_MEMORY_SCOPE_TYPES.ORG_UNIT && (
        <div class="mc-filters">
          <label class="mc-field" style={{ flex: '1 1 220px' }}>
            <span>{t('memoryCenter.orgUnitSelectLabel')}</span>
            <select
              class="mc-select"
              data-testid="mc-org-unit-select"
              value={selectedOrgUnitId}
              onChange={(e) => {
                userTouchedOrgRef.current = true;
                didAutoSelectOrgRef.current = true;
                setSelectedOrgUnitId((e.currentTarget as HTMLSelectElement).value);
              }}
              onInput={(e) => {
                userTouchedOrgRef.current = true;
                didAutoSelectOrgRef.current = true;
                setSelectedOrgUnitId((e.currentTarget as HTMLSelectElement).value);
              }}
            >
              <option value="">{t('memoryCenter.orgUnitSelectPlaceholder')}</option>
              {orgUnits.map((unit) => (
                <option key={unit.id} value={unit.id}>{unit.name}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      {sharedSession && (
        <div class="mc-hint-banner" data-testid="mc-shared-scope-notice">
          <span>{t('memoryCenter.sharedUserScopeHidden')}</span>
        </div>
      )}

      <div class="mc-budget-bar" data-testid="mc-budget-bar">
        <div class="mc-budget-meta">
          <span>{t('memoryCenter.budgetAlwaysLabel')}</span>
          <span class="mc-budget-value" data-testid="mc-budget-always-value">
            {t('memoryCenter.budgetUsage', {
              used: alwaysTokens.toLocaleString(),
              max: effectiveAlwaysBudget.toLocaleString(),
            })}
          </span>
        </div>
        <div class="mc-budget-track">
          <div class={`mc-budget-fill${alwaysBudgetPct >= 85 ? ' is-warn' : ''}`} style={{ width: `${alwaysBudgetPct}%` }} />
        </div>
        <div class="mc-budget-breakdown" data-testid="mc-budget-breakdown">
          <span>
            {t('memoryCenter.budgetBreakdown', {
              identity: safeIdentityTokens.toLocaleString(),
              memory: alwaysTokens.toLocaleString(),
              total: combinedUsedTokens.toLocaleString(),
              combinedMax: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS.toLocaleString(),
            })}
          </span>
          {isFloorGuaranteed && (
            <span class="mc-budget-floor-badge" data-testid="mc-budget-floor-badge">
              {t('memoryCenter.budgetFloorBadge', {
                floor: IMPORTANT_MEMORY_ALWAYS_FLOOR_TOKENS.toLocaleString(),
              })}
            </span>
          )}
        </div>
      </div>

      <div class="mc-filters">
        <input
          type="search"
          class="mc-search-input"
          placeholder={t('memoryCenter.searchPlaceholder')}
          value={searchQuery}
          data-testid="mc-search-input"
          onInput={(e) => setSearchQuery((e.currentTarget as HTMLInputElement).value)}
        />
        <select
          class="mc-select"
          value={tierFilter}
          aria-label={t('memoryCenter.tierFilterAria')}
          onInput={(e) => setTierFilter((e.currentTarget as HTMLSelectElement).value as 'all' | ImportantMemoryTier)}
          onChange={(e) => setTierFilter((e.currentTarget as HTMLSelectElement).value as 'all' | ImportantMemoryTier)}
        >
          <option value="all">{t('memoryCenter.tierAll')}</option>
          <option value="always">{t('memoryCenter.tierAlways')}</option>
          <option value="on_demand">{t('memoryCenter.tierOnDemand')}</option>
        </select>
        <label class="mc-toggle-label">
          <input
            type="checkbox"
            checked={showInherited}
            disabled={viewTrash}
            onChange={(e) => setShowInherited((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>{t('memoryCenter.showInherited')}</span>
        </label>
        <button
          type="button"
          class={`mc-btn mc-btn-ghost mc-btn-sm${viewTrash ? ' is-active' : ''}`}
          data-testid="mc-trash-toggle"
          onClick={() => setViewTrash((v) => !v)}
        >
          {viewTrash ? t('memoryCenter.backToActive') : t('memoryCenter.viewTrash')}
        </button>
      </div>

      {error && (
        <div class="mc-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" onClick={() => setError(null)}>×</button>
        </div>
      )}

      {similarHints.length > 0 && (
        <div class="mc-hint-banner" data-testid="mc-similar-hints">
          <strong>{t('memoryCenter.similarHintTitle')}</strong>
          <span>{similarHints.map((h) => h.title).join(' · ')}</span>
          <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" onClick={() => setSimilarHints([])}>
            {t('memoryCenter.dismiss')}
          </button>
        </div>
      )}

      {editor && (
        <form class="mc-editor-card" data-testid="mc-editor-form" onSubmit={(e) => { void handleSaveEditor(e); }}>
          <h4 class="mc-editor-title">
            {editor.mode === 'create' ? t('memoryCenter.createTitle') : t('memoryCenter.editTitle')}
          </h4>
          <div class="mc-editor-grid">
            <label class="mc-field">
              <span>{t('memoryCenter.fieldTitle')}</span>
              <input
                type="text"
                class="mc-input"
                value={editor.title}
                data-testid="mc-editor-title-input"
                onInput={(e) => setEditor({ ...editor, title: (e.currentTarget as HTMLInputElement).value })}
                required
              />
            </label>
            <label class="mc-field">
              <span>{t('memoryCenter.fieldCategory')}</span>
              <select
                class="mc-select"
                value={editor.category}
                onChange={(e) => setEditor({ ...editor, category: (e.currentTarget as HTMLSelectElement).value })}
              >
                {IMPORTANT_MEMORY_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>{t(`memoryCenter.cat_${cat}`)}</option>
                ))}
              </select>
            </label>
            <label class="mc-field">
              <span>{t('memoryCenter.fieldTopicKey')}</span>
              <input
                type="text"
                class="mc-input"
                value={editor.topicKey}
                placeholder={t('memoryCenter.topicKeyPlaceholder')}
                onInput={(e) => setEditor({ ...editor, topicKey: (e.currentTarget as HTMLInputElement).value })}
              />
            </label>
            <label class="mc-field">
              <span>{t('memoryCenter.fieldTier')}</span>
              <select
                class="mc-select"
                value={editor.tier}
                onChange={(e) => setEditor({ ...editor, tier: (e.currentTarget as HTMLSelectElement).value as ImportantMemoryTier })}
              >
                <option value="always">{t('memoryCenter.tierAlways')}</option>
                <option value="on_demand">{t('memoryCenter.tierOnDemand')}</option>
              </select>
            </label>
          </div>
          <label class="mc-field">
            <span>{t('memoryCenter.fieldContent')}</span>
            <textarea
              class="mc-textarea"
              rows={3}
              value={editor.content}
              data-testid="mc-editor-content-input"
              onInput={(e) => setEditor({ ...editor, content: (e.currentTarget as HTMLTextAreaElement).value })}
              required
            />
          </label>
          <div class="mc-editor-footer">
            <label class="mc-toggle-label">
              <input
                type="checkbox"
                checked={editor.locked}
                onChange={(e) => setEditor({ ...editor, locked: (e.currentTarget as HTMLInputElement).checked })}
              />
              <span>{t('memoryCenter.lockExemptLabel')}</span>
            </label>
            <div class="mc-editor-btns">
              <button
                type="button"
                class="mc-btn mc-btn-ghost mc-btn-sm"
                onClick={() => {
                  if (!confirmDiscardIfDirty()) return;
                  setEditor(null);
                }}
              >
                {t('common.cancel', 'Cancel')}
              </button>
              <button
                type="submit"
                class="mc-btn mc-btn-primary mc-btn-sm"
                disabled={saving || (editor.scopeType !== IMPORTANT_MEMORY_SCOPE_TYPES.USER && !editor.scopeId.trim())}
                data-testid="mc-editor-save-btn"
              >
                {saving ? t('memoryCenter.saving') : t('common.save', 'Save')}
              </button>
            </div>
          </div>
        </form>
      )}

      {loading ? (
        <div class="mc-loading">{t('common.loading', 'Loading...')}</div>
      ) : grouped.length === 0 ? (
        <div class="mc-empty-inline" data-testid="mc-empty-list">
          {viewTrash ? t('memoryCenter.trashEmpty') : t('memoryCenter.listEmpty')}
        </div>
      ) : (
        <div class="mc-group-list">
          {grouped.map(([cat, catItems]) => {
            const collapsed = Boolean(collapsedCats[cat]);
            return (
              <section key={cat} class="mc-category-group">
                <button
                  type="button"
                  class="mc-category-header"
                  onClick={() => setCollapsedCats((prev) => ({ ...prev, [cat]: !prev[cat] }))}
                >
                  <span class="mc-category-chevron" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
                  <span class="mc-category-name">{t(`memoryCenter.cat_${cat}`, { defaultValue: cat })}</span>
                  <span class="mc-badge mc-badge-muted">{catItems.length}</span>
                </button>
                {!collapsed && (
                  <div class="mc-item-list">
                    {catItems.map((item) => {
                      const promo = promoteTarget(item);
                      const isBusy = busyId === item.id;
                      return (
                        <article
                          key={item.id}
                          class={`mc-item-card${item.overriddenByLowerScope ? ' is-overridden' : ''}${item.locked ? ' is-locked' : ''}`}
                          data-testid="mc-memory-item"
                        >
                          <div class="mc-item-head">
                            <div class="mc-item-title-row">
                              <span class="mc-item-title">{item.title}</span>
                              <span class="mc-badge mc-badge-scope">{scopeBadgeLabel(item.scopeType)}</span>
                              <span class={`mc-badge${item.tier === IMPORTANT_MEMORY_TIERS.ALWAYS ? ' mc-badge-always' : ' mc-badge-muted'}`}>
                                {item.tier === IMPORTANT_MEMORY_TIERS.ALWAYS ? t('memoryCenter.tierAlways') : t('memoryCenter.tierOnDemand')}
                              </span>
                              {item.locked && <span class="mc-badge mc-badge-locked">🔒 {t('memoryCenter.locked')}</span>}
                              {item.sourceDocUpdated && <span class="mc-badge mc-badge-warn">{t('memoryCenter.sourceDocUpdated')}</span>}
                              {item.overriddenByLowerScope && <span class="mc-badge mc-badge-muted">{t('memoryCenter.overridden')}</span>}
                            </div>
                          </div>
                          <p class="mc-item-content">{item.content}</p>
                          <div class="mc-item-actions">
                            {viewTrash ? (
                              <>
                                <button
                                  type="button"
                                  class="mc-btn mc-btn-secondary mc-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => { void handleRestore(item); }}
                                >
                                  {t('memoryCenter.restore')}
                                </button>
                                <button
                                  type="button"
                                  class="mc-btn mc-btn-danger mc-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => { void handleDelete(item, true); }}
                                >
                                  {t('memoryCenter.deletePermanent')}
                                </button>
                              </>
                            ) : (
                              <>
                                <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" disabled={isBusy} onClick={() => openEdit(item)}>
                                  {t('memoryCenter.edit')}
                                </button>
                                <button
                                  type="button"
                                  class="mc-btn mc-btn-ghost mc-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => { void handleQuickPatch(item, { locked: !item.locked }); }}
                                >
                                  {item.locked ? t('memoryCenter.unlock') : t('memoryCenter.lock')}
                                </button>
                                <button
                                  type="button"
                                  class="mc-btn mc-btn-ghost mc-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => {
                                    void handleQuickPatch(item, {
                                      tier: item.tier === IMPORTANT_MEMORY_TIERS.ALWAYS
                                        ? IMPORTANT_MEMORY_TIERS.ON_DEMAND
                                        : IMPORTANT_MEMORY_TIERS.ALWAYS,
                                    });
                                  }}
                                >
                                  {item.tier === IMPORTANT_MEMORY_TIERS.ALWAYS ? t('memoryCenter.demoteOnDemand') : t('memoryCenter.promoteAlways')}
                                </button>
                                {promo && (
                                  <button
                                    type="button"
                                    class="mc-btn mc-btn-ghost mc-btn-xs"
                                    disabled={isBusy}
                                    onClick={() => { void handleQuickPatch(item, { scopeType: promo.scopeType, scopeId: promo.scopeId }); }}
                                  >
                                    {promo.label}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  class="mc-btn mc-btn-danger mc-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => { void handleDelete(item, false); }}
                                >
                                  {t('memoryCenter.delete')}
                                </button>
                              </>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
