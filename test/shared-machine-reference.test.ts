import { describe, it, expect } from 'vitest';
import * as machineReference from '../shared/machine-reference.js';
import {
  buildMachineMarker,
  buildMachineComposerReference,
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
    const adversarial = `${'^^('.repeat(50_000)}${'^^(1)-('.repeat(20_000)}^^(9535523706)-(211)`;
    const startedAt = performance.now();
    const segments = splitTextByRemoteDesktopAndMachineReferences(adversarial);
    const elapsedMs = performance.now() - startedAt;

    expect(segments.filter((s) => s.type === 'remote_desktop').map((s) => s.targetId)).toEqual([
      ...Array<string>(20_000).fill('1'),
      '9535523706',
    ]);
    expect(elapsedMs).toBeLessThan(200);
  });
});
