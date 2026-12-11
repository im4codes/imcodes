import { describe, it, expect } from 'vitest';
import {
  MACHINE_GROUP_ALL,
  MACHINE_GROUP_DIRECT,
  countScopedMachineStatuses,
  formatOtherGroupBadge,
  isMachineInSelectedGroup,
  machineGroupTabs,
  machineGroupsOf,
  machineIsInGroup,
  machineOtherGroupLabels,
  machinesInGroup,
  searchMachinesAcrossGroups,
  stepMachineGroupTab,
} from '../src/machine-grouping.js';
import type { MachineListItem } from '../src/api/machines.js';

const machine = (over: Partial<MachineListItem>): MachineListItem => ({
  serverId: `srv-${over.displayName ?? 'x'}`,
  nodeId: '1234567890',
  refName: 'r',
  displayName: 'M',
  online: true,
  execEnabled: true,
  ...over,
});

describe('machine grouping', () => {
  const mine = machine({ displayName: 'Mine' });
  const ops = machine({ displayName: 'Ops box', teamIds: ['team-1'], teamNames: ['Ops'] });
  const opsToo = machine({ displayName: 'Ops two', teamIds: ['team-1'], teamNames: ['Ops'] });
  const nameless = machine({ displayName: 'Nameless', teamIds: ['team-2'] });
  const all = [mine, ops, opsToo, nameless];

  it('lists each group once, and never a nameless one', () => {
    // The id stands in for a missing name: a filter chip with no label is a
    // control nobody can choose on purpose.
    expect(machineGroupsOf(all)).toEqual([['team-1', 'Ops'], ['team-2', 'team-2']]);
  });

  it('offers no groups when nothing is in one', () => {
    expect(machineGroupsOf([mine])).toEqual([]);
  });

  it('keeps machines reachable only through a group out of the default view, and loses none under All', () => {
    expect(machinesInGroup(all, MACHINE_GROUP_DIRECT)).toEqual([mine]);
    expect(machinesInGroup(all, 'team-1')).toEqual([ops, opsToo]);
    // Nothing a grouping choice can hide outright.
    expect(machinesInGroup(all, MACHINE_GROUP_ALL)).toEqual(all);
  });

  it('returns nothing for a group that holds nothing, rather than everything', () => {
    // Falling back to the full list on an unknown group would quietly show
    // machines the chosen filter says are not there.
    expect(machinesInGroup(all, 'team-gone')).toEqual([]);
  });
});

describe('a machine in more than one group', () => {
  const both = machine({
    displayName: 'Shared twice',
    teamIds: ['team-1', 'team-2'],
    teamNames: ['Ops', 'Support'],
  });
  const mine = machine({ displayName: 'Mine' });

  it('appears under every group it is in', () => {
    expect(machinesInGroup([both, mine], 'team-1')).toEqual([both]);
    expect(machinesInGroup([both, mine], 'team-2')).toEqual([both]);
    expect(machineIsInGroup(both, 'team-1')).toBe(true);
    expect(machineIsInGroup(both, 'team-3')).toBe(false);
  });

  it('is not ungrouped, and is listed once under All', () => {
    // Someone else's machine, reachable only because a group was shared with
    // you, belongs under that group's chip and not in "mine".
    expect(machinesInGroup([both, mine], MACHINE_GROUP_DIRECT)).toEqual([mine]);
    expect(machinesInGroup([both, mine], MACHINE_GROUP_ALL)).toEqual([both, mine]);
  });

  it('contributes every one of its groups to the chip row, each once', () => {
    // Reading only the first would hide a group that exists, and listing the
    // machine per group would repeat a chip.
    expect(machineGroupsOf([both, mine])).toEqual([['team-1', 'Ops'], ['team-2', 'Support']]);
    expect(machineGroupsOf([both, both])).toHaveLength(2);
  });

  it('falls back to the id when the names do not line up with the ids', () => {
    // Parallel arrays from the server: a short or missing name list must not
    // shift labels onto the wrong groups or produce an unnamed chip.
    const skewed = machine({ displayName: 'Skewed', teamIds: ['a', 'b'], teamNames: ['Only one'] });
    expect(machineGroupsOf([skewed])).toEqual([['a', 'Only one'], ['b', 'b']]);
  });
});

describe('your own machine, once you file it in a group', () => {
  const ownGrouped = machine({
    displayName: 'Desk',
    accessRole: 'owner',
    teamIds: ['team-1'],
    teamNames: ['Ops'],
  });
  const ownLoose = machine({ displayName: 'Laptop', accessRole: 'owner' });
  const theirs = machine({
    displayName: 'Theirs',
    accessRole: 'viewer',
    teamIds: ['team-1'],
    teamNames: ['Ops'],
  });

  it('is still on the default view', () => {
    // Adding your own device to a group is a decision about who else can
    // reach it. It is not a decision to remove it from the list you land on,
    // and a device that silently leaves that list reads as a lost device.
    expect(machinesInGroup([ownGrouped, ownLoose, theirs], MACHINE_GROUP_DIRECT))
      .toEqual([ownGrouped, ownLoose]);
  });

  it('is under its group too, without being duplicated inside one list', () => {
    expect(machinesInGroup([ownGrouped, ownLoose, theirs], 'team-1'))
      .toEqual([ownGrouped, theirs]);
    expect(machinesInGroup([ownGrouped, ownLoose, theirs], MACHINE_GROUP_ALL))
      .toHaveLength(3);
  });
});

describe('machineGroupTabs', () => {
  const mine = machine({ displayName: 'Mine', accessRole: 'owner' });
  const ops = machine({
    displayName: 'Ops box', accessRole: 'viewer', teamIds: ['team-1'], teamNames: ['Ops'],
  });
  const both = machine({
    displayName: 'Both', accessRole: 'viewer',
    teamIds: ['team-1', 'team-2'], teamNames: ['Ops', 'Support'],
  });

  it('counts each tab by what that tab actually shows', () => {
    // Every count must equal the length of the list the tab opens, or the
    // superscript is a lie -- that is the whole contract between them.
    const tabs = machineGroupTabs([mine, ops, both]);
    expect(tabs.map((tab) => tab.id))
      .toEqual([MACHINE_GROUP_DIRECT, 'team-1', 'team-2', MACHINE_GROUP_ALL]);
    for (const tab of tabs) {
      expect(tab.count, tab.id).toBe(machinesInGroup([mine, ops, both], tab.id).length);
    }
    expect(tabs.map((tab) => tab.count)).toEqual([1, 2, 1, 3]);
  });

  it('names the real groups and leaves the two synthetic tabs to be translated', () => {
    const tabs = machineGroupTabs([mine, ops, both]);
    expect(tabs[0].name, 'a hardcoded English label here would never be translated').toBeUndefined();
    expect(tabs.at(-1)?.name).toBeUndefined();
    expect(tabs[1].name).toBe('Ops');
    expect(tabs[2].name).toBe('Support');
  });

  it('still offers the two synthetic tabs when nothing is grouped', () => {
    expect(machineGroupTabs([mine]).map((tab) => [tab.id, tab.count]))
      .toEqual([[MACHINE_GROUP_DIRECT, 1], [MACHINE_GROUP_ALL, 1]]);
  });
});

describe('remembered machine group', () => {
  it('round-trips the chosen group and ignores corrupt or foreign storage', async () => {
    const { loadMachineGroup, saveMachineGroup, MACHINE_GROUP_STORAGE_KEY } = await import('../src/machine-grouping.js');
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
    };
    expect(loadMachineGroup(storage)).toBeNull();
    saveMachineGroup('team-7', storage);
    expect(loadMachineGroup(storage)).toBe('team-7');
    store.set(MACHINE_GROUP_STORAGE_KEY, '{not json');
    expect(loadMachineGroup(storage)).toBeNull();
    store.set(MACHINE_GROUP_STORAGE_KEY, JSON.stringify({ version: 2, group: 'team-7' }));
    expect(loadMachineGroup(storage)).toBeNull();
    // Storage that throws (disabled / quota) never breaks the view.
    expect(() => saveMachineGroup('x', { setItem: () => { throw new Error('quota'); } })).not.toThrow();
    expect(loadMachineGroup({ getItem: () => { throw new Error('denied'); } })).toBeNull();
  });
});

describe('stepMachineGroupTab', () => {
  const mine = machine({ displayName: 'Mine', accessRole: 'owner' });
  const ops = machine({ displayName: 'Ops', accessRole: 'viewer', teamIds: ['team-1'], teamNames: ['Ops'] });
  const lab = machine({ displayName: 'Lab', accessRole: 'viewer', teamIds: ['team-2'], teamNames: ['Lab'] });
  const grouped = [mine, ops, lab];

  it('cycles forward and backward across direct, team groups, and all', () => {
    expect(stepMachineGroupTab(grouped, MACHINE_GROUP_DIRECT, 1)).toBe('team-1');
    expect(stepMachineGroupTab(grouped, 'team-1', 1)).toBe('team-2');
    expect(stepMachineGroupTab(grouped, 'team-2', 1)).toBe(MACHINE_GROUP_ALL);
    expect(stepMachineGroupTab(grouped, MACHINE_GROUP_ALL, 1)).toBe(MACHINE_GROUP_DIRECT);

    expect(stepMachineGroupTab(grouped, MACHINE_GROUP_DIRECT, -1)).toBe(MACHINE_GROUP_ALL);
    expect(stepMachineGroupTab(grouped, MACHINE_GROUP_ALL, -1)).toBe('team-2');
    expect(stepMachineGroupTab(grouped, 'team-2', -1)).toBe('team-1');
    expect(stepMachineGroupTab(grouped, 'team-1', -1)).toBe(MACHINE_GROUP_DIRECT);
  });

  it('resolves stale or unknown group IDs to direct before stepping', () => {
    expect(stepMachineGroupTab(grouped, 'team-gone', 1)).toBe('team-1');
    expect(stepMachineGroupTab(grouped, 'team-gone', -1)).toBe(MACHINE_GROUP_ALL);
  });

  it('handles ungrouped and empty lists cleanly', () => {
    expect(stepMachineGroupTab([mine], MACHINE_GROUP_DIRECT, 1)).toBe(MACHINE_GROUP_ALL);
    expect(stepMachineGroupTab([], MACHINE_GROUP_DIRECT, 1)).toBe(MACHINE_GROUP_ALL);
  });
});

describe('searchMachinesAcrossGroups', () => {
  const simpleFilter = (list: readonly MachineListItem[], q: string): MachineListItem[] => {
    const needle = q.trim().toLowerCase();
    return list.filter((m) => m.displayName.toLowerCase().includes(needle));
  };

  const ownDirect = machine({ serverId: 's-own', displayName: 'Alpha Own Direct', accessRole: 'owner' });
  const opsOnly = machine({
    serverId: 's-ops',
    displayName: 'Alpha Ops Shared',
    accessRole: 'viewer',
    teamIds: ['team-ops'],
    teamNames: ['Ops'],
  });
  const labOnly = machine({
    serverId: 's-lab',
    displayName: 'Alpha Lab Shared',
    accessRole: 'viewer',
    teamIds: ['team-lab'],
    teamNames: ['Lab'],
  });
  const multiTeam = machine({
    serverId: 's-multi',
    displayName: 'Alpha Multi',
    accessRole: 'viewer',
    teamIds: ['team-ops', 'team-lab'],
    teamNames: ['Ops', 'Lab'],
  });

  const pool = [opsOnly, ownDirect, labOnly, multiTeam];

  it('keeps blank or whitespace queries strictly inside the selected group', () => {
    expect(searchMachinesAcrossGroups(pool, 'team-lab', '   ', simpleFilter, 'Direct')).toEqual([
      { machine: labOnly, isOtherGroup: false, groupLabels: [] },
      { machine: multiTeam, isOtherGroup: false, groupLabels: [] },
    ]);
    expect(searchMachinesAcrossGroups(pool, MACHINE_GROUP_DIRECT, '', simpleFilter, 'Direct')).toEqual([
      { machine: ownDirect, isOtherGroup: false, groupLabels: [] },
    ]);
  });

  it('searches all groups when query is non-empty, putting active-group matches first and badging others', () => {
    const results = searchMachinesAcrossGroups(pool, 'team-ops', 'alpha', simpleFilter, 'Direct');
    expect(results.map((r) => [r.machine.serverId, r.isOtherGroup, r.groupLabels])).toEqual([
      ['s-ops', false, []],
      ['s-multi', false, []], // belongs to team-ops AND team-lab -> in active group, no false badge
      ['s-own', true, ['Direct']], // direct/ungrouped machine matched while viewing team-ops
      ['s-lab', true, ['Lab']],
    ]);
  });

  it('shows other-group matches badged when active group has zero matches', () => {
    const onlyOtherMatch = machine({
      serverId: 's-other',
      displayName: 'Zebra Lab',
      accessRole: 'viewer',
      teamIds: ['team-lab'],
      teamNames: ['Lab'],
    });
    const results = searchMachinesAcrossGroups([ownDirect, opsOnly, onlyOtherMatch], 'team-ops', 'zebra', simpleFilter, 'Direct');
    expect(results).toEqual([
      { machine: onlyOtherMatch, isOtherGroup: true, groupLabels: ['Lab'] },
    ]);
  });

  it('never shows other-group badges on All tab or when there are no team groups', () => {
    const allResults = searchMachinesAcrossGroups(pool, MACHINE_GROUP_ALL, 'alpha', simpleFilter, 'Direct');
    expect(allResults.every((r) => !r.isOtherGroup && r.groupLabels.length === 0)).toBe(true);

    const ungroupedResults = searchMachinesAcrossGroups([ownDirect], MACHINE_GROUP_DIRECT, 'alpha', simpleFilter, 'Direct');
    expect(ungroupedResults).toEqual([{ machine: ownDirect, isOtherGroup: false, groupLabels: [] }]);
  });

  it('reports all team labels for multi-group machine outside active group and avoids duplicate labels', () => {
    expect(isMachineInSelectedGroup(multiTeam, 'team-ops')).toBe(true);
    expect(isMachineInSelectedGroup(multiTeam, 'team-missing')).toBe(false);
    expect(machineOtherGroupLabels(multiTeam, 'team-missing', 'Direct')).toEqual(['Ops', 'Lab']);

    const dupNames = machine({
      serverId: 's-dup',
      displayName: 'Dup',
      accessRole: 'viewer',
      teamIds: ['a', 'b'],
      teamNames: ['Shared', 'Shared'],
    });
    expect(machineOtherGroupLabels(dupNames, 'c', 'Direct')).toEqual(['Shared']);
    const partialNames = machine({
      serverId: 's-partial',
      displayName: 'Partial',
      accessRole: 'viewer',
      teamIds: ['team-ops', 'team-lab'],
      teamNames: ['Ops'],
    });
    expect(machineOtherGroupLabels(partialNames, 'c', 'Direct')).toEqual(['Ops', 'team-lab']);
    const t = (key: string, opts?: Record<string, unknown>) =>
      opts?.groups ? `${key}:${String(opts.groups)}` : key;
    expect(formatOtherGroupBadge(['Ops', 'Lab'], t)).toBe('Ops · Lab');
    expect(formatOtherGroupBadge(['  云科  '], t)).toBe('云科');
    expect(formatOtherGroupBadge(['Direct'], t)).toBe('Direct');
    expect(formatOtherGroupBadge([], t)).toBe('controlled_nodes.other_group_badge');
    expect(formatOtherGroupBadge(['   '], t)).toBe('controlled_nodes.other_group_badge');
  });

  it('countScopedMachineStatuses counts online/offline/all identically for custom filter subsets and empty lists', () => {
    const rdOn = machine({ serverId: 'rd-on', displayName: 'RD On', online: true, capabilities: ['remote_desktop.v1'] });
    const rdOff = machine({ serverId: 'rd-off', displayName: 'RD Off', online: false, capabilities: ['remote_desktop.v1'] });
    const termOn = machine({ serverId: 'term-on', displayName: 'Term On', online: true, capabilities: ['machine.terminal.v1'] });

    const rdOnlyFilter = (list: readonly MachineListItem[], q: string) =>
      list.filter((m) => (m.capabilities ?? []).includes('remote_desktop.v1') && m.displayName.toLowerCase().includes(q.trim().toLowerCase()));

    const rdMatches = searchMachinesAcrossGroups([rdOn, rdOff, termOn], MACHINE_GROUP_ALL, 'on', rdOnlyFilter, 'Direct');
    expect(countScopedMachineStatuses(rdMatches)).toEqual({ online: 1, offline: 0, all: 1 });

    const rdAll = searchMachinesAcrossGroups([rdOn, rdOff, termOn], MACHINE_GROUP_ALL, 'rd', rdOnlyFilter, 'Direct');
    expect(countScopedMachineStatuses(rdAll)).toEqual({ online: 1, offline: 1, all: 2 });

    expect(countScopedMachineStatuses([])).toEqual({ online: 0, offline: 0, all: 0 });
  });
});
