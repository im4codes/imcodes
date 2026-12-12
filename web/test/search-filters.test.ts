import { describe, expect, it } from 'vitest';
import type { AliasEntry } from '@shared/alias-types.js';
import { filterAliases } from '../src/hooks/useAliases.js';
import { filterMachines, type MachineListItem } from '../src/hooks/useMachines.js';

const aliases: AliasEntry[] = [
  { name: 'DeployProd', value: 'secret', description: 'Ship CAFÉ safely', tags: [], createdAt: '', updatedAt: '', source: 'web' },
  { name: 'other', value: 'value', description: 'unrelated', tags: [], createdAt: '', updatedAt: '', source: 'web' },
];

const machines: MachineListItem[] = [
  { serverId: 'srv-1', nodeId: '1000000001', refName: 'WinBox-A1', displayName: 'Windows Box', online: true, execEnabled: true },
  { serverId: 'srv-2', nodeId: '1000000002', refName: 'macmini-b2', displayName: 'Mac Mini', online: false, execEnabled: true },
  { serverId: 'srv-3', nodeId: '8163270574', refName: 'edge-win', displayName: 'X-XRVD8EAFF3DB35E2-EDGE-NODE', online: true, execEnabled: true },
  { serverId: 'srv-4', nodeId: '8435862698', refName: 'linping-win', displayName: '临平移动机房 (win)', online: true, execEnabled: true },
  { serverId: 'srv-5', refName: 'legacy-only-ref', displayName: 'Legacy Node', online: true, execEnabled: true },
];

describe('composer search filters', () => {
  it('matches aliases by mixed-case name and NFC-equivalent description', () => {
    expect(filterAliases(aliases, 'pRoD')).toEqual([aliases[0]]);
    expect(filterAliases(aliases, 'café')).toEqual([aliases[0]]);
    expect(filterAliases(aliases, '   ')).toEqual(aliases);
  });

  it('matches machines by mixed-case refName and displayName without changing rows', () => {
    expect(filterMachines(machines, 'wINbOX')).toEqual([machines[0]]);
    expect(filterMachines(machines, 'mAc mInI')).toEqual([machines[1]]);
    expect(filterMachines(machines, '1000000002')).toEqual([machines[1]]);
    expect(filterMachines(machines, '')).toEqual(machines);
  });

  it('matches copied ^^(id)-(name) composer references, renamed tags, partials, balanced parens, legacy refName, and rejects non-matching IDs', () => {
    expect(filterMachines(machines, '^^(8163270574)-(X-XRVD8EAFF3DB35E2-EDGE-NODE)')).toEqual([machines[2]]);
    expect(filterMachines(machines, '  ^^(8163270574)  ')).toEqual([machines[2]]);
    // Still matches same canonical nodeId even when copied label suffix differs after a rename.
    expect(filterMachines(machines, '^^(8163270574)-(Old-Renamed-Host)')).toEqual([machines[2]]);
    // Partial prefix typing/pasting
    expect(filterMachines(machines, '^^(8163')).toEqual([machines[2]]);
    expect(filterMachines(machines, '^^(8163270574)-')).toEqual([machines[2]]);
    expect(filterMachines(machines, '^^(8163270574)-(X-XRVD')).toEqual([machines[2]]);
    // Balanced-parenthesis display name
    expect(filterMachines(machines, '^^(8435862698)-(临平移动机房 (win))')).toEqual([machines[3]]);
    expect(filterMachines(machines, '^^(8435862698)-(临平移动机房 (win')).toEqual([machines[3]]);
    // Legacy machine without nodeId matches by refName
    expect(filterMachines(machines, '^^(LEGACY-ONLY-REF)-(Legacy Node)')).toEqual([machines[4]]);
    // Empty identity falls back to NFC/case-insensitive name matching (balanced parens & partials supported)
    expect(filterMachines(machines, '^^()-(Windows Box)')).toEqual([machines[0]]);
    expect(filterMachines(machines, '^^()-(wInDoWs bOx)')).toEqual([machines[0]]);
    expect(filterMachines(machines, '^^()-(临平移动机房 (win))')).toEqual([machines[3]]);
    expect(filterMachines(machines, '^^()-(Legacy')).toEqual([machines[4]]);
    // Empty name under empty identity must not match anything
    expect(filterMachines(machines, '^^()-()')).toEqual([]);
    expect(filterMachines(machines, '^^()-(   )')).toEqual([]);
    expect(filterMachines(machines, '^^()')).toEqual([]);
    // Unmatched ID must return [] even if label text matches another machine
    expect(filterMachines(machines, '^^(9999999999)-(NONEXISTENT)')).toEqual([]);
    expect(filterMachines(machines, '^^(9999999999)-(Windows Box)')).toEqual([]);
  });
});
