import { REMOTE_DESKTOP_CAPABILITY } from '@shared/remote-desktop.js';
import { KVM_CAPABILITY } from '@shared/kvm.js';
import { describe, expect, it, vi } from 'vitest';
import {
  isInlineMachineQueryPaste,
  matchInlineMachineTrigger,
  stripInlineMachineTrigger,
} from '../src/util/machine-trigger.js';
import { buildMachineSendExtra } from '../src/util/machine-send.js';
import { buildMachineComposerReference, insertMachineMarkerAtCaret, insertPlainTextAtCaret } from '../src/util/machine-insert.js';
import { buildMachineSendExtra } from '../src/util/machine-send.js';
import { buildPinnedMachineEntries } from '../src/util/machine-targets.js';
import type { MachineListItem } from '../src/api/machines.js';
import {
  buildMachineComposerReference,
  buildMachineMarker,
  MACHINE_REF_NAME_MAX,
  parseMachineMarkers,
  type MachineRef,
} from '@shared/machine-reference.js';

const ref = (refName: string, serverId: string, online = true): MachineRef => ({ refName, serverId, online });

describe('matchInlineMachineTrigger (8.3)', () => {
  it('opens on a lone `^` at start with an empty query', () => {
    expect(matchInlineMachineTrigger('^')).toBe('');
  });
  it('opens after whitespace and captures the query', () => {
    expect(matchInlineMachineTrigger('run ^win')).toBe('win');
    expect(matchInlineMachineTrigger('deploy to ^mac-a1')).toBe('mac-a1');
  });
  it('does not trigger mid-word (no word boundary before `^`)', () => {
    expect(matchInlineMachineTrigger('foo^bar')).toBeNull();
    expect(matchInlineMachineTrigger('a^')).toBeNull();
  });
  it('does not trigger on a `^^` marker prefix (typing `^^(name)`)', () => {
    expect(matchInlineMachineTrigger('go ^^')).toBeNull();
    expect(matchInlineMachineTrigger(`go ${buildMachineMarker('win')}`)).toBeNull();
  });
  it('does not trigger when the query is broken by a space', () => {
    expect(matchInlineMachineTrigger('^win now')).toBeNull();
  });

  it('opens on Chinese IME Shift+6 ellipsis `……` (\\u2026\\u2026) at start or after whitespace and captures ASCII/CJK queries', () => {
    expect(matchInlineMachineTrigger('……')).toBe('');
    expect(matchInlineMachineTrigger('\u2026\u2026')).toBe('');
    expect(matchInlineMachineTrigger('……vm')).toBe('vm');
    expect(matchInlineMachineTrigger('查看 ……vm-97')).toBe('vm-97');
    expect(matchInlineMachineTrigger('部署到 ……山东')).toBe('山东');
    expect(matchInlineMachineTrigger('查看\n……node_01.prod')).toBe('node_01.prod');
  });
  it('does not falsely trigger on mid-prose ellipsis, backspaced single `…`, repeated ellipses, or trailing space', () => {
    expect(matchInlineMachineTrigger('等等……')).toBeNull();
    expect(matchInlineMachineTrigger('算了……再说')).toBeNull();
    expect(matchInlineMachineTrigger('go …………')).toBeNull();
    expect(matchInlineMachineTrigger('go ………')).toBeNull();
    expect(matchInlineMachineTrigger('…………')).toBeNull();
    expect(matchInlineMachineTrigger('…… ')).toBeNull();
    expect(matchInlineMachineTrigger('……vm now')).toBeNull();
    expect(matchInlineMachineTrigger('…')).toBeNull();
    expect(matchInlineMachineTrigger('查看 …')).toBeNull();
  });
  it('enforces MACHINE_REF_NAME_MAX for `……` triggers', () => {
    const maxQuery = 'x'.repeat(MACHINE_REF_NAME_MAX);
    expect(matchInlineMachineTrigger(`……${maxQuery}`)).toBe(maxQuery);
    expect(matchInlineMachineTrigger(`……${maxQuery}y`)).toBeNull();
  });
  it('opens on fullwidth `＾` (\\uFF3E) and CJK-adjacent `^`/`＾`, while rejecting double carets and mid-word ASCII', () => {
    expect(matchInlineMachineTrigger('＾')).toBe('');
    expect(matchInlineMachineTrigger('run ＾win')).toBe('win');
    expect(matchInlineMachineTrigger('看看＾win')).toBe('win');
    expect(matchInlineMachineTrigger('请看，＾win')).toBe('win');
    expect(matchInlineMachineTrigger('查看\n＾node_01.prod')).toBe('node_01.prod');
    expect(matchInlineMachineTrigger('看看^win')).toBe('win');
    expect(matchInlineMachineTrigger('请看，^win')).toBe('win');

    expect(matchInlineMachineTrigger('foo＾bar')).toBeNull();
    expect(matchInlineMachineTrigger('a＾')).toBeNull();
    expect(matchInlineMachineTrigger('＾＾')).toBeNull();
    expect(matchInlineMachineTrigger('go ＾＾')).toBeNull();
    expect(matchInlineMachineTrigger('看看＾＾')).toBeNull();
    expect(matchInlineMachineTrigger('看看^＾')).toBeNull();
    expect(matchInlineMachineTrigger('看看＾^')).toBeNull();
    expect(matchInlineMachineTrigger('＾win now')).toBeNull();
    expect(matchInlineMachineTrigger('＾＾(win)')).toBeNull();
  });
});

describe('isInlineMachineQueryPaste', () => {
  it('accepts single-token valid machine query fragments and rejects prose, markers, and embedded triggers', () => {
    expect(isInlineMachineQueryPaste('8435862698')).toBe(true);
    expect(isInlineMachineQueryPaste('offline')).toBe(true);
    expect(isInlineMachineQueryPaste('vm_97.prod-1')).toBe(true);
    expect(isInlineMachineQueryPaste('山东')).toBe(true);

    expect(isInlineMachineQueryPaste('')).toBe(false);
    expect(isInlineMachineQueryPaste('hello world')).toBe(false);
    expect(isInlineMachineQueryPaste('hello ^offline')).toBe(false);
    expect(isInlineMachineQueryPaste('hello\n^offline')).toBe(false);
    expect(isInlineMachineQueryPaste('^offline')).toBe(false);
    expect(isInlineMachineQueryPaste('＾offline')).toBe(false);
    expect(isInlineMachineQueryPaste('……offline')).toBe(false);
    expect(isInlineMachineQueryPaste('^^(1234567890)-(Foo)')).toBe(false);
    expect(isInlineMachineQueryPaste('x'.repeat(MACHINE_REF_NAME_MAX + 1))).toBe(false);
  });
});

describe('stripInlineMachineTrigger (8.3)', () => {
  it('removes a trailing `^query` fragment, keeping the boundary whitespace', () => {
    expect(stripInlineMachineTrigger('run ^wi')).toBe('run ');
    expect(stripInlineMachineTrigger('^wi')).toBe('');
  });
  it('removes a trailing `……query` fragment, keeping boundary whitespace', () => {
    expect(stripInlineMachineTrigger('……')).toBe('');
    expect(stripInlineMachineTrigger('……vm')).toBe('');
    expect(stripInlineMachineTrigger('查看 ……vm-97')).toBe('查看 ');
    expect(stripInlineMachineTrigger('部署到 ……山东')).toBe('部署到 ');
  });
  it('removes trailing fullwidth `＾query` and CJK-adjacent `^query` / `＾query` while keeping boundary characters', () => {
    expect(stripInlineMachineTrigger('＾')).toBe('');
    expect(stripInlineMachineTrigger('run ＾wi')).toBe('run ');
    expect(stripInlineMachineTrigger('看看＾wi')).toBe('看看');
    expect(stripInlineMachineTrigger('请看，＾win')).toBe('请看，');
    expect(stripInlineMachineTrigger('看看^wi')).toBe('看看');
  });
  it('leaves text without a trailing trigger unchanged', () => {
    expect(stripInlineMachineTrigger('plain text')).toBe('plain text');
    expect(stripInlineMachineTrigger('等等……')).toBe('等等……');
    expect(stripInlineMachineTrigger('go …………')).toBe('go …………');
    expect(stripInlineMachineTrigger('…… ')).toBe('…… ');
    expect(stripInlineMachineTrigger(`done ${buildMachineMarker('win')}`)).toBe(`done ${buildMachineMarker('win')}`);
  });
});

describe('buildMachineSendExtra (8.5)', () => {
  const list = [ref('win-1', 'srv-win'), ref('mac-1', 'srv-mac')];

  it('resolves a known marker to its serverId (marker stays literal in text)', () => {
    const extra = buildMachineSendExtra(`run ${buildMachineMarker('win-1')} now`, list);
    expect(extra).toEqual({ resolvedMachines: { 'win-1': 'srv-win' } });
  });
  it('returns a spread-safe empty object with no markers', () => {
    const extra = buildMachineSendExtra('plain message', list);
    expect(extra).toEqual({});
    expect({ ...extra }).toEqual({});
  });
  it('skips an unknown marker (left literal, not resolved)', () => {
    const extra = buildMachineSendExtra(`x ${buildMachineMarker('ghost')} y`, list);
    expect(extra).toEqual({});
  });
  it('skips an ambiguous marker (two machines share a ref_name)', () => {
    const dup = [ref('dup', 'a'), ref('dup', 'b')];
    const extra = buildMachineSendExtra(`${buildMachineMarker('dup')}`, dup);
    expect(extra).toEqual({});
  });
  it('resolves only markers present in the list', () => {
    const body = `${buildMachineMarker('win-1')} and ${buildMachineMarker('ghost')}`;
    expect(buildMachineSendExtra(body, list)).toEqual({ resolvedMachines: { 'win-1': 'srv-win' } });
  });
  it('rejects a nested-paren marker (not a valid machine marker)', () => {
    expect(buildMachineSendExtra('^^(na(me)', list)).toEqual({});
  });
});

describe('human-readable machine references', () => {
  it('keeps the stable ref as the only routing marker and appends the display note', () => {
    const reference = buildMachineComposerReference('win-1', 'Office PC');
    expect(reference).toBe('^^(win-1)-(Office PC)');
    expect(parseMachineMarkers(reference)).toEqual(['win-1']);
    expect(buildMachineSendExtra(reference, [ref('win-1', 'srv-win')]))
      .toEqual({ resolvedMachines: { 'win-1': 'srv-win' } });
  });

  it('neutralizes protocol-looking text inside a display note', () => {
    const reference = buildMachineComposerReference(
      'win-1',
      'Office @@all ;;(secret) ^^(other)',
    );
    expect(reference).toBe('^^(win-1)-(Office ＠＠all ；；(secret) ＾＾(other))');
    expect(parseMachineMarkers(reference)).toEqual(['win-1']);
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['control character', 'Office\nPC'],
    ['bidirectional override', 'Office\u202ePC'],
    ['over length', 'x'.repeat(121)],
  ] as const)('falls back to the stable marker for a %s display note', (_label, displayName) => {
    const reference = buildMachineComposerReference('win-1', displayName);
    expect(reference).toBe('^^(win-1)');
    expect(parseMachineMarkers(reference)).toEqual(['win-1']);
  });

  it('inserts the annotated reference at the caret', () => {
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });
    try {
      expect(insertMachineMarkerAtCaret('win-1', 'Office PC')).toBe(true);
      expect(execCommand).toHaveBeenCalledWith('insertText', false, '^^(win-1)-(Office PC)');
      expect(insertPlainTextAtCaret('[Agent Host: BuildBox]')).toBe(true);
      expect(execCommand).toHaveBeenCalledWith('insertText', false, '[Agent Host: BuildBox]');
    } finally {
      Reflect.deleteProperty(document, 'execCommand');
    }
  });
});

describe('target machine send extra & pinned entries', () => {
  const mLocal: MachineListItem = {
    serverId: 'srv-local',
    nodeId: '1000000001',
    refName: 'my-pc',
    displayName: 'My PC',
    os: 'darwin',
    online: true,
    execEnabled: true,
    hostServerId: 'host-srv-1',
  };
  const mOther: MachineListItem = {
    serverId: 'srv-other',
    nodeId: '1000000002',
    refName: 'lab-win',
    displayName: 'Lab Win',
    os: 'windows',
    online: true,
    execEnabled: true,
  };

  it('includes sanitized targetMachine in send extra only when locked with valid nodeId', () => {
    expect(buildMachineSendExtra('hello', [ref('win-1', 'srv-win')])).toEqual({});
    expect(buildMachineSendExtra('hello', [ref('win-1', 'srv-win')], null)).toEqual({});
    expect(buildMachineSendExtra('hello', [ref('win-1', 'srv-win')], { nodeId: 'bad', displayName: 'X' })).toEqual({});
    expect(
      buildMachineSendExtra('hello', [ref('win-1', 'srv-win')], { nodeId: '1000000001', displayName: 'My <PC>\n' }),
    ).toEqual({
      targetMachine: { nodeId: '1000000001', displayName: 'My PC' },
    });
  });

  it('deduplicates pinned This Computer and Agent Node when pointing to the same physical machine', () => {
    const merged = buildPinnedMachineEntries({
      isPcApp: true,
      localNodeStatus: {
        currentOrigin: 'https://im.example',
        nodeId: '1000000001',
        identityServerOrigin: 'https://im.example',
        boundToDifferentServer: false,
        localBoundServerId: 'host-srv-1',
        canInstallThisComputer: true,
        installing: false,
      },
      serverId: 'host-srv-1',
      serverName: 'Dev Mac',
      machines: [mLocal, mOther],
    });
    expect(merged.pinned).toHaveLength(1);
    expect(merged.pinned[0]).toMatchObject({
      kind: 'this_computer_agent_node',
      nodeId: '1000000001',
      displayName: 'My PC',
    });
    expect(merged.pinnedServerIds.has('srv-local')).toBe(true);
    expect(merged.pinnedServerIds.has('srv-other')).toBe(false);
  });

  it('shows separate This Computer install row + pure daemon Agent Node row when distinct in PC App', () => {
    const separate = buildPinnedMachineEntries({
      isPcApp: true,
      localNodeStatus: {
        currentOrigin: 'https://im.example',
        nodeId: null,
        identityServerOrigin: null,
        boundToDifferentServer: false,
        localBoundServerId: null,
        canInstallThisComputer: true,
        installing: false,
      },
      serverId: 'host-srv-remote',
      serverName: 'Remote Linux',
      machines: [mOther],
    });
    expect(separate.pinned.map((e) => e.kind)).toEqual(['this_computer', 'agent_node']);
    expect(separate.pinned[0]).toMatchObject({ needsInstall: true, nodeId: null });
    expect(separate.pinned[1]).toMatchObject({ nodeId: null, agentServerName: 'Remote Linux' });
  });

  it('shows only Agent Node row outside PC App', () => {
    const webOnly = buildPinnedMachineEntries({
      isPcApp: false,
      localNodeStatus: null,
      serverId: 'host-srv-1',
      serverName: 'Dev Mac',
      machines: [mLocal, mOther],
    });
    expect(webOnly.pinned.map((e) => e.kind)).toEqual(['agent_node']);
    expect(webOnly.pinned[0]).toMatchObject({ nodeId: '1000000001', displayName: 'My PC' });

    const crossServer = buildPinnedMachineEntries({
      isPcApp: true,
      localNodeStatus: {
        currentOrigin: 'https://im.example',
        nodeId: null,
        identityServerOrigin: 'https://other.example',
        boundToDifferentServer: true,
        localBoundServerId: null,
        canInstallThisComputer: true,
        installing: false,
      },
      serverId: 'host-srv-remote',
      serverName: 'Remote Linux',
      machines: [mOther],
    });
    expect(crossServer.pinned[0]).toMatchObject({
      kind: 'this_computer',
      boundToDifferentServer: true,
      needsInstall: false,
      canRebindToCurrentServer: true,
      identityServerOrigin: 'https://other.example',
    });
  });
});

describe('round-trip & multi-identity send resolution', () => {
  it('neutralizes unmatched parens in buildMachineComposerReference while preserving balanced parens and Markdown punctuation', () => {
    expect(buildMachineComposerReference('9535523706', 'Host (west *prod*')).toBe(
      '^^(9535523706)-(Host \uFF08west *prod*)',
    );
    expect(buildMachineComposerReference('9535523706', 'Host west)')).toBe(
      '^^(9535523706)-(Host west\uFF09)',
    );
    expect(buildMachineComposerReference('9535523706', 'Host (win)')).toBe(
      '^^(9535523706)-(Host (win))',
    );
  });

  it('builds send-extra resolvedMachines across canonical nodeId, controlled-node serverId, and unique refName while leaving unknown/ambiguous unresolved', () => {
    const machines: Array<MachineRef & { nodeId?: string }> = [
      { serverId: 'srv-cn-1', nodeId: '9535523706', refName: 'alias-cn-1', online: true },
      { serverId: 'srv-dup-a', nodeId: '9535523707', refName: 'dup-alias', online: true },
      { serverId: 'srv-dup-b', nodeId: '9535523708', refName: 'dup-alias', online: true },
    ];
    const extra = buildMachineSendExtra(
      'Run ^^(9535523706)-(Node1) and ^^(srv-cn-1)-(SrvRef) and ^^(alias-cn-1)-(AliasRef) and ^^(dup-alias)-(Dup) and ^^(missing)',
      machines,
    );
    expect(extra).toEqual({
      resolvedMachines: {
        '9535523706': 'srv-cn-1',
        'srv-cn-1': 'srv-cn-1',
        'alias-cn-1': 'srv-cn-1',
      },
    });
  });

  it('inserts [AIKVM] / [RemoteDesktop] tags via insertMachineMarkerAtCaret when capabilities are provided', () => {
    const execCommand = vi.fn(() => true);
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { execCommand };
    try {
      expect(insertMachineMarkerAtCaret('9789066679', 'onecloud (linux)', { capabilities: [KVM_CAPABILITY.AIKVM] })).toBe(true);
      expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '^^(9789066679)-(onecloud (linux) [AIKVM])');

      expect(insertMachineMarkerAtCaret('7454097385', 'Office PC (win)', { capabilities: [REMOTE_DESKTOP_CAPABILITY] })).toBe(true);
      expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '^^(7454097385)-(Office PC (win) [RemoteDesktop])');

      expect(insertMachineMarkerAtCaret('1000000003', 'Build Box', { capabilities: ['file.transfer.directory.v1'] })).toBe(true);
      expect(execCommand).toHaveBeenLastCalledWith('insertText', false, '^^(1000000003)-(Build Box)');
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
    }
  });
});
