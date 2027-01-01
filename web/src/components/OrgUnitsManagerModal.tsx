import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  ORG_UNIT_BINDING_TARGET_TYPES,
  ORG_UNIT_DELETE_MODES,
  ORG_UNIT_IDENTITY_MAX_CHARS,
  ORG_UNIT_KINDS,
  ORG_UNIT_KIND_LIST,
  ORG_UNIT_MAX_DEPTH,
  orgUnitIdentityContentError,
  orgUnitIdentityContentLength,
  orgUnitNameError,
  resolveOrgUnitAncestorChain,
  type OrgUnitBindingTargetType,
  type OrgUnitDeleteMode,
  type OrgUnitKind,
  type OrgUnitRecord,
} from '@shared/org-units.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';
import {
  createOrgUnitApi,
  deleteOrgUnitApi,
  updateOrgUnitApi,
  upsertOrgUnitBindingApi,
} from '../org-units-api.js';
import { fetchChannelSessionOptions } from '../api/channels.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import {
  applyOrgUnitsSnapshot,
  buildOrgUnitTreeNodes,
  getSelectableParentUnits,
  useOrgUnitsSnapshot,
  type OrgUnitTreeNode,
} from '../stores/org-units-store.js';
import { formatWorkPlanTargetReadable } from '../util/agent-session-picker.js';
import { resolveSelectedSessionOption } from '../util/channel-plugins-ui.js';
import {
  AgentSessionPickerModal,
  AgentSessionPickerTrigger,
  hasOpenAgentSessionPicker,
} from './AgentSessionPicker.js';
import { resolveOrgUnitErrorMessage } from './org-unit-errors.js';

export interface OrgManagerSessionOption {
  serverId: string;
  serverName?: string;
  sessionKey: string;
  label: string;
  project?: string;
  online?: boolean | null;
}

export interface OrgUnitsManagerModalProps {
  accountUserId?: string | null;
  relayOrigin?: string | null;
  activeServerId?: string | null;
  activeSessionKey?: string | null;
  serverNamesById?: Record<string, string> | null;
  initialUnitId?: string | null;
  knownMainSessions?: readonly OrgManagerSessionOption[];
  knownProjects?: readonly { key: string; label: string }[];
  onClose: () => void;
  onOpenQuickInit?: () => void;
}

function parseSessionBindingKey(raw: string): { serverId: string; sessionName: string } | null {
  const clean = raw.trim();
  const idx = clean.indexOf(':');
  if (idx <= 0 || idx >= clean.length - 1) return null;
  const serverId = clean.slice(0, idx).trim();
  const sessionName = clean.slice(idx + 1).trim();
  if (!serverId || !sessionName) return null;
  return { serverId, sessionName };
}

/**
 * Resolve the displayed trigger option with strict online-status precedence:
 *   1. explicit live local boolean (`knownMainSessions`)
 *   2. explicit picked option boolean (authoritative Quick-Collab candidate on selection)
 *   3. explicit channel snapshot boolean (`remoteSessions`)
 *   4. null (unknown)
 */
function resolveTriggerSessionOption(
  serverId: string,
  sessionName: string,
  picked: WorkPlanSessionOption | null,
  liveLocalByKey: ReadonlyMap<string, WorkPlanSessionOption>,
  remoteSnapshotByKey: ReadonlyMap<string, WorkPlanSessionOption>,
  serverNamesById: Record<string, string>,
): WorkPlanSessionOption | null {
  const key = `${serverId}\0${sessionName}`;
  const liveLocal = liveLocalByKey.get(key) ?? null;
  const snapshot = remoteSnapshotByKey.get(key) ?? null;
  const samePicked = picked && picked.serverId === serverId && picked.sessionName === sessionName ? picked : null;
  const base = resolveSelectedSessionOption(serverId, sessionName, [], serverNamesById);
  if (!base) return null;

  const pickRichServerName = (...candidates: Array<string | null | undefined>) => {
    for (const name of candidates) {
      const clean = name?.trim();
      if (clean && clean !== serverId) return clean;
    }
    return base.serverName || serverId;
  };

  const online: boolean | null = typeof liveLocal?.online === 'boolean'
    ? liveLocal.online
    : typeof samePicked?.online === 'boolean'
      ? samePicked.online
      : typeof snapshot?.online === 'boolean'
        ? snapshot.online
        : null;

  return {
    serverId,
    serverName: pickRichServerName(liveLocal?.serverName, samePicked?.serverName, snapshot?.serverName, serverNamesById[serverId]),
    sessionName,
    sessionLabel: liveLocal?.sessionLabel || samePicked?.sessionLabel || snapshot?.sessionLabel || null,
    projectName: liveLocal?.projectName || samePicked?.projectName || snapshot?.projectName || null,
    projectDir: liveLocal?.projectDir || samePicked?.projectDir || snapshot?.projectDir || null,
    online,
  };
}

function encodeHeadValue(serverId: string | null | undefined, sessionKey: string | null | undefined): string {
  if (!serverId || !sessionKey) return '';
  return `${serverId}\0${sessionKey}`;
}

function decodeHeadValue(raw: string): { headServerId: string | null; headSessionKey: string | null } {
  if (!raw) return { headServerId: null, headSessionKey: null };
  const idx = raw.indexOf('\0');
  if (idx <= 0 || idx >= raw.length - 1) return { headServerId: null, headSessionKey: null };
  return {
    headServerId: raw.slice(0, idx),
    headSessionKey: raw.slice(idx + 1),
  };
}

export function OrgUnitsManagerModal({
  accountUserId,
  relayOrigin,
  activeServerId = null,
  activeSessionKey = null,
  serverNamesById = null,
  initialUnitId,
  knownMainSessions = [],
  knownProjects = [],
  onClose,
  onOpenQuickInit,
}: OrgUnitsManagerModalProps) {
  const { t } = useTranslation();
  const { units, bindings, loading, loaded, error: storeError, refresh } = useOrgUnitsSnapshot({
    accountUserId,
    relayOrigin,
  });

  const [selectedUnitId, setSelectedUnitId] = useState<string | null>(initialUnitId ?? null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [creatingParentId, setCreatingParentId] = useState<string | null | undefined>(undefined);

  // Form draft for creating or editing a unit.
  const [draftName, setDraftName] = useState('');
  const [draftKind, setDraftKind] = useState<OrgUnitKind>(ORG_UNIT_KINDS.DEPARTMENT);
  const [draftParentId, setDraftParentId] = useState<string>('');
  const [draftHead, setDraftHead] = useState<string>('');
  const [draftIdentity, setDraftIdentity] = useState('');

  // Binding form.
  const [bindType, setBindType] = useState<OrgUnitBindingTargetType>(ORG_UNIT_BINDING_TARGET_TYPES.PROJECT);
  const [bindKey, setBindKey] = useState('');

  // Unified AgentSessionPicker state (`head` or `binding`).
  const [activePicker, setActivePicker] = useState<null | 'head' | 'binding'>(null);
  const [pickedHeadOption, setPickedHeadOption] = useState<WorkPlanSessionOption | null>(null);
  const [pickedBindingOption, setPickedBindingOption] = useState<WorkPlanSessionOption | null>(null);
  const [remoteSessions, setRemoteSessions] = useState<WorkPlanSessionOption[]>([]);
  const [remoteServerNames, setRemoteServerNames] = useState<Record<string, string>>({});

  // Delete confirmation panel.
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteMode, setDeleteMode] = useState<OrgUnitDeleteMode>(ORG_UNIT_DELETE_MODES.REPARENT);

  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');
  const [notice, setNotice] = useState('');
  const overlayRef = useRef<HTMLDivElement | null>(null);

  const unitById = useMemo(() => {
    const map = new Map<string, OrgUnitRecord>();
    for (const u of units) map.set(u.id, u);
    return map;
  }, [units]);

  const treeNodes = useMemo(() => buildOrgUnitTreeNodes(units), [units]);

  // Expand all root nodes once on initial load so the tree feels immediately usable.
  useEffect(() => {
    if (units.length === 0) return;
    setExpandedIds((prev) => {
      if (prev.size > 0) return prev;
      const next = new Set<string>();
      for (const u of units) {
        if (u.parentId === null) next.add(u.id);
      }
      return next;
    });
  }, [units]);

  useEffect(() => {
    if (creatingParentId !== undefined) return;
    if (selectedUnitId && unitById.has(selectedUnitId)) return;
    if (initialUnitId && unitById.has(initialUnitId)) {
      setSelectedUnitId(initialUnitId);
      return;
    }
    setSelectedUnitId(treeNodes[0]?.unit.id ?? null);
  }, [creatingParentId, initialUnitId, selectedUnitId, treeNodes, unitById]);

  const isCreating = creatingParentId !== undefined;
  const selectedUnit = isCreating ? null : (selectedUnitId ? unitById.get(selectedUnitId) ?? null : null);

  useEffect(() => {
    setShowDeleteConfirm(false);
    setLocalError('');
    setNotice('');
    setActivePicker(null);
    setPickedHeadOption(null);
    setPickedBindingOption(null);
    setBindKey('');
    if (isCreating) {
      setDraftName('');
      setDraftKind(creatingParentId ? ORG_UNIT_KINDS.DEPARTMENT : ORG_UNIT_KINDS.GROUP);
      setDraftParentId(creatingParentId ?? '');
      setDraftHead('');
      setDraftIdentity('');
      return;
    }
    if (selectedUnit) {
      setDraftName(selectedUnit.name);
      setDraftKind(selectedUnit.kind);
      setDraftParentId(selectedUnit.parentId ?? '');
      setDraftHead(encodeHeadValue(selectedUnit.headServerId, selectedUnit.headSessionKey));
      setDraftIdentity(selectedUnit.identityContent);
    }
  }, [creatingParentId, isCreating, selectedUnit?.id, selectedUnit?.updatedAt]);

  const serverNamesByIdRef = useRef(serverNamesById);
  serverNamesByIdRef.current = serverNamesById;

  useEffect(() => {
    // fetchChannelSessionOptions queries local /api/server directly without relayOrigin;
    // skip when viewing a relay-scoped account to prevent cross-account leakage.
    if (relayOrigin) {
      setRemoteSessions([]);
      setRemoteServerNames({});
      return;
    }
    const controller = new AbortController();
    void fetchChannelSessionOptions(controller.signal, serverNamesByIdRef.current, { includeSubSessions: true })
      .then((res) => {
        if (controller.signal.aborted) return;
        const nextNames: Record<string, string> = {};
        for (const srv of res.servers) {
          if (srv.id && srv.name) nextNames[srv.id] = srv.name;
        }
        setRemoteServerNames(nextNames);
        setRemoteSessions(res.sessions);
      })
      .catch(() => {
        // Non-fatal: keep knownMainSessions and any live Quick-Collab candidates.
      });
    return () => controller.abort();
  }, [accountUserId, relayOrigin]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasOpenAgentSessionPicker()) return;
      const overlays = document.querySelectorAll('.dialog-overlay');
      if (overlays.length > 0 && overlays[overlays.length - 1] !== overlayRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const selectableParents = useMemo(
    () => getSelectableParentUnits(units, isCreating ? null : selectedUnit?.id ?? null),
    [isCreating, selectedUnit?.id, units],
  );

  const selectedChain = useMemo(
    () => (selectedUnit ? resolveOrgUnitAncestorChain(units, selectedUnit.id) : []),
    [selectedUnit, units],
  );

  const selectedUnitDepth = selectedChain.length;
  const canAddChild = Boolean(selectedUnit && selectedUnitDepth < ORG_UNIT_MAX_DEPTH);

  const selectedBindings = useMemo(
    () => (selectedUnit ? bindings.filter((b) => b.unitId === selectedUnit.id) : []),
    [bindings, selectedUnit],
  );

  const identityLength = orgUnitIdentityContentLength(draftIdentity);
  const identityErr = orgUnitIdentityContentError(draftIdentity);
  const nameErr = orgUnitNameError(draftName);

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSave = async () => {
    if (busy) return;
    if (nameErr) {
      setLocalError(t(`orgUnits.errors.${nameErr}`, { defaultValue: t('orgUnits.errors.generic') }));
      return;
    }
    if (identityErr) {
      setLocalError(t('orgUnits.errors.org_unit_identity_too_large', { limit: ORG_UNIT_IDENTITY_MAX_CHARS }));
      return;
    }
    setBusy(true);
    setLocalError('');
    setNotice('');
    try {
      const { headServerId, headSessionKey } = decodeHeadValue(draftHead);
      if (isCreating) {
        const res = await createOrgUnitApi({
          parentId: draftParentId || null,
          kind: draftKind,
          name: draftName.trim(),
          headServerId,
          headSessionKey,
          identityContent: draftIdentity,
        });
        applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
        if (draftParentId) {
          setExpandedIds((prev) => {
            const next = new Set(prev);
            next.add(draftParentId);
            return next;
          });
        }
        setCreatingParentId(undefined);
        setSelectedUnitId(res.unit.id);
        setNotice(t('orgUnits.notice.created'));
      } else if (selectedUnit) {
        const res = await updateOrgUnitApi(selectedUnit.id, {
          parentId: draftParentId || null,
          kind: draftKind,
          name: draftName.trim(),
          headServerId,
          headSessionKey,
          identityContent: draftIdentity,
        });
        applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
        setNotice(t('orgUnits.notice.saved'));
      }
    } catch (err) {
      setLocalError(resolveOrgUnitErrorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const handleClearIdentity = async () => {
    setDraftIdentity('');
    if (!selectedUnit || isCreating || busy) return;
    setBusy(true);
    setLocalError('');
    setNotice('');
    try {
      const res = await updateOrgUnitApi(selectedUnit.id, { identityContent: '' });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
      setNotice(t('orgUnits.notice.identityCleared'));
    } catch (err) {
      setLocalError(resolveOrgUnitErrorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedUnit || busy) return;
    setBusy(true);
    setLocalError('');
    setNotice('');
    try {
      const res = await deleteOrgUnitApi(selectedUnit.id, deleteMode);
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
      setShowDeleteConfirm(false);
      setSelectedUnitId(null);
      setNotice(t('orgUnits.notice.deleted'));
    } catch (err) {
      setLocalError(resolveOrgUnitErrorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddBinding = async () => {
    const cleanKey = bindKey.trim();
    if (!selectedUnit || !cleanKey || busy) return;
    setBusy(true);
    setLocalError('');
    setNotice('');
    try {
      const res = await upsertOrgUnitBindingApi({
        targetType: bindType,
        targetKey: cleanKey,
        unitId: selectedUnit.id,
      });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
      setBindKey('');
      setPickedBindingOption(null);
      setNotice(t('orgUnits.notice.bindingAdded'));
    } catch (err) {
      setLocalError(resolveOrgUnitErrorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveBinding = async (targetType: OrgUnitBindingTargetType, targetKey: string) => {
    if (busy) return;
    setBusy(true);
    setLocalError('');
    setNotice('');
    try {
      const res = await upsertOrgUnitBindingApi({
        targetType,
        targetKey,
        unitId: null,
      });
      applyOrgUnitsSnapshot(res.snapshot, { accountUserId, relayOrigin });
      setNotice(t('orgUnits.notice.bindingRemoved'));
    } catch (err) {
      setLocalError(resolveOrgUnitErrorMessage(t, err));
    } finally {
      setBusy(false);
    }
  };

  const renderTree = (nodes: readonly OrgUnitTreeNode[]) => nodes.map((node) => {
    const hasChildren = node.children.length > 0;
    const isExpanded = expandedIds.has(node.unit.id);
    const isSelected = !isCreating && selectedUnit?.id === node.unit.id;
    const indentPx = Math.min(node.depth - 1, ORG_UNIT_MAX_DEPTH - 1) * 12 + 6;
    return (
      <div key={node.unit.id} role="treeitem" aria-expanded={hasChildren ? isExpanded : undefined}>
        <button
          type="button"
          class={`org-tree-row${isSelected ? ' is-selected' : ''}`}
          style={{ paddingLeft: `${indentPx}px` }}
          onClick={() => {
            setCreatingParentId(undefined);
            setSelectedUnitId(node.unit.id);
          }}
        >
          <span
            class={`org-tree-toggle${hasChildren ? '' : ' org-tree-toggle--spacer'}`}
            onClick={(e) => {
              if (!hasChildren) return;
              e.stopPropagation();
              toggleExpand(node.unit.id);
            }}
            aria-hidden={!hasChildren}
          >
            {hasChildren ? (isExpanded ? '▾' : '▸') : '·'}
          </span>
          <span class={`org-kind-badge org-kind-badge--${node.unit.kind}`}>
            {t(`orgUnits.kind.${node.unit.kind}`)}
          </span>
          <span class="org-tree-name" title={node.unit.name}>{node.unit.name}</span>
        </button>
        {hasChildren && isExpanded && (
          <div role="group">{renderTree(node.children)}</div>
        )}
      </div>
    );
  });

  const effectiveServerNamesById = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = { ...remoteServerNames };
    if (serverNamesById) {
      for (const [id, name] of Object.entries(serverNamesById)) {
        if (id && name) map[id] = name;
      }
    }
    for (const s of knownMainSessions) {
      if (s.serverId && s.serverName && !map[s.serverId]) {
        map[s.serverId] = s.serverName;
      }
    }
    return map;
  }, [knownMainSessions, remoteServerNames, serverNamesById]);

  const cleanActiveServer = activeServerId?.trim() || '';
  const cleanActiveSession = activeSessionKey?.trim() || '';

  const availableSessions = useMemo<WorkPlanSessionOption[]>(() => {
    const byKey = new Map<string, WorkPlanSessionOption>();
    const upsert = (opt: WorkPlanSessionOption) => {
      if (!opt.serverId || !opt.sessionName) return;
      const key = `${opt.serverId}\0${opt.sessionName}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          ...opt,
          serverName: opt.serverName || effectiveServerNamesById[opt.serverId] || opt.serverId,
        });
        return;
      }
      const nextServerName = opt.serverName && opt.serverName !== opt.serverId
        ? opt.serverName
        : (existing.serverName || opt.serverName || effectiveServerNamesById[opt.serverId] || opt.serverId);
      byKey.set(key, {
        ...existing,
        serverName: nextServerName,
        sessionLabel: opt.sessionLabel || existing.sessionLabel || null,
        projectName: opt.projectName || existing.projectName || null,
        projectDir: opt.projectDir || existing.projectDir || null,
        online: typeof opt.online === 'boolean' ? opt.online : existing.online,
      });
    };
    // Seed from the channel snapshot first, then overlay live knownMainSessions
    // so fresh online/offline transitions always override stale snapshot values.
    for (const s of remoteSessions) {
      upsert(s);
    }
    for (const s of knownMainSessions) {
      upsert({
        serverId: s.serverId,
        serverName: s.serverName || effectiveServerNamesById[s.serverId] || s.serverId,
        sessionName: s.sessionKey,
        sessionLabel: s.label || null,
        projectName: s.project ?? null,
        online: typeof s.online === 'boolean' ? s.online : null,
      });
    }
    // Always keep the explicit active (serverId, sessionKey) pair selectable even when
    // knownMainSessions has not loaded yet or a partial remote fetch omitted that server.
    if (cleanActiveServer && cleanActiveSession && !byKey.has(`${cleanActiveServer}\0${cleanActiveSession}`)) {
      const fallbackActive = resolveSelectedSessionOption(
        cleanActiveServer,
        cleanActiveSession,
        [],
        effectiveServerNamesById,
      );
      if (fallbackActive) upsert(fallbackActive);
    }
    return [...byKey.values()];
  }, [cleanActiveServer, cleanActiveSession, effectiveServerNamesById, knownMainSessions, remoteSessions]);

  const liveLocalByKey = useMemo(() => {
    const map = new Map<string, WorkPlanSessionOption>();
    for (const s of knownMainSessions) {
      if (!s.serverId || !s.sessionKey) continue;
      map.set(`${s.serverId}\0${s.sessionKey}`, {
        serverId: s.serverId,
        serverName: s.serverName || effectiveServerNamesById[s.serverId] || s.serverId,
        sessionName: s.sessionKey,
        sessionLabel: s.label || null,
        projectName: s.project ?? null,
        online: typeof s.online === 'boolean' ? s.online : null,
      });
    }
    return map;
  }, [effectiveServerNamesById, knownMainSessions]);

  const remoteSnapshotByKey = useMemo(() => {
    const map = new Map<string, WorkPlanSessionOption>();
    for (const s of remoteSessions) {
      if (!s.serverId || !s.sessionName) continue;
      map.set(`${s.serverId}\0${s.sessionName}`, {
        ...s,
        serverName: s.serverName || effectiveServerNamesById[s.serverId] || s.serverId,
      });
    }
    return map;
  }, [effectiveServerNamesById, remoteSessions]);

  const decodedHead = useMemo(() => decodeHeadValue(draftHead), [draftHead]);
  const selectedHeadOption = useMemo<WorkPlanSessionOption | null>(() => {
    if (!decodedHead.headServerId || !decodedHead.headSessionKey) return null;
    return resolveTriggerSessionOption(
      decodedHead.headServerId,
      decodedHead.headSessionKey,
      pickedHeadOption,
      liveLocalByKey,
      remoteSnapshotByKey,
      effectiveServerNamesById,
    );
  }, [decodedHead.headServerId, decodedHead.headSessionKey, effectiveServerNamesById, liveLocalByKey, pickedHeadOption, remoteSnapshotByKey]);

  const selectedBindingOption = useMemo<WorkPlanSessionOption | null>(() => {
    if (bindType !== ORG_UNIT_BINDING_TARGET_TYPES.SESSION || !bindKey.trim()) return null;
    const parsed = parseSessionBindingKey(bindKey);
    if (!parsed) return null;
    return resolveTriggerSessionOption(
      parsed.serverId,
      parsed.sessionName,
      pickedBindingOption,
      liveLocalByKey,
      remoteSnapshotByKey,
      effectiveServerNamesById,
    );
  }, [bindKey, bindType, effectiveServerNamesById, liveLocalByKey, pickedBindingOption, remoteSnapshotByKey]);

  const formatBindingLabel = (targetType: OrgUnitBindingTargetType, targetKey: string): string => {
    if (targetType !== ORG_UNIT_BINDING_TARGET_TYPES.SESSION) return targetKey;
    const parsed = parseSessionBindingKey(targetKey);
    if (!parsed) return targetKey;
    const resolved = resolveSelectedSessionOption(
      parsed.serverId,
      parsed.sessionName,
      availableSessions,
      effectiveServerNamesById,
    );
    if (!resolved) return targetKey;
    const hasRichInfo = Boolean(resolved.sessionLabel || resolved.projectName || (resolved.serverName && resolved.serverName !== resolved.serverId));
    return hasRichInfo
      ? formatWorkPlanTargetReadable(resolved, t('quick_collab.kind_sub'))
      : targetKey;
  };

  const effectiveHostServerId = cleanActiveServer || knownMainSessions[0]?.serverId || null;
  const effectiveHostSessionKey = cleanActiveServer && cleanActiveSession ? cleanActiveSession : null;

  const activeError = localError || (storeError ? resolveOrgUnitErrorMessage(t, storeError) : '');

  const modal = (
    <div
      ref={overlayRef}
      class="dialog-overlay session-settings-child-overlay org-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('orgUnits.manager.title')}
      data-testid="org-units-manager-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div class="org-modal-dialog">
        <header class="org-modal-header">
          <div class="org-modal-title-group">
            <h2 class="org-modal-title">{t('orgUnits.manager.title')}</h2>
          </div>
          <div class="org-modal-header-actions">
            {onOpenQuickInit && (
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-testid="org-open-quick-init-btn"
                onClick={onOpenQuickInit}
              >
                {t('orgUnits.manager.quickInit')}
              </button>
            )}
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              onClick={() => { void refresh({ force: true }); }}
              disabled={loading || busy}
            >
              {t('orgUnits.manager.refresh')}
            </button>
            <button
              type="button"
              class="org-modal-close"
              aria-label={t('common.close', 'Close')}
              onClick={onClose}
            >
              ×
            </button>
          </div>
        </header>

        <div class="org-modal-body">
          <aside class="org-manager-sidebar">
            <div class="org-manager-sidebar-toolbar">
              <button
                type="button"
                class="btn btn-primary btn-sm"
                data-testid="org-add-root-btn"
                disabled={busy}
                onClick={() => setCreatingParentId(null)}
              >
                {t('orgUnits.manager.addRoot')}
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-testid="org-add-child-btn"
                disabled={busy || !canAddChild}
                onClick={() => {
                  if (selectedUnit) setCreatingParentId(selectedUnit.id);
                }}
              >
                {t('orgUnits.manager.addChild')}
              </button>
            </div>
            <div class="org-manager-tree" role="tree" aria-label={t('orgUnits.manager.treeAria')}>
              {!loaded && loading ? (
                <div class="org-empty-state">{t('orgUnits.manager.loading')}</div>
              ) : treeNodes.length === 0 ? (
                <div class="org-empty-state">
                  <span>{t('orgUnits.manager.empty')}</span>
                  {onOpenQuickInit && (
                    <button type="button" class="btn btn-primary btn-sm" onClick={onOpenQuickInit}>
                      {t('orgUnits.manager.quickInit')}
                    </button>
                  )}
                </div>
              ) : (
                renderTree(treeNodes)
              )}
            </div>
          </aside>

          <section class="org-manager-detail">
            {activeError && (
              <div class="org-error-banner" role="alert">{activeError}</div>
            )}
            {notice && (
              <div class="org-info-banner" role="status">{notice}</div>
            )}

            {!isCreating && !selectedUnit ? (
              <div class="org-empty-state">{t('orgUnits.manager.selectOrCreate')}</div>
            ) : (
              <>
                {!isCreating && selectedUnit && (
                  <div class="org-form-field">
                    <span class="org-form-label">{t('orgUnits.manager.inheritancePreview')}</span>
                    <div class="org-chain-preview" data-testid="org-inheritance-preview">
                      <span class="org-chain-chip">{t('session.identityScope_user')}</span>
                      {selectedChain.map((item) => (
                        <span key={item.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span class="org-chain-sep" aria-hidden="true">›</span>
                          <span class={`org-chain-chip${item.id === selectedUnit.id ? ' is-current' : ''}`}>
                            <span>{t(`orgUnits.kind.${item.kind}`)}</span>
                            <span>{item.name}</span>
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div class="org-form-grid">
                  <label class="org-form-field">
                    <span class="org-form-label">{t('orgUnits.manager.nameLabel')}</span>
                    <input
                      class="input"
                      data-testid="org-unit-name-input"
                      value={draftName}
                      onInput={(e) => setDraftName((e.target as HTMLInputElement).value)}
                      placeholder={t('orgUnits.manager.namePlaceholder')}
                      disabled={busy}
                    />
                  </label>

                  <label class="org-form-field">
                    <span class="org-form-label">{t('orgUnits.manager.kindLabel')}</span>
                    <select
                      class="input"
                      data-testid="org-unit-kind-select"
                      value={draftKind}
                      onChange={(e) => setDraftKind((e.target as HTMLSelectElement).value as OrgUnitKind)}
                      disabled={busy}
                    >
                      {ORG_UNIT_KIND_LIST.map((kind) => (
                        <option key={kind} value={kind}>{t(`orgUnits.kind.${kind}`)}</option>
                      ))}
                    </select>
                  </label>

                  <label class="org-form-field">
                    <span class="org-form-label">{t('orgUnits.manager.parentLabel')}</span>
                    <select
                      class="input"
                      data-testid="org-unit-parent-select"
                      value={draftParentId}
                      onChange={(e) => setDraftParentId((e.target as HTMLSelectElement).value)}
                      disabled={busy}
                    >
                      <option value="">{t('orgUnits.manager.rootParent')}</option>
                      {selectableParents.map((unit) => (
                        <option key={unit.id} value={unit.id}>
                          {`${t(`orgUnits.kind.${unit.kind}`)} · ${unit.name}`}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div class="org-form-field">
                    <span class="org-form-label">{t('orgUnits.manager.headSessionLabel')}</span>
                    <AgentSessionPickerTrigger
                      selected={selectedHeadOption}
                      placeholder={t('orgUnits.manager.noHeadSession')}
                      disabled={busy}
                      allowClear
                      testId="org-unit-head-picker-trigger"
                      clearTestId="org-unit-head-picker-clear"
                      onOpen={() => setActivePicker('head')}
                      onClear={() => {
                        setDraftHead('');
                        setPickedHeadOption(null);
                      }}
                    />
                  </div>
                </div>

                <div class="org-form-field">
                  <div class="org-field-row" style={{ justifyContent: 'space-between' }}>
                    <span class="org-form-label">{t('orgUnits.manager.identityLabel')}</span>
                    <span class="org-form-label" data-testid="org-identity-count">
                      {t('orgUnits.manager.identityCount', {
                        count: identityLength,
                        limit: ORG_UNIT_IDENTITY_MAX_CHARS,
                      })}
                    </span>
                  </div>
                  <textarea
                    class="input org-identity-textarea"
                    data-testid="org-unit-identity-input"
                    value={draftIdentity}
                    onInput={(e) => setDraftIdentity((e.target as HTMLTextAreaElement).value)}
                    placeholder={t('orgUnits.manager.identityPlaceholder')}
                    disabled={busy}
                  />
                  <div class="org-field-row">
                    <button
                      type="button"
                      class="btn btn-primary btn-sm"
                      data-testid="org-save-unit-btn"
                      disabled={busy || Boolean(nameErr) || Boolean(identityErr)}
                      onClick={() => { void handleSave(); }}
                    >
                      {isCreating ? t('orgUnits.manager.createButton') : t('orgUnits.manager.saveButton')}
                    </button>
                    {isCreating ? (
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => setCreatingParentId(undefined)}
                      >
                        {t('common.cancel', 'Cancel')}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          class="btn btn-secondary btn-sm"
                          data-testid="org-clear-identity-btn"
                          disabled={busy || (!draftIdentity && !selectedUnit?.identityContent)}
                          onClick={() => { void handleClearIdentity(); }}
                        >
                          {t('orgUnits.manager.clearIdentity')}
                        </button>
                        <button
                          type="button"
                          class="btn btn-danger btn-sm"
                          data-testid="org-open-delete-btn"
                          disabled={busy}
                          onClick={() => setShowDeleteConfirm((prev) => !prev)}
                        >
                          {t('orgUnits.manager.deleteButton')}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {!isCreating && selectedUnit && showDeleteConfirm && (
                  <div class="org-delete-panel" data-testid="org-delete-confirm">
                    <div class="org-section-title">{t('orgUnits.manager.deleteConfirmTitle', { name: selectedUnit.name })}</div>
                    <label class="org-field-row" style={{ fontSize: 12 }}>
                      <input
                        type="radio"
                        name="org-delete-mode"
                        checked={deleteMode === ORG_UNIT_DELETE_MODES.REPARENT}
                        onChange={() => setDeleteMode(ORG_UNIT_DELETE_MODES.REPARENT)}
                      />
                      <span>{t('orgUnits.manager.deleteModeReparent')}</span>
                    </label>
                    <label class="org-field-row" style={{ fontSize: 12 }}>
                      <input
                        type="radio"
                        name="org-delete-mode"
                        checked={deleteMode === ORG_UNIT_DELETE_MODES.CASCADE}
                        onChange={() => setDeleteMode(ORG_UNIT_DELETE_MODES.CASCADE)}
                      />
                      <span>{t('orgUnits.manager.deleteModeCascade')}</span>
                    </label>
                    <div class="org-field-row">
                      <button
                        type="button"
                        class="btn btn-danger btn-sm"
                        data-testid="org-confirm-delete-btn"
                        disabled={busy}
                        onClick={() => { void handleDelete(); }}
                      >
                        {t('orgUnits.manager.deleteConfirmButton')}
                      </button>
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => setShowDeleteConfirm(false)}
                      >
                        {t('common.cancel', 'Cancel')}
                      </button>
                    </div>
                  </div>
                )}

                {!isCreating && selectedUnit && (
                  <div class="org-section-card">
                    <h3 class="org-section-title">{t('orgUnits.manager.bindingsTitle')}</h3>
                    {selectedBindings.length === 0 ? (
                      <div class="org-form-label">{t('orgUnits.manager.bindingsEmpty')}</div>
                    ) : (
                      <div class="org-binding-list">
                        {selectedBindings.map((b) => (
                          <div key={`${b.targetType}:${b.targetKey}`} class="org-binding-item">
                            <span class="org-kind-badge">{t(`orgUnits.bindingType.${b.targetType}`)}</span>
                            <span class="org-binding-key" title={b.targetKey}>
                              {formatBindingLabel(b.targetType, b.targetKey)}
                            </span>
                            <button
                              type="button"
                              class="btn btn-secondary btn-sm"
                              disabled={busy}
                              onClick={() => { void handleRemoveBinding(b.targetType, b.targetKey); }}
                            >
                              {t('orgUnits.manager.unbindButton')}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div class="org-field-row">
                      <select
                        class="input"
                        data-testid="org-binding-type-select"
                        value={bindType}
                        onChange={(e) => {
                          setBindType((e.target as HTMLSelectElement).value as OrgUnitBindingTargetType);
                          setBindKey('');
                          setPickedBindingOption(null);
                          setActivePicker(null);
                        }}
                        disabled={busy}
                      >
                        <option value={ORG_UNIT_BINDING_TARGET_TYPES.PROJECT}>{t('orgUnits.bindingType.project')}</option>
                        <option value={ORG_UNIT_BINDING_TARGET_TYPES.SESSION}>{t('orgUnits.bindingType.session')}</option>
                      </select>
                      {bindType === ORG_UNIT_BINDING_TARGET_TYPES.PROJECT && knownProjects.length > 0 ? (
                        <select
                          class="input"
                          style={{ flex: 1, minWidth: 160 }}
                          data-testid="org-binding-key-select"
                          value={bindKey}
                          onChange={(e) => setBindKey((e.target as HTMLSelectElement).value)}
                          disabled={busy}
                        >
                          <option value="">{t('orgUnits.manager.selectProjectPlaceholder')}</option>
                          {knownProjects.map((p) => (
                            <option key={p.key} value={p.key}>{p.label}</option>
                          ))}
                        </select>
                      ) : bindType === ORG_UNIT_BINDING_TARGET_TYPES.SESSION ? (
                        <div class="org-binding-session-picker-wrap">
                          <AgentSessionPickerTrigger
                            selected={selectedBindingOption}
                            placeholder={t('orgUnits.manager.selectSessionPlaceholder')}
                            disabled={busy}
                            allowClear
                            testId="org-binding-session-picker-trigger"
                            clearTestId="org-binding-session-picker-clear"
                            onOpen={() => setActivePicker('binding')}
                            onClear={() => {
                              setBindKey('');
                              setPickedBindingOption(null);
                            }}
                          />
                        </div>
                      ) : (
                        <input
                          class="input"
                          style={{ flex: 1, minWidth: 160 }}
                          data-testid="org-binding-key-input"
                          value={bindKey}
                          onInput={(e) => setBindKey((e.target as HTMLInputElement).value)}
                          placeholder={t('orgUnits.manager.projectKeyPlaceholder')}
                          disabled={busy}
                        />
                      )}
                      <button
                        type="button"
                        class="btn btn-primary btn-sm"
                        data-testid="org-add-binding-btn"
                        disabled={busy || !bindKey.trim()}
                        onClick={() => { void handleAddBinding(); }}
                      >
                        {t('orgUnits.manager.bindButton')}
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </div>
      <AgentSessionPickerModal
        open={activePicker !== null}
        title={activePicker === 'head'
          ? t('orgUnits.manager.pickHeadSessionTitle')
          : t('orgUnits.manager.pickBindingSessionTitle')}
        hostServerId={effectiveHostServerId}
        hostSessionKey={effectiveHostSessionKey}
        availableSessions={availableSessions}
        selectedTarget={activePicker === 'head'
          ? (selectedHeadOption ? { serverId: selectedHeadOption.serverId, sessionName: selectedHeadOption.sessionName } : null)
          : (selectedBindingOption ? { serverId: selectedBindingOption.serverId, sessionName: selectedBindingOption.sessionName } : null)}
        accountUserId={accountUserId}
        relayOrigin={relayOrigin}
        allowClear
        testIdPrefix={activePicker === 'head' ? 'org-unit-head-picker' : 'org-binding-session-picker'}
        onSelect={(next) => {
          if (activePicker === 'head') {
            setPickedHeadOption(next);
            setDraftHead(next ? encodeHeadValue(next.serverId, next.sessionName) : '');
          } else if (activePicker === 'binding') {
            setPickedBindingOption(next);
            setBindKey(next ? sessionIdentitySessionKey(next.serverId, next.sessionName) : '');
          }
        }}
        onClose={() => setActivePicker(null)}
      />
    </div>
  );

  return typeof document === 'undefined' ? modal : createPortal(modal, document.body);
}
