import type { GlobalTaskServerSummary } from '@shared/global-task-mode.js';

interface TaskGroup {
  id: string;
  name: string;
  hasExplicitName: boolean;
  parentId?: string;
  serverIds: string[];
}

export interface GlobalTaskGroupTreeNode {
  id: string;
  name: string;
  depth: number;
  parentId?: string;
  directServerIds: string[];
  subtreeServerIds: string[];
  childIds: string[];
}

export interface GlobalTaskGroupTree {
  nodes: Map<string, GlobalTaskGroupTreeNode>;
  rootIds: string[];
}

function ensureGroup(
  groups: Map<string, TaskGroup>,
  id: string,
  name?: string,
): TaskGroup {
  const cleanName = name?.trim();
  let group = groups.get(id);
  if (!group) {
    group = {
      id,
      name: cleanName || id,
      hasExplicitName: Boolean(cleanName),
      serverIds: [],
    };
    groups.set(id, group);
  } else if (cleanName && !group.hasExplicitName) {
    group.name = cleanName;
    group.hasExplicitName = true;
  }
  return group;
}

function assignDeterministicParent(group: TaskGroup, candidateParentId: string): void {
  if (!candidateParentId || candidateParentId === group.id) return;
  // Use the same edge even when the view and store see a different server order.
  if (!group.parentId || candidateParentId < group.parentId) {
    group.parentId = candidateParentId;
  }
}

function buildGroupIndex(servers: readonly GlobalTaskServerSummary[]) {
  const groups = new Map<string, TaskGroup>();
  const parentNames = new Map<string, string>();
  for (const server of servers) {
    const id = server.groupId?.trim();
    if (!id) continue;
    const group = ensureGroup(groups, id, server.groupName);
    group.serverIds.push(server.id);

    const rawAncestors = Array.isArray(server.groupAncestors) ? server.groupAncestors : [];
    const ancestors: Array<{ id: string; name?: string }> = [];
    const seenAncestors = new Set<string>();
    for (const anc of rawAncestors) {
      const ancId = anc?.id?.trim();
      if (!ancId || ancId === id || seenAncestors.has(ancId)) continue;
      seenAncestors.add(ancId);
      const ancName = anc?.name?.trim();
      ancestors.push({ id: ancId, ...(ancName ? { name: ancName } : {}) });
    }

    if (ancestors.length > 0) {
      for (let i = 0; i < ancestors.length; i++) {
        const anc = ancestors[i]!;
        const ancGroup = ensureGroup(groups, anc.id, anc.name);
        if (i > 0) {
          assignDeterministicParent(ancGroup, ancestors[i - 1]!.id);
        }
      }
      assignDeterministicParent(group, ancestors[ancestors.length - 1]!.id);
      continue;
    }

    const parentId = server.parentGroupId?.trim();
    if (!parentId || parentId === id) continue;
    assignDeterministicParent(group, parentId);
    const parentName = server.parentGroupName?.trim();
    if (parentName && !parentNames.has(parentId)) parentNames.set(parentId, parentName);
  }
  for (const { parentId } of groups.values()) {
    if (!parentId) continue;
    const existing = groups.get(parentId);
    const name = parentNames.get(parentId);
    if (!existing) {
      if (name) ensureGroup(groups, parentId, name);
    } else if (name && !existing.hasExplicitName) {
      existing.name = name;
      existing.hasExplicitName = true;
    }
  }

  // Drop edges within cycles. Cycle members become roots and keep their
  // acyclic children, so the displayed subtree and the toggle agree.
  const visited = new Set<string>();
  for (const group of groups.values()) {
    const chain = new Set<string>();
    let current: TaskGroup | undefined = group;
    while (current && !visited.has(current.id)) {
      if (chain.has(current.id)) {
        let member = current;
        do {
          const parent = groups.get(member.parentId!)!;
          delete member.parentId;
          member = parent;
        } while (member !== current);
        break;
      }
      chain.add(current.id);
      current = current.parentId ? groups.get(current.parentId) : undefined;
    }
    for (const id of chain) visited.add(id);
  }

  const children = new Map<string, TaskGroup[]>();
  const roots: TaskGroup[] = [];
  for (const group of groups.values()) {
    const { parentId } = group;
    if (!parentId || !groups.has(parentId)) roots.push(group);
    if (!parentId) continue;
    const siblings = children.get(parentId);
    if (siblings) siblings.push(group);
    else children.set(parentId, [group]);
  }
  const sortGroups = (list: TaskGroup[]) => {
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  };
  sortGroups(roots);
  for (const list of children.values()) sortGroups(list);
  return { groups, children, roots };
}

export function buildGlobalTaskGroupTree(
  servers: readonly GlobalTaskServerSummary[],
): GlobalTaskGroupTree {
  const { children, roots } = buildGroupIndex(servers);
  const nodes = new Map<string, GlobalTaskGroupTreeNode>();
  const order: GlobalTaskGroupTreeNode[] = [];
  const pending = roots.map((group) => ({ group, depth: 0 })).reverse();

  while (pending.length) {
    const { group, depth } = pending.pop()!;
    const childGroups = children.get(group.id) ?? [];
    const node: GlobalTaskGroupTreeNode = {
      id: group.id,
      name: group.name,
      depth,
      parentId: depth ? group.parentId : undefined,
      directServerIds: [...group.serverIds],
      subtreeServerIds: [...group.serverIds],
      childIds: childGroups.map((c) => c.id),
    };
    nodes.set(node.id, node);
    order.push(node);
    for (let i = childGroups.length - 1; i >= 0; i--) {
      pending.push({ group: childGroups[i]!, depth: depth + 1 });
    }
  }

  for (let i = order.length - 1; i >= 0; i--) {
    const node = order[i]!;
    if (!node.parentId) continue;
    const parent = nodes.get(node.parentId);
    if (!parent) continue;
    const merged = new Set(parent.subtreeServerIds);
    for (const sid of node.subtreeServerIds) merged.add(sid);
    parent.subtreeServerIds = [...merged];
  }

  return {
    nodes,
    rootIds: roots.map((g) => g.id),
  };
}

export function resolveGroupAncestorChain(
  tree: GlobalTaskGroupTree,
  groupId: string,
): GlobalTaskGroupTreeNode[] {
  const chain: GlobalTaskGroupTreeNode[] = [];
  const seen = new Set<string>();
  let current = tree.nodes.get(groupId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.parentId ? tree.nodes.get(current.parentId) : undefined;
  }
  chain.reverse();
  return chain;
}

export function resolveDescendantGroupIds(
  servers: readonly GlobalTaskServerSummary[],
  groupId: string,
): Set<string> {
  const { children } = buildGroupIndex(servers);
  const visited = new Set<string>();
  const pending = [groupId];
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const child of children.get(id) ?? []) pending.push(child.id);
  }
  return visited;
}

export function buildGlobalTaskGroupRows(
  servers: readonly GlobalTaskServerSummary[],
  mutedServerIds: ReadonlySet<string>,
) {
  const tree = buildGlobalTaskGroupTree(servers);
  const pending = tree.rootIds.map((id) => tree.nodes.get(id)!).filter(Boolean).reverse();
  const rows = [];
  while (pending.length) {
    const node = pending.pop()!;
    rows.push({
      id: node.id,
      name: node.name,
      depth: node.depth,
      parentId: node.parentId,
      total: node.subtreeServerIds.length,
      enabled: node.subtreeServerIds.filter((id) => !mutedServerIds.has(id)).length,
    });
    for (let i = node.childIds.length - 1; i >= 0; i--) {
      const child = tree.nodes.get(node.childIds[i]!);
      if (child) pending.push(child);
    }
  }
  return rows;
}
