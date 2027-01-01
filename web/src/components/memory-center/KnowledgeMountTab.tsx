import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT,
  KNOWLEDGE_MOUNT_L0_MAX_TOKENS,
  KNOWLEDGE_MOUNT_MODES,
  KNOWLEDGE_MOUNT_SCOPE_TYPES,
  KNOWLEDGE_MOUNT_TARGET_TYPES,
  type KnowledgeMountEnrichedItem,
  type KnowledgeMountMode,
  type KnowledgeMountScopeType,
  type KnowledgeMountTargetType,
} from '@shared/knowledge-mounts.js';
import { resolveOrgUnitAncestorChain, resolveSessionOrgUnitId } from '@shared/org-units.js';
import { useOrgUnitsSnapshot } from '../../stores/org-units-store.js';
import {
  deleteKnowledgeMountApi,
  fetchCloudDocsCatalogApi,
  fetchFolderOutlineApi,
  fetchKnowledgeMountOverview,
  migrateLegacyPinApi,
  saveKnowledgeMountApi,
  subscribeKnowledgeMountsUpdated,
  updateKnowledgeScopePrefsApi,
  type CloudDocsCatalogResponse,
  type FolderOutlineResponse,
  type KnowledgeMountOverviewResponse,
} from './knowledge-mount-api.js';
import type { KnowledgeProjectOption } from './MemoryCenterPanel.js';

export interface KnowledgeMountTabProps {
  initialScopeType: KnowledgeMountScopeType;
  initialScopeId: string;
  projectKey: string | null;
  canonicalProjectKey?: string | null;
  sessionName?: string | null;
  parentSession?: string | null;
  orgUnitId: string | null;
  orgUnitIds: readonly string[];
  serverId: string | null;
  sharedSession?: boolean;
  accountUserId?: string | null;
  availableProjects?: readonly KnowledgeProjectOption[];
  pendingMountTarget?: {
    targetType: KnowledgeMountTargetType;
    targetId: string;
    targetName?: string;
  } | null;
  onConsumePendingMountTarget?: () => void;
  onOpenCloudDoc?: (docId: string) => void;
}

function indexStatusBadgeClass(status: string | null | undefined): string {
  switch (status) {
    case 'indexed':
      return 'mc-badge-always';
    case 'lexical_only':
      return 'mc-badge-scope';
    case 'failed':
      return 'mc-badge-warn';
    default:
      return 'mc-badge-muted';
  }
}

export function KnowledgeMountTab({
  initialScopeType,
  initialScopeId,
  projectKey,
  canonicalProjectKey = null,
  sessionName = null,
  parentSession = null,
  orgUnitId,
  orgUnitIds,
  serverId,
  sharedSession = false,
  accountUserId = null,
  availableProjects = [],
  pendingMountTarget = null,
  onConsumePendingMountTarget,
  onOpenCloudDoc,
}: KnowledgeMountTabProps) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;

  const orgState = useOrgUnitsSnapshot({ accountUserId });
  const orgUnits = orgState.units;
  const orgBindings = orgState.bindings;

  const defaultProjectKey = projectKey?.trim()
    || (initialScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT ? initialScopeId.trim() : '');

  const projectOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: KnowledgeProjectOption[] = [];
    for (const p of availableProjects) {
      const k = p.key.trim();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push({ ...p, key: k });
    }
    if (defaultProjectKey && !seen.has(defaultProjectKey)) {
      out.unshift({
        key: defaultProjectKey,
        label: defaultProjectKey,
        canonicalProjectKey: canonicalProjectKey?.trim() || null,
        sessionName: sessionName ?? null,
        parentSession: parentSession ?? null,
        serverId: serverId ?? null,
      });
    }
    return out;
  }, [availableProjects, defaultProjectKey, canonicalProjectKey, sessionName, parentSession, serverId]);

  const resolvedBoundOrgUnitIdForDefaultProject = useMemo(() => (
    resolveSessionOrgUnitId(orgBindings, {
      serverId: serverId ?? null,
      sessionName: sessionName ?? null,
      parentSession: parentSession ?? null,
      projectKey: defaultProjectKey || null,
      canonicalProjectKey: canonicalProjectKey?.trim() || null,
    })
  ), [orgBindings, serverId, sessionName, parentSession, defaultProjectKey, canonicalProjectKey]);

  const defaultOrgUnitId = orgUnitId?.trim()
    || (initialScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT ? initialScopeId.trim() : '')
    || resolvedBoundOrgUnitIdForDefaultProject
    || '';

  const [scopeType, setScopeType] = useState<KnowledgeMountScopeType>(
    sharedSession && initialScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
      ? (defaultProjectKey ? KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT : KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT)
      : initialScopeType,
  );
  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(defaultProjectKey);
  const [selectedOrgUnitId, setSelectedOrgUnitId] = useState<string>(defaultOrgUnitId);
  const [overview, setOverview] = useState<KnowledgeMountOverviewResponse | null>(null);
  const [overviewKey, setOverviewKey] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [busyState, setBusyState] = useState<{ key: string; scopeKey: string; seq: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerTab, setPickerTab] = useState<'folder' | 'doc'>('folder');
  const [pickerSearch, setPickerSearch] = useState('');
  const [catalog, setCatalog] = useState<CloudDocsCatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [outlineData, setOutlineData] = useState<FolderOutlineResponse | null>(null);
  const [outlineLoading, setOutlineLoading] = useState(false);

  const didAutoSelectOrgRef = useRef(Boolean(defaultOrgUnitId));
  const userTouchedOrgRef = useRef(false);
  const overviewReqSeqRef = useRef(0);
  const outlineReqSeqRef = useRef(0);
  const writeReqSeqRef = useRef(0);

  useEffect(() => {
    if (userTouchedOrgRef.current) return;
    const explicit = orgUnitId?.trim()
      || (initialScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT ? initialScopeId.trim() : '');
    const next = explicit || resolvedBoundOrgUnitIdForDefaultProject || '';
    if (next && next !== selectedOrgUnitId && !didAutoSelectOrgRef.current) {
      didAutoSelectOrgRef.current = true;
      setSelectedOrgUnitId(next);
    }
  }, [resolvedBoundOrgUnitIdForDefaultProject, selectedOrgUnitId, orgUnitId, initialScopeType, initialScopeId]);

  useEffect(() => {
    if (projectKey?.trim()) setSelectedProjectKey(projectKey.trim());
  }, [projectKey]);

  const activeScopeId = useMemo(() => {
    if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) return '';
    if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT) return selectedOrgUnitId;
    return selectedProjectKey;
  }, [scopeType, selectedOrgUnitId, selectedProjectKey]);

  // Project tab uses the selected project's actual bound org chain — NEVER the temporary dept tab selection.
  // For the explicit active default project, prefer the actual session & parent session; for other projects,
  // resolve strictly via project-level bindings (never inheriting an arbitrary sibling session's department).
  const projectBoundOrgAncestors = useMemo(() => {
    if (!selectedProjectKey.trim()) return [];
    const isCurrentDefaultProject = Boolean(defaultProjectKey) && selectedProjectKey === defaultProjectKey;
    const projOpt = projectOptions.find((p) => p.key === selectedProjectKey);
    const effectiveProjectName = projOpt?.projectName ?? projOpt?.key ?? selectedProjectKey;
    const effectiveCanonicalKey = projOpt?.canonicalProjectKey
      ?? (isCurrentDefaultProject ? canonicalProjectKey : null);
    const boundId = resolveSessionOrgUnitId(orgBindings, {
      serverId: projOpt?.serverId ?? serverId ?? null,
      sessionName: isCurrentDefaultProject ? (sessionName ?? projOpt?.sessionName ?? null) : null,
      parentSession: isCurrentDefaultProject ? (parentSession ?? projOpt?.parentSession ?? null) : null,
      projectKey: effectiveProjectName,
      canonicalProjectKey: effectiveCanonicalKey,
    });
    if (boundId && orgUnits.length > 0) {
      const chain = resolveOrgUnitAncestorChain(orgUnits, boundId).map((u) => u.id);
      if (chain.length > 0) return chain;
    }
    if (boundId) return [boundId];
    if (isCurrentDefaultProject && orgUnitIds.length > 0) return [...orgUnitIds];
    return [];
  }, [selectedProjectKey, projectOptions, orgBindings, orgUnits, serverId, sessionName, parentSession, defaultProjectKey, canonicalProjectKey, orgUnitIds]);

  // Strictly slice request context by selected layer.
  const requestOrgUnitIds = useMemo(() => {
    if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) return [];
    if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT) {
      if (!selectedOrgUnitId) return [];
      if (orgUnits.length > 0) {
        const chain = resolveOrgUnitAncestorChain(orgUnits, selectedOrgUnitId).map((u) => u.id);
        if (chain.length > 0) return chain;
      }
      return [selectedOrgUnitId];
    }
    return projectBoundOrgAncestors;
  }, [scopeType, selectedOrgUnitId, orgUnits, projectBoundOrgAncestors]);

  const requestOrgUnitIdsCsv = requestOrgUnitIds.join(',');
  const stableRequestOrgUnitIds = useMemo(
    () => (requestOrgUnitIdsCsv ? requestOrgUnitIdsCsv.split(',') : []),
    [requestOrgUnitIdsCsv],
  );

  const requestProjectKey = useMemo(() => (
    scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT
      ? (selectedProjectKey.trim() || null)
      : null
  ), [scopeType, selectedProjectKey]);

  const requestScopeKey = `${accountUserId ?? ''}|${serverId ?? ''}|${sharedSession ? '1' : '0'}|${scopeType}|${activeScopeId}|${sessionName ?? ''}|${requestOrgUnitIdsCsv}`;

  const requestScopeKeyRef = useRef(requestScopeKey);
  requestScopeKeyRef.current = requestScopeKey;

  const reqOpts = useMemo(() => ({
    serverId,
    accountUserId,
    sharedSession,
  }), [serverId, accountUserId, sharedSession]);

  const busyKey = busyState && busyState.scopeKey === requestScopeKey ? busyState.key : null;

  // Immediately clear stale overview, outline, and write-in-flight state ONLY when scope/account/session changes.
  const prevRequestScopeKeyRef = useRef(requestScopeKey);
  useEffect(() => {
    if (prevRequestScopeKeyRef.current === requestScopeKey) return;
    prevRequestScopeKeyRef.current = requestScopeKey;
    outlineReqSeqRef.current += 1;
    writeReqSeqRef.current += 1;
    setBusyState(null);
    setOutlineData(null);
    setOutlineLoading(false);
    setError(null);
    setOverview(null);
  }, [requestScopeKey]);

  const loadOverview = useCallback(async () => {
    const reqKey = requestScopeKey;
    const reqSeq = ++overviewReqSeqRef.current;
    if (scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && !activeScopeId.trim()) {
      if (reqSeq === overviewReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setOverview(null);
        setOverviewKey(reqKey);
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await fetchKnowledgeMountOverview({
        scopeType,
        scopeId: activeScopeId,
        orgUnitIds: stableRequestOrgUnitIds,
        projectKey: requestProjectKey,
        sessionName,
        serverId,
        accountUserId,
        sharedSession,
      });
      if (reqSeq !== overviewReqSeqRef.current || reqKey !== requestScopeKeyRef.current) {
        return; // Discard late response from a previous scope/account.
      }
      setOverview(data);
      setOverviewKey(reqKey);
    } catch (err) {
      if (reqSeq !== overviewReqSeqRef.current || reqKey !== requestScopeKeyRef.current) return;
      setError(err instanceof Error ? err.message : tRef.current('memoryCenter.knowledge.loadFailed'));
    } finally {
      if (reqSeq === overviewReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setLoading(false);
      }
    }
  }, [requestScopeKey, scopeType, activeScopeId, stableRequestOrgUnitIds, requestProjectKey, sessionName, serverId, accountUserId, sharedSession]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => subscribeKnowledgeMountsUpdated(() => {
    void loadOverview();
  }), [loadOverview]);

  const visibleOverview = overviewKey === requestScopeKey ? overview : null;

  const openPicker = useCallback(async (tab: 'folder' | 'doc' = 'folder') => {
    setPickerTab(tab);
    setPickerOpen(true);
    setCatalogLoading(true);
    setError(null);
    try {
      const data = await fetchCloudDocsCatalogApi(accountUserId);
      setCatalog(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : tRef.current('memoryCenter.knowledge.loadFailed'));
    } finally {
      setCatalogLoading(false);
    }
  }, [accountUserId]);

  const handleMountTarget = async (
    targetType: KnowledgeMountTargetType,
    targetId: string,
    mode: KnowledgeMountMode = KNOWLEDGE_MOUNT_MODES.ACTIVE,
  ) => {
    if (scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && !activeScopeId.trim()) {
      setError(t('memoryCenter.knowledge.selectScopeFirst'));
      return;
    }
    const reqKey = requestScopeKeyRef.current;
    const reqSeq = ++writeReqSeqRef.current;
    const key = `mount:${targetType}:${targetId}`;
    setBusyState({ key, scopeKey: reqKey, seq: reqSeq });
    setError(null);
    try {
      await saveKnowledgeMountApi(
        {
          scopeType,
          scopeId: activeScopeId,
          targetType,
          targetId,
          mountMode: mode,
        },
        reqOpts,
      );
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setPickerOpen(false);
        onConsumePendingMountTarget?.();
      }
    } catch (err) {
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
      }
    } finally {
      setBusyState((prev) => (prev && prev.seq === reqSeq && prev.scopeKey === reqKey ? null : prev));
    }
  };

  const handleRemoveMount = async (mountId: string) => {
    const reqKey = requestScopeKeyRef.current;
    const reqSeq = ++writeReqSeqRef.current;
    setBusyState({ key: `del:${mountId}`, scopeKey: reqKey, seq: reqSeq });
    setError(null);
    try {
      await deleteKnowledgeMountApi(mountId, reqOpts);
    } catch (err) {
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
      }
    } finally {
      setBusyState((prev) => (prev && prev.seq === reqSeq && prev.scopeKey === reqKey ? null : prev));
    }
  };

  const handleToggleOwnItemMode = async (item: KnowledgeMountEnrichedItem) => {
    const reqKey = requestScopeKeyRef.current;
    const reqSeq = ++writeReqSeqRef.current;
    const nextMode: KnowledgeMountMode = item.mountMode === KNOWLEDGE_MOUNT_MODES.EXCLUDE
      ? KNOWLEDGE_MOUNT_MODES.ACTIVE
      : KNOWLEDGE_MOUNT_MODES.EXCLUDE;
    setBusyState({ key: `mode:${item.id}`, scopeKey: reqKey, seq: reqSeq });
    setError(null);
    try {
      await saveKnowledgeMountApi(
        {
          scopeType: item.scopeType,
          scopeId: item.scopeId,
          targetType: item.targetType,
          targetId: item.targetId,
          mountMode: nextMode,
        },
        reqOpts,
      );
    } catch (err) {
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
      }
    } finally {
      setBusyState((prev) => (prev && prev.seq === reqSeq && prev.scopeKey === reqKey ? null : prev));
    }
  };

  const handleToggleInherit = async (nextVal: boolean) => {
    if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER || !activeScopeId.trim()) return;
    const reqKey = requestScopeKeyRef.current;
    const reqSeq = ++writeReqSeqRef.current;
    setBusyState({ key: 'prefs', scopeKey: reqKey, seq: reqSeq });
    setError(null);
    try {
      await updateKnowledgeScopePrefsApi(
        { scopeType, scopeId: activeScopeId, inheritUserMounts: nextVal },
        reqOpts,
      );
    } catch (err) {
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
      }
    } finally {
      setBusyState((prev) => (prev && prev.seq === reqSeq && prev.scopeKey === reqKey ? null : prev));
    }
  };

  const handleToggleInheritedItem = async (item: KnowledgeMountEnrichedItem) => {
    if (scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER || !activeScopeId.trim()) return;
    const reqKey = requestScopeKeyRef.current;
    const reqSeq = ++writeReqSeqRef.current;
    const currentlyExcluded = item.effectiveMode === KNOWLEDGE_MOUNT_MODES.EXCLUDE;
    const desiredMode: KnowledgeMountMode = currentlyExcluded
      ? KNOWLEDGE_MOUNT_MODES.ACTIVE
      : KNOWLEDGE_MOUNT_MODES.EXCLUDE;
    // Parent/inherited baseline mode is `item.mountMode`. Remove the local override
    // ONLY when the desired mode matches what is already inherited from above.
    const inheritedMatchesDesired = item.mountMode === desiredMode;
    setBusyState({ key: `inh:${item.targetType}:${item.targetId}`, scopeKey: reqKey, seq: reqSeq });
    setError(null);
    try {
      if (item.overriddenByMountId && inheritedMatchesDesired) {
        await deleteKnowledgeMountApi(item.overriddenByMountId, reqOpts);
      } else {
        await saveKnowledgeMountApi(
          {
            scopeType,
            scopeId: activeScopeId,
            targetType: item.targetType,
            targetId: item.targetId,
            mountMode: desiredMode,
          },
          reqOpts,
        );
      }
    } catch (err) {
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
      }
    } finally {
      setBusyState((prev) => (prev && prev.seq === reqSeq && prev.scopeKey === reqKey ? null : prev));
    }
  };

  const handleMigrateLegacyPin = async (item: KnowledgeMountEnrichedItem) => {
    const destScopeType = scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER
      ? (selectedProjectKey ? KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT : KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT)
      : scopeType;
    const destScopeId = destScopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT
      ? selectedProjectKey
      : selectedOrgUnitId;
    if (!destScopeId.trim()) {
      setError(t('memoryCenter.knowledge.selectScopeFirst'));
      return;
    }
    const reqKey = requestScopeKeyRef.current;
    const reqSeq = ++writeReqSeqRef.current;
    setBusyState({ key: `mig:${item.targetType}:${item.targetId}`, scopeKey: reqKey, seq: reqSeq });
    setError(null);
    try {
      await migrateLegacyPinApi(
        {
          targetType: item.targetType,
          targetId: item.targetId,
          targetScopeType: destScopeType,
          targetScopeId: destScopeId,
        },
        reqOpts,
      );
    } catch (err) {
      if (reqSeq === writeReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
      }
    } finally {
      setBusyState((prev) => (prev && prev.seq === reqSeq && prev.scopeKey === reqKey ? null : prev));
    }
  };

  const handleOpenOutline = async (folderId: string) => {
    const reqKey = requestScopeKeyRef.current;
    const seq = ++outlineReqSeqRef.current;
    setOutlineLoading(true);
    setError(null);
    try {
      const data = await fetchFolderOutlineApi(folderId, {
        ...reqOpts,
        sessionName,
        orgUnitIds: stableRequestOrgUnitIds,
        projectKey: requestProjectKey,
      });
      if (seq !== outlineReqSeqRef.current || reqKey !== requestScopeKeyRef.current) return;
      setOutlineData(data);
    } catch (err) {
      if (seq !== outlineReqSeqRef.current || reqKey !== requestScopeKeyRef.current) return;
      setError(err instanceof Error ? err.message : t('memoryCenter.knowledge.actionFailed'));
    } finally {
      if (seq === outlineReqSeqRef.current && reqKey === requestScopeKeyRef.current) {
        setOutlineLoading(false);
      }
    }
  };

  const sourceLabel = (item: KnowledgeMountEnrichedItem) => {
    const st = item.sourceScopeType ?? item.scopeType;
    if (st === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER) return t('memoryCenter.knowledge.fromGlobal');
    if (st === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT) return t('memoryCenter.knowledge.fromOrgUnit');
    return t('memoryCenter.scopeProject');
  };

  const indexBadgeLabel = (status: string | null | undefined) => {
    switch (status) {
      case 'indexed':
        return t('memoryCenter.knowledge.statusIndexed');
      case 'lexical_only':
        return t('memoryCenter.knowledge.statusLexical');
      case 'unsupported':
        return t('memoryCenter.knowledge.statusMetaOnly');
      case 'empty':
        return t('memoryCenter.knowledge.statusEmpty');
      case 'failed':
        return t('memoryCenter.knowledge.statusFailed');
      default:
        return t('memoryCenter.knowledge.statusPending');
    }
  };

  const missingScopeId = scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && !activeScopeId.trim();
  const l0 = visibleOverview?.effectiveL0;
  const usedTokens = l0?.estimatedTokens ?? 0;
  const tokenPct = Math.min(100, Math.round((usedTokens / KNOWLEDGE_MOUNT_L0_MAX_TOKENS) * 100));

  const pickerQuery = pickerSearch.trim().toLowerCase();
  const filteredFolders = useMemo(() => {
    if (!catalog) return [];
    const all = [...catalog.folders, ...catalog.sharedFolders];
    return pickerQuery ? all.filter((f) => f.name.toLowerCase().includes(pickerQuery)) : all;
  }, [catalog, pickerQuery]);

  const filteredDocs = useMemo(() => {
    if (!catalog) return [];
    const all = [...catalog.docs, ...catalog.sharedDocs];
    return pickerQuery ? all.filter((d) => d.name.toLowerCase().includes(pickerQuery)) : all;
  }, [catalog, pickerQuery]);

  const renderMountRow = (
    item: KnowledgeMountEnrichedItem,
    variant: 'own' | 'inherited' | 'legacy',
  ) => {
    const isFolder = item.targetType === KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER;
    const isExcluded = variant === 'inherited'
      ? item.effectiveMode === KNOWLEDGE_MOUNT_MODES.EXCLUDE
      : item.mountMode === KNOWLEDGE_MOUNT_MODES.EXCLUDE;
    const isFolded = isFolder && (item.accessibleDocCount ?? 0) > KNOWLEDGE_MOUNT_INLINE_DOC_LIMIT;
    const key = variant === 'legacy'
      ? `mig:${item.targetType}:${item.targetId}`
      : variant === 'inherited'
        ? `inh:${item.targetType}:${item.targetId}`
        : `del:${item.id}`;
    const isBusy = busyKey === key || busyKey === `mode:${item.id}`;

    return (
      <div
        key={`${variant}:${item.id}`}
        class={`km-row${isExcluded ? ' is-excluded' : ''}${item.missing ? ' is-missing' : ''}`}
        data-testid={`km-row-${variant}-${item.targetId}`}
      >
        <div class="km-row-main">
          <div class="km-row-title-line">
            <span class="km-row-icon" aria-hidden="true">{isFolder ? '📁' : '📄'}</span>
            {!isFolder && !item.missing && onOpenCloudDoc ? (
              <button
                type="button"
                class="km-row-title-btn"
                onClick={() => onOpenCloudDoc(item.targetId)}
              >
                {item.targetName}
              </button>
            ) : (
              <span class="km-row-title">{item.targetName}</span>
            )}
            <span class={`mc-badge ${isExcluded ? 'mc-badge-warn' : 'mc-badge-scope'}`}>
              {isExcluded ? t('memoryCenter.knowledge.modeExclude') : t('memoryCenter.knowledge.modeActive')}
            </span>
            {variant === 'inherited' && (
              <span class="mc-badge mc-badge-muted">{sourceLabel(item)}</span>
            )}
            {item.fromLegacyPin && (
              <span class="mc-badge mc-badge-locked">{t('memoryCenter.knowledge.legacyPinBadge')}</span>
            )}
            {isFolder && !item.missing && (
              <span class="mc-badge mc-badge-muted">
                {t('memoryCenter.knowledge.docCount', { count: item.accessibleDocCount ?? 0 })}
              </span>
            )}
            {isFolded && (
              <span class="mc-badge mc-badge-always">{t('memoryCenter.knowledge.foldedBadge')}</span>
            )}
            {item.missing ? (
              <span class="mc-badge mc-badge-warn">{t('memoryCenter.knowledge.missingBadge')}</span>
            ) : item.indexStatus ? (
              <span class={`mc-badge ${indexStatusBadgeClass(item.indexStatus)}`}>
                {indexBadgeLabel(item.indexStatus)}
              </span>
            ) : null}
          </div>
          {item.targetSummary && (
            <p class="km-row-summary">{item.targetSummary}</p>
          )}
        </div>

        <div class="km-row-actions">
          {isFolder && !item.missing && (
            <button
              type="button"
              class="mc-btn mc-btn-ghost mc-btn-xs"
              data-testid={`km-outline-${item.targetId}`}
              disabled={outlineLoading || loading}
              onClick={() => { void handleOpenOutline(item.targetId); }}
            >
              {t('memoryCenter.knowledge.viewOutline')}
            </button>
          )}
          {!isFolder && !item.missing && onOpenCloudDoc && (
            <button
              type="button"
              class="mc-btn mc-btn-ghost mc-btn-xs"
              onClick={() => onOpenCloudDoc(item.targetId)}
            >
              {t('memoryCenter.knowledge.openDoc')}
            </button>
          )}
          {variant === 'own' && (
            <>
              <button
                type="button"
                class={`mc-btn mc-btn-xs${isExcluded ? ' mc-btn-secondary' : ' mc-btn-ghost'}`}
                data-testid={`km-own-toggle-${item.id}`}
                disabled={isBusy || loading || sharedSession}
                onClick={() => { void handleToggleOwnItemMode(item); }}
              >
                {isExcluded ? t('memoryCenter.knowledge.restoreActive') : t('memoryCenter.knowledge.excludeHere')}
              </button>
              <button
                type="button"
                class="mc-btn mc-btn-danger mc-btn-xs"
                data-testid={`km-remove-${item.id}`}
                disabled={isBusy || loading || sharedSession}
                onClick={() => { void handleRemoveMount(item.id); }}
              >
                {t('memoryCenter.knowledge.remove')}
              </button>
            </>
          )}
          {variant === 'inherited' && scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && (
            <button
              type="button"
              class={`mc-btn mc-btn-xs${isExcluded ? ' mc-btn-secondary' : ' mc-btn-ghost'}`}
              data-testid={`km-toggle-${item.targetId}`}
              disabled={isBusy || loading || sharedSession}
              onClick={() => { void handleToggleInheritedItem(item); }}
            >
              {isExcluded ? t('memoryCenter.knowledge.restoreActive') : t('memoryCenter.knowledge.excludeHere')}
            </button>
          )}
          {variant === 'legacy' && (
            <button
              type="button"
              class="mc-btn mc-btn-primary mc-btn-xs"
              data-testid={`km-migrate-${item.targetId}`}
              disabled={isBusy || loading || (!selectedProjectKey && !selectedOrgUnitId)}
              onClick={() => { void handleMigrateLegacyPin(item); }}
            >
              {t('memoryCenter.knowledge.moveToCurrentScope')}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div class="mc-section-stack km-tab" data-testid="mc-knowledge-tab">
      <div class="mc-toolbar">
        <div class="mc-scope-pills" role="tablist" aria-label={t('memoryCenter.scopeSelectorAria')}>
          {!sharedSession && (
            <button
              type="button"
              class={`mc-pill${scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.USER ? ' is-active' : ''}`}
              data-testid="km-scope-user"
              onClick={() => setScopeType(KNOWLEDGE_MOUNT_SCOPE_TYPES.USER)}
            >
              {t('memoryCenter.scopeUser')}
            </button>
          )}
          <button
            type="button"
            class={`mc-pill${scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT ? ' is-active' : ''}`}
            data-testid="km-scope-org"
            onClick={() => setScopeType(KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT)}
          >
            {t('memoryCenter.scopeOrgUnit')}
          </button>
          <button
            type="button"
            class={`mc-pill${scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT ? ' is-active' : ''}`}
            data-testid="km-scope-project"
            onClick={() => setScopeType(KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT)}
          >
            {t('memoryCenter.scopeProject')}
          </button>
        </div>

        <div class="mc-toolbar-actions">
          <button
            type="button"
            class="mc-btn mc-btn-primary mc-btn-sm"
            data-testid="km-add-mount-btn"
            disabled={missingScopeId || sharedSession}
            onClick={() => { void openPicker('folder'); }}
          >
            {t('memoryCenter.knowledge.mountBtn')}
          </button>
        </div>
      </div>

      {scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.ORG_UNIT && (
        <div class="mc-filters">
          <label class="mc-field" style={{ flex: '1 1 220px' }}>
            <span>{t('memoryCenter.orgUnitSelectLabel')}</span>
            <select
              class="mc-select"
              data-testid="km-org-unit-select"
              value={selectedOrgUnitId}
              onChange={(e) => {
                userTouchedOrgRef.current = true;
                didAutoSelectOrgRef.current = true;
                setSelectedOrgUnitId((e.currentTarget as HTMLSelectElement).value);
              }}
            >
              <option value="">{t('memoryCenter.orgUnitSelectPlaceholder')}</option>
              {orgUnits.map((u) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      {scopeType === KNOWLEDGE_MOUNT_SCOPE_TYPES.PROJECT && (
        <div class="mc-filters">
          <label class="mc-field" style={{ flex: '1 1 220px' }}>
            <span>{t('memoryCenter.knowledge.projectSelectLabel')}</span>
            <select
              class="mc-select"
              data-testid="km-project-select"
              value={selectedProjectKey}
              onChange={(e) => setSelectedProjectKey(((e.currentTarget ?? e.target) as HTMLSelectElement).value)}
            >
              <option value="">{t('memoryCenter.knowledge.projectSelectPlaceholder')}</option>
              {projectOptions.map((p) => (
                <option key={p.key} value={p.key}>{p.label}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      {scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && !missingScopeId && visibleOverview && (
        <label class="mc-info-banner km-inherit-banner" data-testid="km-inherit-toggle-row">
          <input
            type="checkbox"
            checked={!visibleOverview.inheritUserMounts}
            disabled={busyKey === 'prefs' || loading || sharedSession}
            data-testid="km-only-current-scope-checkbox"
            onChange={(e) => {
              const onlyCurrent = (e.currentTarget as HTMLInputElement).checked;
              void handleToggleInherit(!onlyCurrent);
            }}
          />
          <span class="mc-info-text">{t('memoryCenter.knowledge.onlyCurrentScopeLabel')}</span>
        </label>
      )}

      {pendingMountTarget && (
        <div class="mc-hint-banner km-pending-mount" data-testid="km-pending-mount-banner">
          <span>
            {t('memoryCenter.knowledge.pendingMountHint', {
              name: pendingMountTarget.targetName || pendingMountTarget.targetId,
            })}
          </span>
          <div class="km-pending-actions">
            <button
              type="button"
              class="mc-btn mc-btn-primary mc-btn-xs"
              disabled={missingScopeId || sharedSession}
              data-testid="km-confirm-pending-mount"
              onClick={() => { void handleMountTarget(pendingMountTarget.targetType, pendingMountTarget.targetId, 'active'); }}
            >
              {t('memoryCenter.knowledge.mountHere')}
            </button>
            <button
              type="button"
              class="mc-btn mc-btn-ghost mc-btn-xs"
              onClick={() => onConsumePendingMountTarget?.()}
            >
              {t('memoryCenter.dismiss')}
            </button>
          </div>
        </div>
      )}

      {visibleOverview && (
        <div class="mc-budget-bar" data-testid="km-stats-bar">
          <div class="mc-budget-meta">
            <span>{t('memoryCenter.knowledge.l0BudgetLabel')}</span>
            <span class="mc-budget-value">
              {t('memoryCenter.knowledge.l0Stats', {
                docs: l0?.effectiveDocCount ?? 0,
                folded: l0?.foldedFolderCount ?? 0,
                tokens: usedTokens.toLocaleString(),
                max: KNOWLEDGE_MOUNT_L0_MAX_TOKENS.toLocaleString(),
              })}
            </span>
          </div>
          <div class="mc-budget-track">
            <div class={`mc-budget-fill${tokenPct >= 85 ? ' is-warn' : ''}`} style={{ width: `${tokenPct}%` }} />
          </div>
        </div>
      )}

      {error && (
        <div class="mc-error-banner" role="alert">
          <span>{error}</span>
          <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" onClick={() => setError(null)}>×</button>
        </div>
      )}

      {pickerOpen && (
        <div class="mc-editor-card km-picker" data-testid="km-picker">
          <div class="km-picker-head">
            <h4 class="mc-editor-title">{t('memoryCenter.knowledge.pickerTitle')}</h4>
            <button
              type="button"
              class="mc-btn mc-btn-ghost mc-btn-xs"
              onClick={() => setPickerOpen(false)}
            >
              {t('common.close', 'Close')}
            </button>
          </div>
          <div class="mc-filters">
            <div class="mc-scope-pills">
              <button
                type="button"
                class={`mc-pill${pickerTab === 'folder' ? ' is-active' : ''}`}
                onClick={() => setPickerTab('folder')}
              >
                {t('memoryCenter.knowledge.pickerFolders')}
              </button>
              <button
                type="button"
                class={`mc-pill${pickerTab === 'doc' ? ' is-active' : ''}`}
                onClick={() => setPickerTab('doc')}
              >
                {t('memoryCenter.knowledge.pickerDocs')}
              </button>
            </div>
            <input
              type="search"
              class="mc-search-input"
              placeholder={t('memoryCenter.knowledge.pickerSearchPlaceholder')}
              value={pickerSearch}
              data-testid="km-picker-search"
              onInput={(e) => setPickerSearch((e.currentTarget as HTMLInputElement).value)}
            />
          </div>
          {catalogLoading ? (
            <div class="mc-loading">{t('common.loading', 'Loading...')}</div>
          ) : pickerTab === 'folder' ? (
            <div class="km-picker-list">
              {filteredFolders.length === 0 ? (
                <div class="mc-empty-inline">{t('memoryCenter.knowledge.pickerEmpty')}</div>
              ) : filteredFolders.map((f) => (
                <div key={f.id} class="km-picker-row">
                  <span class="km-row-title">📁 {f.name}</span>
                  <button
                    type="button"
                    class="mc-btn mc-btn-primary mc-btn-xs"
                    data-testid={`km-pick-folder-${f.id}`}
                    disabled={busyKey === `mount:cloud_folder:${f.id}`}
                    onClick={() => { void handleMountTarget(KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_FOLDER, f.id, 'active'); }}
                  >
                    {t('memoryCenter.knowledge.mountHere')}
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div class="km-picker-list">
              {filteredDocs.length === 0 ? (
                <div class="mc-empty-inline">{t('memoryCenter.knowledge.pickerEmpty')}</div>
              ) : filteredDocs.map((d) => (
                <div key={d.id} class="km-picker-row">
                  <span class="km-row-title">📄 {d.name}</span>
                  <button
                    type="button"
                    class="mc-btn mc-btn-primary mc-btn-xs"
                    data-testid={`km-pick-doc-${d.id}`}
                    disabled={busyKey === `mount:cloud_doc:${d.id}`}
                    onClick={() => { void handleMountTarget(KNOWLEDGE_MOUNT_TARGET_TYPES.CLOUD_DOC, d.id, 'active'); }}
                  >
                    {t('memoryCenter.knowledge.mountHere')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {outlineData && (
        <div class="mc-editor-card km-outline-card" data-testid="km-outline-card">
          <div class="km-picker-head">
            <h4 class="mc-editor-title">
              {t('memoryCenter.knowledge.outlineTitle', { name: outlineData.folderName, count: outlineData.docCount })}
            </h4>
            <button type="button" class="mc-btn mc-btn-ghost mc-btn-xs" onClick={() => setOutlineData(null)}>
              {t('common.close', 'Close')}
            </button>
          </div>
          <pre class="km-outline-pre">{outlineData.markdown}</pre>
        </div>
      )}

      {loading && !visibleOverview ? (
        <div class="mc-loading">{t('common.loading', 'Loading...')}</div>
      ) : missingScopeId ? (
        <div class="mc-empty-inline">{t('memoryCenter.knowledge.selectScopeFirst')}</div>
      ) : !visibleOverview ? (
        <div class="mc-empty-inline">{t('memoryCenter.knowledge.loadFailed')}</div>
      ) : (
        <>
          <section class="mc-category-group" data-testid="km-own-section">
            <div class="mc-category-header km-section-head">
              <span>{t('memoryCenter.knowledge.ownSectionTitle')}</span>
              <span class="mc-badge mc-badge-muted">{visibleOverview.ownMounts.length}</span>
            </div>
            <div class="mc-item-list">
              {visibleOverview.ownMounts.length === 0 ? (
                <div class="mc-empty-inline">{t('memoryCenter.knowledge.ownEmpty')}</div>
              ) : visibleOverview.ownMounts.map((item) => renderMountRow(item, 'own'))}
            </div>
          </section>

          {scopeType !== KNOWLEDGE_MOUNT_SCOPE_TYPES.USER && (
            <section class="mc-category-group" data-testid="km-inherited-section">
              <div class="mc-category-header km-section-head">
                <span>{t('memoryCenter.knowledge.inheritedSectionTitle')}</span>
                <span class="mc-badge mc-badge-muted">{visibleOverview.inheritedMounts.length}</span>
              </div>
              <div class="mc-item-list">
                {visibleOverview.inheritedMounts.length === 0 ? (
                  <div class="mc-empty-inline">
                    {visibleOverview.inheritUserMounts
                      ? t('memoryCenter.knowledge.inheritedEmpty')
                      : t('memoryCenter.knowledge.inheritedDisabled')}
                  </div>
                ) : visibleOverview.inheritedMounts.map((item) => renderMountRow(item, 'inherited'))}
              </div>
            </section>
          )}

          {visibleOverview.legacyPins.length > 0 && (
            <section class="mc-category-group" data-testid="km-legacy-section">
              <div class="mc-category-header km-section-head">
                <span>{t('memoryCenter.knowledge.legacySectionTitle')}</span>
                <span class="mc-badge mc-badge-locked">{visibleOverview.legacyPins.length}</span>
              </div>
              <div class="mc-item-list">
                {visibleOverview.legacyPins.map((item) => renderMountRow(item, 'legacy'))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
