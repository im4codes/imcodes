import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  formatMachineComposerReference,
  nfc,
  parseMachineReferenceTag,
} from '@shared/machine-reference.js';
import type { MachineListItem } from './api/machines.js';

/**
 * A team is a group of machines that can be shared with people. Filtering the
 * machine list by one is therefore an ordinary grouping choice, offered
 * wherever machines are listed -- the panel and the quick menu -- from this one
 * definition rather than two that drift.
 */

/** Your own machines, plus any shared with you one at a time rather than via a group. */
export const MACHINE_GROUP_DIRECT = 'direct';
/** Everything visible, so no grouping choice can hide a machine outright. */
export const MACHINE_GROUP_ALL = 'all';

/**
 * The groups present among these machines, as [id, label].
 *
 * Derived from the machines themselves rather than from the team list: a group
 * you belong to but that holds nothing visible is a filter that empties the
 * screen, and the id falls back as the label so a group is never nameless.
 */
export function machineGroupsOf(machines: readonly MachineListItem[]): [string, string][] {
  const byId = new Map<string, string>();
  for (const machine of machines) {
    // A machine can be in several groups, so every one of them belongs in the
    // chip row -- taking only the first would hide groups that exist.
    (machine.teamIds ?? []).forEach((id, index) => {
      if (!byId.has(id)) byId.set(id, machine.teamNames?.[index] || id);
    });
  }
  return Array.from(byId.entries());
}

/** Is this machine in that group? */
export function machineIsInGroup(machine: MachineListItem, group: string): boolean {
  return (machine.teamIds ?? []).includes(group);
}

/**
 * Does this machine belong to the selected group view (`all`, `direct`, or a team id)?
 *
 * Uses the exact same ownership/direct-share semantics as `machinesInGroup` so
 * cross-group search partitioning and badge attribution never drift from tabs.
 */
export function isMachineInSelectedGroup(machine: MachineListItem, group: string): boolean {
  if (group === MACHINE_GROUP_ALL) return true;
  if (group === MACHINE_GROUP_DIRECT) {
    return machine.accessRole === 'owner' || (machine.teamIds ?? []).length === 0;
  }
  return machineIsInGroup(machine, group);
}

export function machinesInGroup(
  machines: readonly MachineListItem[],
  group: string,
): MachineListItem[] {
  if (group === MACHINE_GROUP_ALL) return [...machines];
  // "Mine and shared with me" means in no group at all, not "in some other
  // group": a machine in two groups is in neither of those places.
  //
  // A machine you own stays in `direct` whatever groups it is also in. Filing
  // your own device in a group is a sharing decision, not a decision to hide it
  // from your own default view -- and the default view is the one people land
  // on, so a device that vanishes from it has, as far as anyone can tell,
  // been lost. What `direct` excludes is a machine reachable ONLY through a
  // group: that one belongs under its group's chip.
  return machines.filter((machine) => isMachineInSelectedGroup(machine, group));
}

export interface GroupedMachineSearchResult {
  machine: MachineListItem;
  isOtherGroup: boolean;
  groupLabels: string[];
}

/**
 * Human-readable group labels for a search result that sits outside `activeGroup`.
 * Returns `[]` when `activeGroup` is `all` or the machine already belongs to `activeGroup`.
 */
export function machineOtherGroupLabels(
  machine: MachineListItem,
  activeGroup: string,
  directLabel: string,
): string[] {
  if (activeGroup === MACHINE_GROUP_ALL || isMachineInSelectedGroup(machine, activeGroup)) {
    return [];
  }
  const teamIds = machine.teamIds ?? [];
  if (teamIds.length > 0) {
    const names = teamIds.map((id, idx) => machine.teamNames?.[idx]?.trim() || id);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of names) {
      const label = raw.trim();
      if (label && !seen.has(label)) {
        seen.add(label);
        out.push(label);
      }
    }
    return out;
  }
  const fallback = directLabel.trim();
  return fallback ? [fallback] : [];
}

/**
 * Search controlled nodes: when `query` is blank, stay strictly within
 * `activeGroup`; when `query` is non-empty, search across ALL groups with
 * active-group matches first followed by matches from other groups badged with
 * `isOtherGroup: true` and readable `groupLabels`.
 */
export function searchMachinesAcrossGroups(
  machines: readonly MachineListItem[],
  activeGroup: string,
  query: string,
  filterFn: (list: readonly MachineListItem[], q: string) => MachineListItem[],
  directLabel: string,
): GroupedMachineSearchResult[] {
  if (query.trim().length === 0) {
    return machinesInGroup(machines, activeGroup).map((machine) => ({
      machine,
      isOtherGroup: false,
      groupLabels: [],
    }));
  }
  const matched = filterFn(machines, query);
  if (activeGroup === MACHINE_GROUP_ALL || machineGroupsOf(machines).length === 0) {
    return matched.map((machine) => ({
      machine,
      isOtherGroup: false,
      groupLabels: [],
    }));
  }
  const inGroup: GroupedMachineSearchResult[] = [];
  const outOfGroup: GroupedMachineSearchResult[] = [];
  for (const machine of matched) {
    if (isMachineInSelectedGroup(machine, activeGroup)) {
      inGroup.push({ machine, isOtherGroup: false, groupLabels: [] });
    } else {
      outOfGroup.push({
        machine,
        isOtherGroup: true,
        groupLabels: machineOtherGroupLabels(machine, activeGroup, directLabel),
      });
    }
  }
  return [...inGroup, ...outOfGroup];
}

export interface MachineStatusCounts {
  online: number;
  offline: number;
  all: number;
}

/** Count online, offline, and total machines within a pre-status-filtered search result set. */
export function countScopedMachineStatuses(
  entries: readonly GroupedMachineSearchResult[],
): MachineStatusCounts {
  let online = 0;
  for (const { machine } of entries) {
    if (machine.online) online += 1;
  }
  const all = entries.length;
  return {
    online,
    offline: all - online,
    all,
  };
}

export function formatOtherGroupBadge(
  groupLabels: readonly string[],
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const cleaned = groupLabels.map((label) => label.trim()).filter(Boolean);
  return cleaned.length > 0
    ? cleaned.join(' · ')
    : t('controlled_nodes.other_group_badge');
}

function extractEmptyIdReferenceName(afterCloseParen: string): string | null {
  if (!afterCloseParen.startsWith('-(')) return null;
  let depth = 1;
  for (let i = 2; i < afterCloseParen.length; i += 1) {
    const ch = afterCloseParen[i]!;
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        return i === afterCloseParen.length - 1 ? afterCloseParen.slice(2, i).trim() : null;
      }
    }
  }
  return afterCloseParen.slice(2).trim();
}

/**
 * Match a controlled machine against a search query, supporting NFC substring
 * matching across core and caller-provided fields as well as copied
 * `^^(<id>)-(<name>)` / `^^(<id>)` composer reference tags and partial `^^(` prefixes.
 */
export function matchesMachineQuery(
  machine: MachineListItem,
  query?: string,
  extraFields?: readonly (string | null | undefined)[],
): boolean {
  const trimmed = nfc((query ?? '').trim());
  if (!trimmed) return true;

  const needle = trimmed.toLocaleLowerCase();
  const nodeId = nfc(machine.nodeId ?? '').toLocaleLowerCase();
  const refName = nfc(machine.refName ?? '').toLocaleLowerCase();
  const displayName = nfc(machine.displayName ?? '').toLocaleLowerCase();
  const remark = nfc(machine.remark ?? '').toLocaleLowerCase();

  const matchesIdentityExact = (idLower: string): boolean => (
    Boolean(idLower) && ((Boolean(nodeId) && nodeId === idLower) || (Boolean(refName) && refName === idLower))
  );

  // Complete composer reference token `^^(<id>)` or `^^(<id>)-(<name>)`,
  // including balanced-parenthesis display names.
  const parsedTag = parseMachineReferenceTag(trimmed);
  if (parsedTag) {
    const idNeedle = parsedTag.targetId.toLocaleLowerCase();
    if (idNeedle) return matchesIdentityExact(idNeedle);
    const nameNeedle = (parsedTag.name ?? '').trim().toLocaleLowerCase();
    if (!nameNeedle) return false;
    return displayName.includes(nameNeedle) || remark.includes(nameNeedle) || refName.includes(nameNeedle);
  }

  // Partial `^^(` prefix while typing/pasting (e.g. `^^(`, `^^(8163`, `^^(8163270574)-`,
  // `^^(id)-(partial`) or empty-identity fallback `^^()-(<name>)`.
  if (trimmed.startsWith('^^(')) {
    const rest = trimmed.slice(3);
    const closeIdx = rest.indexOf(')');
    if (closeIdx === -1) {
      const partialId = rest.toLocaleLowerCase();
      if (!partialId) return Boolean(nodeId || refName);
      return (Boolean(nodeId) && nodeId.includes(partialId))
        || (Boolean(refName) && refName.includes(partialId));
    }
    const rawId = rest.slice(0, closeIdx).toLocaleLowerCase();
    const after = rest.slice(closeIdx + 1);
    if (!rawId) {
      const fallbackName = extractEmptyIdReferenceName(after);
      const nameNeedle = (fallbackName ?? '').toLocaleLowerCase();
      if (!nameNeedle) return false;
      return displayName.includes(nameNeedle) || remark.includes(nameNeedle) || refName.includes(nameNeedle);
    }
    if (after === '' || after === '-' || after.startsWith('-(')) {
      return matchesIdentityExact(rawId);
    }
  }

  const formattedRefs = [
    machine.nodeId ? formatMachineComposerReference(machine.nodeId, machine.displayName) : '',
    machine.refName ? formatMachineComposerReference(machine.refName, machine.displayName) : '',
  ]
    .filter(Boolean)
    .map((ref) => nfc(ref));

  const fields = [
    nodeId,
    refName,
    displayName,
    remark,
    ...formattedRefs,
    ...(extraFields ?? []).map((v) => nfc(v ?? '')),
  ];
  return fields.some((field) => field.toLocaleLowerCase().includes(needle));
}

/** One filter tab: which group, and how many machines are behind it. */
export interface MachineGroupTab {
  id: string;
  /** The group's own name. Absent for the two synthetic tabs, which are translated. */
  name?: string;
  count: number;
}

/**
 * The filter tabs, counts included, for any list of machines.
 *
 * The count is the point: without it every chip looks alike and the only way
 * to find out whether a group holds anything is to click it and watch the list
 * empty. Built here rather than at each call site so the machines tab and the
 * quick menu cannot disagree about either the tabs or the numbers on them.
 */
export function machineGroupTabs(machines: readonly MachineListItem[]): MachineGroupTab[] {
  return [
    { id: MACHINE_GROUP_DIRECT, count: machinesInGroup(machines, MACHINE_GROUP_DIRECT).length },
    ...machineGroupsOf(machines).map(([id, name]) => ({
      id,
      name,
      count: machinesInGroup(machines, id).length,
    })),
    { id: MACHINE_GROUP_ALL, count: machines.length },
  ];
}

/** Browser-local memory of the last chosen group, shared by the panel and the quick menu. */
export const MACHINE_GROUP_STORAGE_KEY = 'imcodes.web.machine-group.v1';

export function loadMachineGroup(storage: Pick<Storage, 'getItem'> = localStorage): string | null {
  try {
    const raw = storage.getItem(MACHINE_GROUP_STORAGE_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as { version?: unknown; group?: unknown } | null;
    if (value?.version === 1 && typeof value.group === 'string' && value.group) return value.group;
  } catch {
    // Local preferences are fail-soft; the default group remains available.
  }
  return null;
}

export function saveMachineGroup(group: string, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try {
    storage.setItem(MACHINE_GROUP_STORAGE_KEY, JSON.stringify({ version: 1, group }));
  } catch {
    // Storage full or disabled: the choice still applies for this view.
  }
}

/**
 * The group to actually show. A remembered group that is not among these
 * machines (left, emptied, or not loaded yet) shows the default instead --
 * without overwriting the remembered choice, so it comes back once the list
 * holds that group again.
 */
export function resolveMachineGroup(group: string, machines: readonly MachineListItem[]): string {
  if (group === MACHINE_GROUP_DIRECT || group === MACHINE_GROUP_ALL) return group;
  return machineGroupsOf(machines).some(([id]) => id === group) ? group : MACHINE_GROUP_DIRECT;
}

/**
 * Step to the previous (`-1`) or next (`1`) group tab, wrapping at the ends.
 * Resolves the starting group against the current machines so stale remembered
 * groups step cleanly from the default `direct` tab.
 */
export function stepMachineGroupTab(
  machines: readonly MachineListItem[],
  currentGroup: string,
  delta: -1 | 1,
): string {
  const tabs = machineGroupTabs(machines);
  if (tabs.length === 0) return MACHINE_GROUP_DIRECT;
  const resolved = resolveMachineGroup(currentGroup, machines);
  const currentIdx = tabs.findIndex((tab) => tab.id === resolved);
  const startIdx = currentIdx >= 0 ? currentIdx : 0;
  const nextIdx = (startIdx + delta + tabs.length) % tabs.length;
  return tabs[nextIdx]?.id ?? resolved;
}

/** The chosen group, remembered in this browser across closing and reopening. */
export function useRememberedMachineGroup(active = true): [string, (group: string) => void] {
  const [group, setGroupState] = useState<string>(() => loadMachineGroup() ?? MACHINE_GROUP_DIRECT);
  // A long-lived composer can stay mounted while the desktop picker changes
  // the shared preference. Re-read on entry, without overwriting a remembered
  // group during an empty/partial machine load or failed storage access.
  useEffect(() => {
    if (active) setGroupState((current) => loadMachineGroup() ?? current);
  }, [active]);
  const setGroup = useCallback((next: string) => {
    setGroupState(next);
    saveMachineGroup(next);
  }, []);
  return [group, setGroup];
}

const KNOWN_TEAM_API_ERROR_CODES = new Set([
  'user_not_found',
  'user_required',
  'self_add_denied',
  'group_manage_denied',
  'desk_membership_required',
  'group_has_machines',
  'group_owner_required',
  'group_name_required',
  'group_name_too_long',
]);

/** Format group/team API errors consistently using `controlled_nodes.team_error_*` i18n keys. */
export function formatTeamApiError(cause: unknown, t: (key: string) => string): string {
  const rawCode = cause instanceof Error ? (cause as Error & { code?: unknown }).code : null;
  const code = typeof rawCode === 'string' ? rawCode : null;
  if (code && KNOWN_TEAM_API_ERROR_CODES.has(code)) {
    return t(`controlled_nodes.team_error_${code}`);
  }
  return cause instanceof Error && cause.message ? cause.message : String(cause);
}
