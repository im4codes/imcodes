import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { useTranslation } from 'react-i18next';
import {
  ORG_UNIT_MAX_DEPTH,
  extractSessionOrgProjectKeys,
  resolveSessionOrgUnitId,
  type OrgUnitBinding,
  type OrgUnitRecord,
} from '@shared/org-units.js';
import type { SessionInfo } from '../types.js';
import { buildOrgUnitTreeNodes, type OrgUnitTreeNode } from '../stores/org-units-store.js';

const LS_ORG_FOLDER_EXPANDED_PREFIX = 'imcodes_org_tree_expanded';

function storageKey(serverId?: string | null): string {
  return serverId ? `${LS_ORG_FOLDER_EXPANDED_PREFIX}:${serverId}` : LS_ORG_FOLDER_EXPANDED_PREFIX;
}

function loadExpandedFolders(serverId?: string | null): Set<string> {
  try {
    const raw = localStorage.getItem(storageKey(serverId));
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveExpandedFolders(serverId: string | null | undefined, set: Set<string>): void {
  try {
    localStorage.setItem(storageKey(serverId), JSON.stringify([...set]));
  } catch { /* ignore */ }
}

export interface OrgSidebarTreeViewProps {
  serverId?: string | null;
  units: readonly OrgUnitRecord[];
  bindings: readonly OrgUnitBinding[];
  sessions: readonly SessionInfo[];
  renderSessionItem: (session: SessionInfo) => ComponentChildren;
  renderDirectShared?: () => ComponentChildren;
}

export function OrgSidebarTreeView({
  serverId,
  units,
  bindings,
  sessions,
  renderSessionItem,
  renderDirectShared,
}: OrgSidebarTreeViewProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpandedFolders(serverId));

  useEffect(() => {
    setExpanded(loadExpandedFolders(serverId));
  }, [serverId]);

  const treeNodes = useMemo(() => buildOrgUnitTreeNodes(units), [units]);

  // Expand root units by default when no persisted expansion exists.
  useEffect(() => {
    if (units.length === 0) return;
    setExpanded((prev) => {
      if (prev.size > 0) return prev;
      const next = new Set<string>();
      for (const u of units) {
        if (u.parentId === null) next.add(u.id);
      }
      return next;
    });
  }, [units]);

  const { sessionsByUnit, ungrouped } = useMemo(() => {
    const byUnit = new Map<string, SessionInfo[]>();
    const unbound: SessionInfo[] = [];
    const validUnitIds = new Set(units.map((u) => u.id));
    for (const session of sessions) {
      const { projectKey, canonicalProjectKey } = extractSessionOrgProjectKeys(session);
      const unitId = resolveSessionOrgUnitId(bindings, {
        serverId: serverId ?? '',
        sessionName: session.name,
        projectKey,
        canonicalProjectKey,
      });
      if (unitId && validUnitIds.has(unitId)) {
        const list = byUnit.get(unitId);
        if (list) list.push(session);
        else byUnit.set(unitId, [session]);
      } else {
        unbound.push(session);
      }
    }
    return { sessionsByUnit: byUnit, ungrouped: unbound };
  }, [bindings, serverId, sessions, units]);

  const countSubtree = (node: OrgUnitTreeNode): number => {
    let total = sessionsByUnit.get(node.unit.id)?.length ?? 0;
    for (const child of node.children) total += countSubtree(child);
    return total;
  };

  const toggleFolder = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveExpandedFolders(serverId, next);
      return next;
    });
  };

  const renderNode = (node: OrgUnitTreeNode) => {
    const unitSessions = sessionsByUnit.get(node.unit.id) ?? [];
    const isExpanded = expanded.has(node.unit.id);
    const totalCount = countSubtree(node);
    const indentPx = Math.min(node.depth - 1, ORG_UNIT_MAX_DEPTH - 1) * 10 + 4;
    return (
      <div key={node.unit.id} class="sidebar-org-group" role="group" data-testid={`sidebar-org-folder-${node.unit.id}`}>
        <button
          type="button"
          class="sidebar-org-folder-row"
          style={{ paddingLeft: `${indentPx}px` }}
          aria-expanded={isExpanded}
          onClick={() => toggleFolder(node.unit.id)}
        >
          <span aria-hidden="true">{isExpanded ? '▾' : '▸'}</span>
          <span class={`org-kind-badge org-kind-badge--${node.unit.kind}`}>
            {t(`orgUnits.kind.${node.unit.kind}`)}
          </span>
          <span class="sidebar-org-folder-name" title={node.unit.name}>{node.unit.name}</span>
          <span class="sidebar-org-folder-count">{totalCount}</span>
        </button>
        {isExpanded && (
          <div class="sidebar-org-children">
            {unitSessions.map((session) => renderSessionItem(session))}
            {node.children.map((child) => renderNode(child))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div data-testid="sidebar-org-tree-view">
      {treeNodes.map((node) => renderNode(node))}
      {ungrouped.length > 0 && (
        <div class="sidebar-org-group" role="group" data-testid="sidebar-org-ungrouped">
          <div class="sidebar-org-folder-row" style={{ cursor: 'default' }}>
            <span class="sidebar-org-folder-name">{t('orgUnits.sidebar.ungrouped')}</span>
            <span class="sidebar-org-folder-count">{ungrouped.length}</span>
          </div>
          <div class="sidebar-org-children">
            {ungrouped.map((session) => renderSessionItem(session))}
          </div>
        </div>
      )}
      {renderDirectShared?.()}
    </div>
  );
}
