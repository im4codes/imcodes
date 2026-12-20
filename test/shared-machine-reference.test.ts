import { describe, it, expect, vi } from 'vitest';
import * as machineReference from '../shared/machine-reference.js';
import {
  buildMachineMarker,
  buildMachineComposerReference,
  formatMachineComposerReference,
  convertRemoteDesktopCitationsToComposerReferences,
  parseMachineMarkers,
  parseMachineReferenceTag,
  splitTextByMachineReferences,
  splitTextByRemoteDesktopAndMachineReferences,
  isValidMachineName,
  isValidMachineTarget,
  normalizeMachineTarget,
  deriveDisplayName,
  normalizeMachineDisplayName,
  buildResolvedMachines,
  sanitizeTargetMachineDisplayName,
  buildTargetMachinePreamble,
  MACHINE_NAME_PATTERN,
  type MachineRef,
} from '../shared/machine-reference.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../shared/remote-desktop.js';
import { REMOTE_DESKTOP_CAPTURE_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY } from '../shared/remote-desktop-platform.js';
import { KVM_CAPABILITY } from '../shared/kvm.js';
import { formatRemoteDesktopCitation } from '../shared/remote-desktop-reference.js';

describe('machine markers', () => {
  it('builds and parses a valid marker', () => {
    expect(buildMachineMarker('winhost-a1b2c3')).toBe('^^(winhost-a1b2c3)');
    expect(parseMachineMarkers('run on ^^(winhost-a1b2c3) now')).toEqual(['winhost-a1b2c3']);
  });

  it('rejects nested parentheses (not a marker)', () => {
    expect(parseMachineMarkers('^^(na(me)')).toEqual([]);
  });

  it('ignores invalid names (spaces / too long / disallowed chars)', () => {
    expect(parseMachineMarkers('^^(has space)')).toEqual([]);
    expect(parseMachineMarkers(`^^(${'x'.repeat(41)})`)).toEqual([]);
    expect(parseMachineMarkers('^^(a;b)')).toEqual([]);
  });

  it('dedupes by first occurrence', () => {
    expect(parseMachineMarkers('^^(m1) and ^^(m1) and ^^(m2)')).toEqual(['m1', 'm2']);
  });

  it('normalizes bare and complete-marker action targets to the same ref_name', () => {
    expect(normalizeMachineTarget('server-0b87da')).toBe('server-0b87da');
    expect(normalizeMachineTarget('^^(server-0b87da)')).toBe('server-0b87da');
    expect(isValidMachineTarget('server-0b87da')).toBe(true);
    expect(isValidMachineTarget('^^(server-0b87da)')).toBe(true);
  });

  it('rejects partial, embedded, nested, spaced, and overlong action markers', () => {
    expect(normalizeMachineTarget('run ^^(server-0b87da)')).toBeNull();
    expect(normalizeMachineTarget('^^(server-0b87da')).toBeNull();
    expect(normalizeMachineTarget('^^(na(me))')).toBeNull();
    expect(normalizeMachineTarget('^^(has space)')).toBeNull();
    expect(normalizeMachineTarget(`^^(${'x'.repeat(41)})`)).toBeNull();
  });
});

describe('legacy alias minting boundary', () => {
  it('does not expose an OS/hostname-derived ref_name generator', () => {
    expect(machineReference).not.toHaveProperty('deriveRefName');
  });
});

describe('deriveDisplayName', () => {
  it('strips control/bidi and bounds length', () => {
    const d = deriveDisplayName('host‮name\0', 'win32');
    expect(d).toContain('(win32)');
    expect(d).not.toMatch(/[\0‮]/);
  });
});

describe('normalizeMachineDisplayName', () => {
  it('trims and NFC-normalizes a valid owner-supplied name', () => {
    expect(normalizeMachineDisplayName('  Office PC  ')).toBe('Office PC');
  });

  it('rejects empty, control/bidi, and overlong names', () => {
    expect(normalizeMachineDisplayName('   ')).toBeNull();
    expect(normalizeMachineDisplayName('unsafe\u202ename')).toBeNull();
    expect(normalizeMachineDisplayName('x'.repeat(121))).toBeNull();
  });
});

describe('buildResolvedMachines', () => {
  const machines: MachineRef[] = [
    { serverId: 's1', refName: 'm1', online: true },
    { serverId: 's2', refName: 'dup', online: true },
    { serverId: 's3', refName: 'dup', online: true },
  ];
  it('resolves a known unique name, skips unknown, flags ambiguous', () => {
    const r = buildResolvedMachines('^^(m1) ^^(missing) ^^(dup)', machines);
    expect(r.resolvedMachines).toEqual({ m1: 's1' });
    expect(r.unresolved).toContain('missing');
    expect(r.ambiguous).toContain('dup');
    expect(r.text).toContain('^^(m1)'); // marker stays literal/visible
  });
  it('isValidMachineName mirrors the pattern', () => {
    expect(isValidMachineName('ok-name_1')).toBe(true);
    expect(isValidMachineName('bad name')).toBe(false);
  });
});

describe('target machine preamble & displayName sanitization', () => {
  it('sanitizes control/bidi/quote/angle characters and truncates overlong display names', () => {
    expect(sanitizeTargetMachineDisplayName('  My <Office> "PC"\n\r\u202eBox  ')).toBe('My Office PCBox');
    expect(sanitizeTargetMachineDisplayName('<<<>>>""\r\n')).toBeUndefined();
    expect(sanitizeTargetMachineDisplayName('x'.repeat(150))).toBe('x'.repeat(120));
  });

  it('builds XML preamble with nodeId and sanitized name, or omits name when empty', () => {
    const withName = buildTargetMachinePreamble({ nodeId: '1234567890', displayName: 'Office <PC>"' });
    expect(withName).toBe(
      '<imcodes-target-machine nodeId="1234567890" name="Office PC">'
      + 'User\'s selected "this/local computer" (may differ from daemon host). '
      + 'For actions/files/GUI on the user\'s PC, route via exec_remote/computer_use_call/send_file_to_machine/fetch_file_from_machine with machine="1234567890".'
      + '</imcodes-target-machine>',
    );

    const noName = buildTargetMachinePreamble({ nodeId: '1234567890', displayName: '<>"' });
    expect(noName).toBe(
      '<imcodes-target-machine nodeId="1234567890">'
      + 'User\'s selected "this/local computer" (may differ from daemon host). '
      + 'For actions/files/GUI on the user\'s PC, route via exec_remote/computer_use_call/send_file_to_machine/fetch_file_from_machine with machine="1234567890".'
      + '</imcodes-target-machine>',
    );
  });

  it('rejects missing, null, or non-10-digit nodeId', () => {
    expect(buildTargetMachinePreamble(null)).toBeUndefined();
    expect(buildTargetMachinePreamble(undefined)).toBeUndefined();
    expect(buildTargetMachinePreamble({ nodeId: 'not-a-node' })).toBeUndefined();
    expect(buildTargetMachinePreamble({ nodeId: '12345' })).toBeUndefined();
  });
});

describe('unified composer & citation machine references', () => {
  it('parses ^^(<id>) and ^^(<id>)-(<name>) including balanced nested parentheses', () => {
    expect(parseMachineReferenceTag('^^(9535523706)-(211)')).toEqual({
      targetId: '9535523706',
      name: '211',
    });
    expect(parseMachineReferenceTag('^^(9535523706)')).toEqual({
      targetId: '9535523706',
    });
    expect(parseMachineReferenceTag('^^(5338050480)-(Host (win))')).toEqual({
      targetId: '5338050480',
      name: 'Host (win)',
    });
    expect(parseMachineReferenceTag('^^(bad id)')).toBeNull();
    expect(parseMachineReferenceTag('^^()')).toBeNull();
    expect(parseMachineReferenceTag('^^(9535523706)-(')).toBeNull();
  });

  it('splits mixed ^^(...) and [RemoteDesktop: ...] references in a single O(n) pass', () => {
    const input = 'Compare ^^(9535523706)-(211) with ^^ (ignored) and [RemoteDesktop: Host (win) | id=5338050480] plus ^^(srv-alpha) and ^^(bad id)!';
    expect(splitTextByRemoteDesktopAndMachineReferences(input)).toEqual([
      { type: 'text', value: 'Compare ', start: 0, end: 8 },
      { type: 'remote_desktop', value: '^^(9535523706)-(211)', start: 8, end: 28, targetId: '9535523706', label: '211' },
      { type: 'text', value: ' with ^^ (ignored) and ', start: 28, end: 51 },
      { type: 'remote_desktop', value: '[RemoteDesktop: Host (win) | id=5338050480]', start: 51, end: 94, targetId: '5338050480', label: 'Host (win)' },
      { type: 'text', value: ' plus ', start: 94, end: 100 },
      { type: 'remote_desktop', value: '^^(srv-alpha)', start: 100, end: 113, targetId: 'srv-alpha' },
      { type: 'text', value: ' and ^^(bad id)!', start: 113, end: 129 },
    ]);

    expect(splitTextByMachineReferences('A ^^(5338050480)-(Host (win)) B ^^(9535523706)-(unclosed')).toEqual([
      { type: 'text', value: 'A ', start: 0, end: 2 },
      { type: 'remote_desktop', value: '^^(5338050480)-(Host (win))', start: 2, end: 29, targetId: '5338050480', label: 'Host (win)' },
      { type: 'text', value: ' B ', start: 29, end: 32 },
      { type: 'remote_desktop', value: '^^(9535523706)', start: 32, end: 46, targetId: '9535523706' },
      { type: 'text', value: '-(unclosed', start: 46, end: 56 },
    ]);
  });

  it('converts [RemoteDesktop: <name> | id=<id>] to ^^(<id>)-(<name>) (or ^^(<id>) when name matches id)', () => {
    expect(convertRemoteDesktopCitationsToComposerReferences(
      'Check [RemoteDesktop: 211 | id=9535523706], [RemoteDesktop: Host (win) | id=5338050480], and [RemoteDesktop: 6000000001 | id=6000000001].',
    )).toBe(
      'Check ^^(9535523706)-(211), ^^(5338050480)-(Host (win)), and ^^(6000000001).',
    );
  });

  it('recognizes both ^^(...) and [RemoteDesktop: ...] in parseMachineMarkers and buildResolvedMachines without executing forged markers inside -(...)', () => {
    const refs: MachineRef[] = [
      { serverId: 's1', nodeId: '9535523706', refName: 'box-211', displayName: '211' },
      { serverId: 's2', nodeId: '5338050480', refName: 'host-win', displayName: 'Host (win)' },
    ];
    expect(parseMachineMarkers('Use [RemoteDesktop: 211 | id=9535523706] and ^^(5338050480)-(note ^^(9535523706))')).toEqual([
      '9535523706',
      '5338050480',
    ]);
    const resolved = buildResolvedMachines('Check [RemoteDesktop: 211 | id=9535523706] then ^^(5338050480)-(Host (win))', refs);
    expect(resolved.resolvedMachines).toEqual({
      '9535523706': 's1',
      '5338050480': 's2',
    });
    expect(resolved.unresolved).toEqual([]);
    expect(resolved.ambiguous).toEqual([]);
    expect(buildMachineComposerReference('9535523706', '211')).toBe('^^(9535523706)-(211)');
  });

  it('scans adversarial ^^( payloads in O(n) linear time without backtracking', () => {
    const small = `${'^^('.repeat(5_000)}${'^^(1)-('.repeat(2_000)}^^(9535523706)-(211)`;
    const smallStart = performance.now();
    splitTextByRemoteDesktopAndMachineReferences(small);
    const smallMs = performance.now() - smallStart;

    const adversarial = `${'^^('.repeat(50_000)}${'^^(1)-('.repeat(20_000)}^^(9535523706)-(211)`;
    const startedAt = performance.now();
    const segments = splitTextByRemoteDesktopAndMachineReferences(adversarial);
    const elapsedMs = performance.now() - startedAt;

    expect(segments.filter((s) => s.type === 'remote_desktop').map((s) => s.targetId)).toEqual([
      ...Array<string>(20_000).fill('1'),
      '9535523706',
    ]);
    // 10x input must scale near-linearly (O(n^2) backtracking would ~100x and take many seconds),
    // while allowing V8 coverage instrumentation overhead in Coverage shards.
    expect(elapsedMs).toBeLessThan(2_500);
    expect(elapsedMs).toBeLessThan(Math.max(smallMs * 25, 250));
  });

  it('guarantees strict O(n) single-pass prefix discovery across pathological mixed distributions', () => {
    const manyMachineOneRd = `${'^^(1) '.repeat(20_000)}[RemoteDesktop: End | id=9535523706]`;
    const manyRdOneMachine = `${'[RemoteDesktop: Box | id=1] '.repeat(20_000)}^^(9535523706)-(End)`;
    const spy = vi.spyOn(String.prototype, 'indexOf');
    try {
      const segsA = splitTextByRemoteDesktopAndMachineReferences(manyMachineOneRd);
      const callsA = spy.mock.calls.filter(([arg]) => arg === '[RemoteDesktop:' || arg === '^^(');
      const rdCallsA = callsA.filter(([arg]) => arg === '[RemoteDesktop:');
      expect(rdCallsA.length).toBeLessThanOrEqual(5);
      expect(callsA.length).toBeLessThanOrEqual(20_010);
      expect(segsA.filter((s) => s.type === 'remote_desktop').at(-1)?.targetId).toBe('9535523706');

      spy.mockClear();
      const segsB = splitTextByRemoteDesktopAndMachineReferences(manyRdOneMachine);
      const callsB = spy.mock.calls.filter(([arg]) => arg === '[RemoteDesktop:' || arg === '^^(');
      const machineCallsB = callsB.filter(([arg]) => arg === '^^(');
      expect(machineCallsB.length).toBeLessThanOrEqual(5);
      expect(callsB.length).toBeLessThanOrEqual(40_010);
      expect(segsB.filter((s) => s.type === 'remote_desktop').at(-1)?.targetId).toBe('9535523706');
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['unmatched open paren', 'Host (west', '^^(9535523706)-(Host \uFF08west)', 'Host \uFF08west'],
    ['unmatched close paren', 'Host west)', '^^(9535523706)-(Host west\uFF09)', 'Host west\uFF09'],
    ['reversed parens', 'Host )(', '^^(9535523706)-(Host \uFF09\uFF08)', 'Host \uFF09\uFF08'],
    ['mixed balanced and unmatched', 'Host (a) (b', '^^(9535523706)-(Host (a) \uFF08b)', 'Host (a) \uFF08b'],
    ['balanced paren', 'Host (win)', '^^(9535523706)-(Host (win))', 'Host (win)'],
    ['markdown emphasis', 'Host *prod*', '^^(9535523706)-(Host *prod*)', 'Host *prod*'],
    ['markdown underscore and backticks', 'Host _dev_ `tag`', '^^(9535523706)-(Host _dev_ `tag`)', 'Host _dev_ `tag`'],
    ['markdown strike and link syntax', 'Host ~~old~~ (url)', '^^(9535523706)-(Host ~~old~~ (url))', 'Host ~~old~~ (url)'],
    ['markdown brackets and link syntax', 'Host ~~old~~ [a](b)', '^^(9535523706)-(Host ~~old~~ [a](b))', 'Host ~~old~~ [a](b)'],
  ])('round-trips formatted & converted references for %s display names', (_caseName, rawName, expectedFormatted, expectedParsedName) => {
    const formatted = formatMachineComposerReference('9535523706', rawName);
    expect(formatted).toBe(expectedFormatted);
    expect(parseMachineReferenceTag(formatted)).toEqual({
      targetId: '9535523706',
      name: expectedParsedName,
    });
    expect(splitTextByRemoteDesktopAndMachineReferences(`See ${formatted} ok`)).toEqual([
      { type: 'text', value: 'See ', start: 0, end: 4 },
      { type: 'remote_desktop', value: expectedFormatted, start: 4, end: 4 + expectedFormatted.length, targetId: '9535523706', label: expectedParsedName },
      { type: 'text', value: ' ok', start: 4 + expectedFormatted.length, end: 7 + expectedFormatted.length },
    ]);
    const citation = formatRemoteDesktopCitation(rawName, '9535523706');
    const converted = convertRemoteDesktopCitationsToComposerReferences(`See ${citation} ok`);
    expect(converted.startsWith('See ^^(9535523706)-(') && converted.endsWith(' ok')).toBe(true);
    expect(parseMachineMarkers(converted)).toEqual(['9535523706']);
    expect(parseMachineMarkers(formatted)).toEqual(['9535523706']);
  });

  it('resolves canonical nodeId (strict), serverId, and unique legacy refName in buildResolvedMachines without leaking ambiguous aliases', () => {
    const refs: MachineRef[] = [
      { serverId: 'srv-cn-42', nodeId: '9535523706', refName: 'legacy-42', online: true },
      { serverId: 'srv-dup-a', nodeId: '9535523707', refName: 'shared-alias', online: true },
      { serverId: 'srv-dup-b', nodeId: '9535523708', refName: 'shared-alias', online: false },
      { serverId: 'srv-spoof', nodeId: '9999999999', refName: '9535523706', online: true },
    ];
    const resolved = buildResolvedMachines(
      '^^(9535523706)-(Canonical) [RemoteDesktop: Srv | id=srv-cn-42] ^^(legacy-42)-(Alias) ^^(shared-alias)-(Dup) ^^(unknown-x)',
      refs,
    );
    expect(resolved.resolvedMachines).toEqual({
      '9535523706': 'srv-cn-42',
      'srv-cn-42': 'srv-cn-42',
      'legacy-42': 'srv-cn-42',
    });
    expect(resolved.ambiguous).toEqual(['shared-alias']);
    expect(resolved.unresolved).toEqual(['unknown-x']);
  });

  it('appends [AIKVM] / [RemoteDesktop] mode tags idempotently and round-trips through scan/parse', () => {
    const aikvmCaps = [KVM_CAPABILITY.AIKVM, REMOTE_DESKTOP_CAPTURE_CAPABILITY.KVM, KVM_CAPABILITY.ATX];
    const rdCaps = [REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY];
    const headlessCaps = ['file.transfer.directory.v1'];

    const aikvmRef = buildMachineComposerReference('9789066679', 'onecloud (linux)', { capabilities: aikvmCaps });
    expect(aikvmRef).toBe('^^(9789066679)-(onecloud (linux) [AIKVM])');
    expect(parseMachineReferenceTag(aikvmRef)).toEqual({
      targetId: '9789066679',
      name: 'onecloud (linux) [AIKVM]',
    });

    const rdRef = formatMachineComposerReference('7454097385', '办公室调试机 (win)', { capabilities: rdCaps });
    expect(rdRef).toBe('^^(7454097385)-(办公室调试机 (win) [RemoteDesktop])');
    expect(parseMachineReferenceTag(rdRef)).toEqual({
      targetId: '7454097385',
      name: '办公室调试机 (win) [RemoteDesktop]',
    });

    // Headless and omitted capabilities keep exact legacy format.
    expect(buildMachineComposerReference('1234567890', 'srv-1', { capabilities: headlessCaps }))
      .toBe('^^(1234567890)-(srv-1)');
    expect(buildMachineComposerReference('1234567890', 'srv-1')).toBe('^^(1234567890)-(srv-1)');

    // Missing displayName with known control mode emits mode-only note.
    expect(formatMachineComposerReference('9789066679', undefined, { capabilities: aikvmCaps }))
      .toBe('^^(9789066679)-([AIKVM])');
    expect(formatMachineComposerReference('7454097385', '7454097385', { capabilities: rdCaps }))
      .toBe('^^(7454097385)-([RemoteDesktop])');

    // Duplicate-tag idempotency (case-insensitive).
    expect(buildMachineComposerReference('9789066679', 'onecloud [aikvm]', { capabilities: aikvmCaps }))
      .toBe('^^(9789066679)-(onecloud [aikvm])');
    expect(buildMachineComposerReference('7454097385', 'Office [RemoteDesktop]', { capabilities: rdCaps }))
      .toBe('^^(7454097385)-(Office [RemoteDesktop])');
  });
});
