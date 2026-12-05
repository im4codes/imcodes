import type { GlobalTaskServerSummary } from '@shared/global-task-mode.js';

interface TaskGroup {
  id: string;
  name: string;
  parentId?: string;
  serverIds: string[];
}

function buildGroupIndex(servers: readonly GlobalTaskServerSummary[]) {
  const groups = new Map<string, TaskGroup>();
  const parentNames = new Map<string, string>();
  for (const server of servers) {
    const id = server.groupId?.trim();
    if (!id) continue;
    let group = groups.get(id);
    if (!group) {
      group = { id, name: server.groupName?.trim() || id, serverIds: [] };
      groups.set(id, group);
    }
    group.serverIds.push(server.id);
    const parentId = server.parentGroupId?.trim();
    if (!parentId || parentId === id) continue;
    // Use the same edge even when the view and store see a different server order.
    if (!group.parentId || parentId < group.parentId) group.parentId = parentId;
    const parentName = server.parentGroupName?.trim();
    if (parentName && !parentNames.has(parentId)) parentNames.set(parentId, parentName);
  }
  for (const { parentId } of groups.values()) {
    if (!parentId || groups.has(parentId)) continue;
    const name = parentNames.get(parentId);
    if (name) groups.set(parentId, { id: parentId, name, serverIds: [] });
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
  return { children, roots };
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
  const { children, roots } = buildGroupIndex(servers);
  const pending = roots.map((group) => ({ group, depth: 0 })).reverse();
  const rows = [];
  while (pending.length) {
    const { group, depth } = pending.pop()!;
    rows.push({
      id: group.id,
      name: group.name,
      depth,
      parentId: depth ? group.parentId : undefined,
      total: group.serverIds.length,
      enabled: group.serverIds.filter((id) => !mutedServerIds.has(id)).length,
    });
    const childGroups = children.get(group.id) ?? [];
    for (let i = childGroups.length - 1; i >= 0; i--) {
      pending.push({ group: childGroups[i]!, depth: depth + 1 });
    }
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const parent = row.parentId ? byId.get(row.parentId) : undefined;
    if (parent) {
      parent.total += row.total;
      parent.enabled += row.enabled;
    }
  }
  return rows;
}
