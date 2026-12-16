import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    getApiBaseUrl: () => 'https://example.test',
  };
});

import {
  CONTROLLED_NODE_ABI_EDGE,
  CONTROLLED_NODE_ABI_GLIBC217,
  CONTROLLED_NODE_ABI_MODERN,
  CONTROLLED_NODE_ABI_PROFILE_FIELD,
} from '../../shared/controlled-node-abi.js';
import {
  daemonRemoteDesktopMachine,
  listAvailableExecutables,
  listControllableMachines,
  listControlledNodeRemoteInstallLinks,
  mintControlledNodeExecutableTicket,
  mintControlledNodeInstallCommand,
  mintControlledNodeRemoteInstallLink,
  revokeControlledNodeRemoteInstallLink,
  selectPreferredControlledNodeDownloadTargets,
} from '../src/api/machines.js';
import { configureExpectedUserId, downloadControlledNodeExecutable } from '../src/api.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../shared/remote-desktop.js';
import { CONTROLLED_NODE_ID_MIN } from '../../shared/controlled-node-identity.js';
import { REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY } from '../../shared/remote-desktop-access.js';
import {
  REMOTE_DESKTOP_CAPTURE_CAPABILITY,
  REMOTE_DESKTOP_ENCODER_CAPABILITY,
  REMOTE_DESKTOP_PLATFORM_CAPABILITY,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
  REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
} from '../../shared/remote-desktop-platform.js';

const VALID_SHA256 = 'a'.repeat(64);
const withNodeIds = <T extends Record<string, unknown>>(machines: T[]) => machines.map((machine, index) => ({
  ...machine,
  nodeId: String(BigInt(CONTROLLED_NODE_ID_MIN) + BigInt(index)),
}));

beforeEach(() => { configureExpectedUserId('user-rock'); });
afterEach(() => {
  configureExpectedUserId(null);
  vi.clearAllMocks();
});

/** Explicit Desk for these mints; the API refuses a mint without one. */
const TEST_DESK_ID = 'desk-test-1';

describe('controlled-node availability normalization', () => {
  it('drops artifacts with null, short, or non-hex sha256', async () => {
    apiFetch.mockResolvedValueOnce({
      available: ['win'],
      artifacts: [
        { os: 'win', arch: 'x64', filename: 'missing.exe', sizeBytes: 1, sha256: null },
        { os: 'win', arch: 'x64', filename: 'short.exe', sizeBytes: 1, sha256: 'abc' },
        { os: 'win', arch: 'x64', filename: 'badhex.exe', sizeBytes: 1, sha256: `${'g'.repeat(64)}` },
        { os: 'win', arch: 'x64', filename: 'good.exe', sizeBytes: 1, sha256: VALID_SHA256 },
      ],
    });
    const res = await listAvailableExecutables();
    expect(res.artifacts).toEqual([
      { os: 'win', arch: 'x64', filename: 'good.exe', sizeBytes: 1, sha256: VALID_SHA256 },
    ]);
    expect('targetGroupReady' in res).toBe(false);

    apiFetch.mockResolvedValueOnce({ available: ['linux'], artifacts: [], targetGroupReady: false });
    expect((await listAvailableExecutables()).targetGroupReady).toBe(false);

    apiFetch.mockResolvedValueOnce({ available: ['linux'], artifacts: [], targetGroupReady: true });
    expect((await listAvailableExecutables()).targetGroupReady).toBe(true);
  });
});

describe('controlled-node access-role normalization', () => {
  it('accepts an absent legacy alias, makes nodeId the display fallback, and never projects raw serverId', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: [{
        serverId: 'internal-routing-secret',
        nodeId: CONTROLLED_NODE_ID_MIN,
        online: true,
        execEnabled: true,
      }],
    });
    const [machine] = await listControllableMachines();
    expect(machine).toMatchObject({
      serverId: 'internal-routing-secret',
      nodeId: CONTROLLED_NODE_ID_MIN,
      refName: '',
      displayName: CONTROLLED_NODE_ID_MIN,
    });
    expect([machine?.refName, machine?.displayName]).not.toContain('internal-routing-secret');

    const synthetic = daemonRemoteDesktopMachine('full-daemon-routing-secret', null);
    expect(synthetic.refName).toBe('');
    expect(synthetic.displayName).toBe('—');
    expect(synthetic.os).toBeUndefined();
    expect([synthetic.refName, synthetic.displayName]).not.toContain('full-daemon-routing-secret');
  });

  it('requires and preserves the canonical string nodeId projection', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: [
        { serverId: 'valid', nodeId: CONTROLLED_NODE_ID_MIN, refName: 'legacy-valid', online: true, execEnabled: true },
        { serverId: 'missing', refName: 'legacy-missing', online: true, execEnabled: true },
        { serverId: 'numeric', nodeId: 1234567890, refName: 'legacy-numeric', online: true, execEnabled: true },
        { serverId: 'leading-zero', nodeId: '0123456789', refName: 'legacy-zero', online: true, execEnabled: true },
      ],
    });
    expect(await listControllableMachines()).toEqual([
      expect.objectContaining({ serverId: 'valid', nodeId: CONTROLLED_NODE_ID_MIN, refName: 'legacy-valid' }),
    ]);
  });

  it('preserves browser presence timestamps and safely omits malformed/legacy values', async () => {
    apiFetch.mockResolvedValueOnce({ machines: withNodeIds([
      { serverId: 'fresh', online: true, boundAtMs: 10, onlineSinceMs: 20, lastOfflineAtMs: 15 },
      { serverId: 'offline', online: false, boundAtMs: 10, onlineSinceMs: 20, lastOfflineAtMs: 30 },
      { serverId: 'invalid', online: true, boundAtMs: '10', onlineSinceMs: NaN, lastOfflineAtMs: Infinity },
      { serverId: 'legacy', online: false },
    ]) });
    const [fresh, offline, invalid, legacy] = await listControllableMachines();
    expect(fresh).toMatchObject({ boundAtMs: 10, onlineSinceMs: 20, lastOfflineAtMs: 15 });
    expect(offline).toMatchObject({ boundAtMs: 10, lastOfflineAtMs: 30 });
    expect(offline).not.toHaveProperty('onlineSinceMs');
    for (const item of [invalid, legacy]) {
      expect(item).not.toHaveProperty('boundAtMs');
      expect(item).not.toHaveProperty('onlineSinceMs');
      expect(item).not.toHaveProperty('lastOfflineAtMs');
    }
  });

  it('preserves valid shared roles, defaults an old-server omission to owner, and fails malformed roles closed', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: withNodeIds([
        { serverId: 'participant', remoteDesktopHostId: 'host-p', refName: 'p', displayName: 'P', online: true, execEnabled: true, accessRole: 'participant' },
        { serverId: 'legacy-owner', refName: 'o', displayName: 'O', online: true, execEnabled: true },
        { serverId: 'malformed', refName: 'm', displayName: 'M', online: true, execEnabled: true, accessRole: 'administrator' },
      ]),
    });

    expect((await listControllableMachines()).map((machine) => [machine.serverId, machine.accessRole]))
      .toEqual([
        ['participant', 'participant'],
        ['legacy-owner', 'owner'],
        ['malformed', 'viewer'],
      ]);
  });

  it('preserves only a non-empty canonical remote-desktop host identity', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: withNodeIds([
        { serverId: 'canonical', remoteDesktopHostId: 'host-canonical', refName: 'c', online: true, execEnabled: true },
        { serverId: 'empty', remoteDesktopHostId: '', refName: 'e', online: true, execEnabled: true },
        { serverId: 'malformed', remoteDesktopHostId: 42, refName: 'm', online: true, execEnabled: true },
      ]),
    });

    const machines = await listControllableMachines();
    expect(machines[0]?.remoteDesktopHostId).toBe('host-canonical');
    expect(machines[1]).not.toHaveProperty('remoteDesktopHostId');
    expect(machines[2]).not.toHaveProperty('remoteDesktopHostId');
  });

  it('surfaces a reported node version and the Server-computed upgrade flag', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: withNodeIds([
        {
          serverId: 'current', refName: 'current', online: true, execEnabled: true,
          daemonVersion: '2026.8.3447-dev.3884',
        },
        {
          serverId: 'stale', refName: 'stale', online: true, execEnabled: true,
          daemonVersion: '2026.8.3400-dev.3800', updateAvailable: true,
          upgradeStatus: 'deferred', upgradeTargetVersion: '2026.8.3447-dev.3884', upgradeReason: 'session_busy',
        },
        { serverId: 'silent', refName: 'silent', online: true, execEnabled: true },
        {
          serverId: 'malformed', refName: 'malformed', online: true, execEnabled: true,
          daemonVersion: 42, updateAvailable: 'yes',
        },
      ]),
    });

    const machines = await listControllableMachines();
    expect(machines.map((m) => [m.serverId, m.daemonVersion, m.updateAvailable])).toEqual([
      ['current', '2026.8.3447-dev.3884', undefined],
      ['stale', '2026.8.3400-dev.3800', true],
      ['silent', undefined, undefined],
      // A non-string version and a truthy-but-not-true flag both fall away
      // rather than reaching the row as `42` or a bogus upgrade badge.
      ['malformed', undefined, undefined],
      ]);
    expect(machines[1]).toMatchObject({
      upgradeStatus: 'deferred',
      upgradeTargetVersion: '2026.8.3447-dev.3884',
      upgradeReason: 'session_busy',
    });
  });

  it('surfaces bounded worker-refresh status instead of stale worker metadata', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: withNodeIds([{
        serverId: 'worker-refresh', refName: 'worker-refresh', online: true, execEnabled: true,
        lastSeenMs: 999_000,
        workerRefresh: {
          attemptId: 'attempt-1234', phase: 'failed', installedVersion: '2026.9.1-dev.1',
          targetVersion: '2026.10.1-dev.2', artifactSha256: VALID_SHA256,
          reason: 'worker_verification_failed', recordedAt: 123456,
        },
      }]),
    });
    const [machine] = await listControllableMachines();
    expect(machine?.lastSeenMs).toBe(999_000);
    expect(machine?.workerRefresh).toEqual(expect.objectContaining({
      attemptId: 'attempt-1234',
      phase: 'failed',
      installedVersion: '2026.9.1-dev.1',
      targetVersion: '2026.10.1-dev.2',
      artifactSha256: VALID_SHA256,
      reason: 'worker_verification_failed',
      recordedAt: 123456,
    }));
  });

  it('keeps only an exact, known remote-desktop capability list', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: withNodeIds([
        { serverId: 'exact', refName: 'exact', online: true, execEnabled: true, capabilities: [REMOTE_DESKTOP_CAPABILITY] },
        { serverId: 'future', refName: 'future', online: true, execEnabled: true, capabilities: ['remote.desktop.windows.h264.v3'] },
      ]),
    });

    const machines = await listControllableMachines();
    expect(machines[0]?.capabilities).toEqual([REMOTE_DESKTOP_CAPABILITY]);
    expect(machines[1]).not.toHaveProperty('capabilities');
  });

  it('retains the Server-persisted unsupported-profile sentinel for Web fail-closed UI', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: withNodeIds([{
        serverId: 'future-mac',
        refName: 'future-mac',
        online: true,
        execEnabled: true,
        capabilities: [
          REMOTE_DESKTOP_SESSION_CAPABILITY,
          REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
          REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
          REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
          REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
          REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
        ],
      }]),
    });

    expect((await listControllableMachines())[0]?.capabilities).toEqual([
      REMOTE_DESKTOP_SESSION_CAPABILITY,
      REMOTE_DESKTOP_PLATFORM_CAPABILITY.MACOS,
      REMOTE_DESKTOP_CAPTURE_CAPABILITY.MACOS_SCREEN_CAPTURE_KIT,
      REMOTE_DESKTOP_ENCODER_CAPABILITY.H264,
      REMOTE_DESKTOP_LOCAL_DISCLOSURE_CAPABILITY,
      REMOTE_DESKTOP_UNSUPPORTED_PROFILE_CAPABILITY,
    ]);
  });
});

describe('controlled-node ticket normalization', () => {
  it('rejects ticket responses when version is not exactly 2', async () => {
    apiFetch.mockResolvedValueOnce({
      ticket: 't',
      ticketId: 'id',
      os: 'win',
      arch: 'x64',
      filename: 'a.exe',
      sizeBytes: 1,
      sha256: 'x',
      expiresAt: Date.now(),
      ownerUserId: 'user-rock',
    });
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .rejects.toThrow('invalid_ticket_response');
  });

  it('rejects ticket responses with invalid sha256', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't',
      ticketId: 'id',
      os: 'win',
      arch: 'x64',
      filename: 'a.exe',
      sizeBytes: 1,
      sha256: 'abc',
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .rejects.toThrow('invalid_ticket_response');
  });

  it('rejects ticket responses with non-canonical os+arch pair', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't',
      ticketId: 'id',
      os: 'win',
      arch: 'arm64',
      filename: 'a.exe',
      sizeBytes: 1,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .rejects.toThrow('invalid_ticket_response');
  });

  it('accepts ticket responses with explicit version 2', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't',
      ticketId: 'id',
      os: 'win',
      arch: 'x64',
      abiProfile: 'edge',
      filename: 'imcodes-edge.exe',
      sizeBytes: 1,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    const ticket = await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    expect(ticket.version).toBe(2);
    expect(ticket.ticketId).toBe('id');
    expect(ticket.ownerUserId).toBe('user-rock');
    expect(ticket.abiProfile).toBe('edge');
  });

  it('defaults omitted selection abiProfile to edge including linux arm64 and supports explicit modern', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-arm',
      ticketId: 'id-arm',
      os: 'linux',
      arch: 'arm64',
      abiProfile: 'edge',
      filename: 'imcodes-edge-linux-arm64',
      sizeBytes: 1,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    const armTicket = await mintControlledNodeExecutableTicket({ os: 'linux', arch: 'arm64' }, TEST_DESK_ID);
    expect(armTicket.abiProfile).toBe('edge');

    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-mod',
      ticketId: 'id-mod',
      os: 'win',
      arch: 'x64',
      filename: 'imcodes-node.exe',
      sizeBytes: 1,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    const modernTicket = await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64', abiProfile: 'modern' }, TEST_DESK_ID);
    expect(modernTicket.abiProfile).toBeUndefined();
    const lastCallBody = JSON.parse(String((apiFetch.mock.calls.at(-1)?.[1] as { body: string }).body));
    expect(lastCallBody.abiProfile).toBe('modern');
  });

  it('rejects a ticket bound to a different owner than the rendered account', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't',
      ticketId: 'id',
      os: 'win',
      arch: 'x64',
      filename: 'a.exe',
      sizeBytes: 1,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-emma',
    });
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .rejects.toThrow('auth_identity_changed');
  });

  it('rejects non-canonical mint selection before calling the server', async () => {
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'arm64' }, TEST_DESK_ID))
      .rejects.toThrow('controlled_node_non_canonical_pair');
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('refuses to mint without a rendered account expectation', async () => {
    configureExpectedUserId(null);
    await expect(mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID))
      .rejects.toThrow('auth_identity_expectation_required');
    expect(apiFetch).not.toHaveBeenCalled();
  });
});

describe('controlled-node group normalization', () => {
  it('carries every group through, so a machine can be seen in all of them', async () => {
    // normalizeMachine rebuilds the object field by field. These were dropped
    // once already: the server sent them, the UI never saw them, and a machine
    // never appeared to join a group at all.
    apiFetch.mockResolvedValueOnce({
      machines: [{
        serverId: 'srv-1',
        nodeId: CONTROLLED_NODE_ID_MIN,
        online: true,
        execEnabled: true,
        teamIds: ['team-1', 'team-2'],
        teamNames: ['Ops', 'Support'],
      }],
    });
    expect(await listControllableMachines()).toEqual([
      expect.objectContaining({ teamIds: ['team-1', 'team-2'], teamNames: ['Ops', 'Support'] }),
    ]);
  });

  it('omits the groups rather than inventing an empty list', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: [{
        serverId: 'srv-2',
        nodeId: CONTROLLED_NODE_ID_MIN,
        online: true,
        execEnabled: true,
        teamIds: [],
      }],
    });
    const [machine] = await listControllableMachines();
    // Absent, not empty: "in no group" and "an empty group list" must not be
    // two different values downstream.
    expect(machine).not.toHaveProperty('teamIds');
    expect(machine).not.toHaveProperty('teamNames');
  });

  it('drops non-string entries instead of letting them reach a filter', async () => {
    apiFetch.mockResolvedValueOnce({
      machines: [{
        serverId: 'srv-3',
        nodeId: CONTROLLED_NODE_ID_MIN,
        online: true,
        execEnabled: true,
        teamIds: ['good', 42, null, ''],
        teamNames: 'not an array',
      }],
    });
    const [machine] = await listControllableMachines();
    expect(machine?.teamIds).toEqual(['good']);
    // Names that do not line up with the ids are dropped whole rather than
    // shifted onto the wrong groups.
    expect(machine).not.toHaveProperty('teamNames');
  });
});


it('preserves only a boolean true live Participant rename hint; legacy, viewer and malformed hints cannot grant management', async () => {
  apiFetch.mockResolvedValueOnce({machines:withNodeIds([
    {serverId:'admin',accessRole:'participant',canRename:true},
    {serverId:'member',accessRole:'participant',canRename:false},
    {serverId:'legacy-member',accessRole:'participant'},
    {serverId:'viewer',accessRole:'viewer',canRename:true},
    {serverId:'invalid',accessRole:'bad',canRename:true},
    {serverId:'string',accessRole:'participant',canRename:'true'},
  ])});
  const machines = await listControllableMachines();
  expect(machines[0]?.canRename).toBe(true);
  expect(machines.slice(1).every(machine => machine.canRename === undefined)).toBe(true);
});

describe('controlled-node real catalog-to-mint ABI selection flow', () => {
  it('drops legacy modern and glibc217 targets from download selection while keeping explicit and default edge minting intact', async () => {
    apiFetch.mockResolvedValueOnce({
      available: ['win', 'linux'],
      artifacts: [
        { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN, filename: 'imcodes-node.exe', sizeBytes: 12, sha256: VALID_SHA256 },
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN, filename: 'imcodes-node-linux', sizeBytes: 10, sha256: VALID_SHA256 },
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_GLIBC217, filename: 'imcodes-node-linux-glibc217', sizeBytes: 11, sha256: VALID_SHA256 },
      ],
    });
    const availability = await listAvailableExecutables();
    const targets = selectPreferredControlledNodeDownloadTargets(availability);
    expect(targets).toEqual([]);

    // Explicit legacy profile requests (e.g. revoking existing legacy remote links) still preserve explicit abiProfile.
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-win-modern',
      ticketId: 'tid-win',
      os: 'win',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_MODERN,
      filename: 'imcodes-node.exe',
      sizeBytes: 12,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN }, TEST_DESK_ID);
    const winBody = JSON.parse((apiFetch.mock.calls[1]?.[1] as { body: string }).body) as Record<string, unknown>;
    expect(winBody[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_MODERN);

    // Direct omitted-profile generic mint calls still default to Rust edge.
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-win-edge-default',
      ticketId: 'tid-edge',
      os: 'win',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge.exe',
      sizeBytes: 5,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    await mintControlledNodeExecutableTicket({ os: 'win', arch: 'x64' }, TEST_DESK_ID);
    const defaultEdgeBody = JSON.parse((apiFetch.mock.calls[2]?.[1] as { body: string }).body) as Record<string, unknown>;
    expect(defaultEdgeBody[CONTROLLED_NODE_ABI_PROFILE_FIELD]).toBe(CONTROLLED_NODE_ABI_EDGE);
  });

  it('selects strictly Rust edge targets across mixed catalogs without falling back to modern or glibc217', async () => {
    apiFetch.mockResolvedValueOnce({
      available: ['win', 'mac', 'linux'],
      artifacts: [
        { os: 'win', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_MODERN, filename: 'imcodes-node.exe', sizeBytes: 12, sha256: VALID_SHA256 },
        { os: 'mac', arch: 'universal', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-macos', sizeBytes: 4, sha256: VALID_SHA256 },
        { os: 'mac', arch: 'universal', abiProfile: CONTROLLED_NODE_ABI_MODERN, filename: 'imcodes-node-macos', sizeBytes: 11, sha256: VALID_SHA256 },
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux', sizeBytes: 4, sha256: VALID_SHA256 },
        { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_GLIBC217, filename: 'imcodes-node-linux-glibc217', sizeBytes: 11, sha256: VALID_SHA256 },
        { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux-arm64', sizeBytes: 4, sha256: VALID_SHA256 },
        { os: 'linux', arch: 'armv7', abiProfile: CONTROLLED_NODE_ABI_EDGE, filename: 'imcodes-edge-linux-armv7', sizeBytes: 4, sha256: VALID_SHA256 },
      ],
    });
    const availability = await listAvailableExecutables();
    const targets = selectPreferredControlledNodeDownloadTargets(availability);
    expect(targets).toEqual([
      { os: 'mac', arch: 'universal', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      { os: 'linux', arch: 'armv7', abiProfile: CONTROLLED_NODE_ABI_EDGE },
    ]);

    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-mac-edge',
      ticketId: 'tid-m',
      os: 'mac',
      arch: 'universal',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-macos',
      sizeBytes: 4,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-linux-edge',
      ticketId: 'tid-l',
      os: 'linux',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux',
      sizeBytes: 4,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
    });
    await mintControlledNodeExecutableTicket(targets[0]!, TEST_DESK_ID);
    await mintControlledNodeExecutableTicket(targets[1]!, TEST_DESK_ID);
    expect(JSON.parse((apiFetch.mock.calls[1]?.[1] as { body: string }).body)[CONTROLLED_NODE_ABI_PROFILE_FIELD])
      .toBe(CONTROLLED_NODE_ABI_EDGE);
    expect(JSON.parse((apiFetch.mock.calls[2]?.[1] as { body: string }).body)[CONTROLLED_NODE_ABI_PROFILE_FIELD])
      .toBe(CONTROLLED_NODE_ABI_EDGE);
  });

  it('forwards withRemoteDesktop only for linux x64 when requested and omits it by default', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-headless',
      ticketId: 'tid-h',
      os: 'linux',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux',
      sizeBytes: 3_700_000,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
      delivery: 'install_command',
      installCommand: 'curl -fsSL https://example.test/i/HEADLESS | sudo sh',
      installCode: 'HEADLESS',
    });
    await mintControlledNodeInstallCommand({ os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE });
    const headlessReq = JSON.parse((apiFetch.mock.calls[0]?.[1] as { body: string }).body) as Record<string, unknown>;
    expect('withRemoteDesktop' in headlessReq).toBe(false);

    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-rd',
      ticketId: 'tid-rd',
      os: 'linux',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux',
      sizeBytes: 3_700_000,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
      delivery: 'install_command',
      installCommand: 'curl -fsSL https://example.test/i/WITHRD01 | sudo sh',
      installCode: 'WITHRD01',
      withRemoteDesktop: true,
    });
    const rdTicket = await mintControlledNodeExecutableTicket(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      undefined,
      'install_command',
      undefined,
      { withRemoteDesktop: true },
    );
    const rdReq = JSON.parse((apiFetch.mock.calls[1]?.[1] as { body: string }).body) as Record<string, unknown>;
    expect(rdReq.withRemoteDesktop).toBe(true);
    expect(rdTicket.withRemoteDesktop).toBe(true);

    // Non-x64 linux or win never sends withRemoteDesktop even if passed.
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-arm',
      ticketId: 'tid-a',
      os: 'linux',
      arch: 'arm64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux-arm64',
      sizeBytes: 3_500_000,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
      delivery: 'install_command',
      installCommand: 'curl -fsSL https://example.test/i/ARM64001 | sudo sh',
      installCode: 'ARM64001',
    });
    await mintControlledNodeInstallCommand(
      { os: 'linux', arch: 'arm64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      undefined,
      undefined,
      { withRemoteDesktop: true },
    );
    const armReq = JSON.parse((apiFetch.mock.calls[2]?.[1] as { body: string }).body) as Record<string, unknown>;
    expect('withRemoteDesktop' in armReq).toBe(false);
  });

  it('forwards withRemoteDesktop for Linux x64 download, remote link, list, and revoke without leaking to headless', async () => {
    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-link-rd',
      ticketId: 'tid-link-rd',
      os: 'linux',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux-desktop',
      sizeBytes: 24_000_000,
      sha256: VALID_SHA256,
      expiresAt: null,
      ownerUserId: 'user-rock',
      delivery: 'remote_link',
      withRemoteDesktop: true,
    });
    const link = await mintControlledNodeRemoteInstallLink(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      undefined,
      'team-rd',
      { withRemoteDesktop: true },
    );
    expect(link.ticketId).toBe('tid-link-rd');
    expect(JSON.parse((apiFetch.mock.calls[0]?.[1] as { body: string }).body)).toMatchObject({
      os: 'linux',
      arch: 'x64',
      delivery: 'remote_link',
      teamId: 'team-rd',
      withRemoteDesktop: true,
    });

    apiFetch.mockResolvedValueOnce({
      links: [
        {
          ticketId: 'tid-link-headless',
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          withRemoteDesktop: false,
          hostServerId: null,
          targetTeamId: null,
          teamName: null,
          teamStatus: 'ungrouped',
          createdAt: 1,
        },
        {
          ticketId: 'tid-link-rd',
          os: 'linux',
          arch: 'x64',
          abiProfile: CONTROLLED_NODE_ABI_EDGE,
          withRemoteDesktop: true,
          hostServerId: null,
          targetTeamId: 'team-rd',
          teamName: 'RD Team',
          teamStatus: 'active',
          createdAt: 2,
        },
      ],
    });
    const listed = await listControlledNodeRemoteInstallLinks();
    expect(listed.map((item) => [item.ticketId, item.withRemoteDesktop])).toEqual([
      ['tid-link-headless', false],
      ['tid-link-rd', true],
    ]);

    apiFetch.mockResolvedValueOnce({ revoked: true });
    expect(await revokeControlledNodeRemoteInstallLink(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      undefined,
      'team-rd',
      undefined,
      { withRemoteDesktop: true },
    )).toBe(true);
    expect(JSON.parse((apiFetch.mock.calls[2]?.[1] as { body: string }).body)).toMatchObject({
      os: 'linux',
      arch: 'x64',
      delivery: 'remote_link',
      teamId: 'team-rd',
      withRemoteDesktop: true,
    });

    apiFetch.mockResolvedValueOnce({
      version: 2,
      ticket: 't-browser-rd',
      ticketId: 'tid-browser-rd',
      os: 'linux',
      arch: 'x64',
      abiProfile: CONTROLLED_NODE_ABI_EDGE,
      filename: 'imcodes-edge-linux-desktop',
      sizeBytes: 24_000_000,
      sha256: VALID_SHA256,
      expiresAt: Date.now() + 60_000,
      ownerUserId: 'user-rock',
      withRemoteDesktop: true,
    });
    const fakeWin = { closed: false, location: { href: '' }, close: vi.fn() } as unknown as Window;
    const dlTicket = await downloadControlledNodeExecutable(
      { os: 'linux', arch: 'x64', abiProfile: CONTROLLED_NODE_ABI_EDGE },
      '',
      { desktopWindow: fakeWin, withRemoteDesktop: true },
    );
    expect(dlTicket.filename).toBe('imcodes-edge-linux-desktop');
    expect(JSON.parse((apiFetch.mock.calls[3]?.[1] as { body: string }).body)).toMatchObject({
      os: 'linux',
      arch: 'x64',
      withRemoteDesktop: true,
    });
  });
});
