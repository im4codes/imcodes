import { describe, it, expect, vi } from 'vitest';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import { MachineControlPlaneError } from '../../src/daemon/machine-exec-client.js';
import {
  listMachineGroups as clientListMachineGroups,
  renameControlledMachine as clientRenameControlledMachine,
  setControlledMachineRemark as clientSetControlledMachineRemark,
  setMachineGroupMembership as clientSetMachineGroupMembership,
} from '../../src/daemon/controlled-node-manage-client.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../shared/remote-desktop.js';
import { REMOTE_DESKTOP_SESSION_CAPABILITY } from '../../shared/remote-desktop-platform.js';
import { KVM_CAPABILITY } from '../../shared/kvm.js';
import { CONTROLLED_NODE_ID_MIN, CONTROLLED_NODE_ID_MAX } from '../../shared/controlled-node-identity.js';

const creds = { serverUrl: 'https://relay.example', serverId: 's1', token: 't1' };
type ClientMachine = { serverId: string; nodeId: string; name: string; refName: string; displayName: string; os?: string; online: boolean; nodeRole: 'controlled'; execEnabled: boolean };
const m = (over: Partial<ClientMachine> & { teamIds?: string[]; teamNames?: string[] }): ClientMachine & { teamIds?: string[]; teamNames?: string[] } => ({ serverId: 'x', nodeId: CONTROLLED_NODE_ID_MIN, name: 'x', refName: 'x', displayName: 'X', online: true, nodeRole: 'controlled', execEnabled: true, ...over });

describe('daemon machine tool deps — fail-closed resolution (10.12 / 10.11)', () => {
  it('loads and forwards the active shared-turn authority once for exec and computer use', async () => {
    const loadAuthority = vi.fn(async () => 'signed-shared-turn');
    const list = vi.fn(async () => [m({ serverId: 'target' })]);
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const computerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: loadAuthority,
      listMachines: list,
      execRemote: exec,
      computerUseCall: computerUse as never,
    });
    await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'whoami' });
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
    expect(loadAuthority).toHaveBeenCalledTimes(1);
    await deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' });
    expect(computerUse).toHaveBeenCalledWith(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
    expect(loadAuthority).toHaveBeenCalledTimes(2);
  });

  it('applies the same active shared-turn authority to discovery and both file capability families', async () => {
    const list = vi.fn(async () => [m({ serverId: 'target' })]);
    const sendFile = vi.fn(async () => ({ size: 1, attachmentId: 'a'.repeat(32), transport: 'relay' as const }));
    const fetchFile = vi.fn(async (input: { destinationPath: string }) => ({
      size: 1, attachmentId: 'b'.repeat(32), transport: 'relay' as const, destinationPath: input.destinationPath,
    }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'signed-shared-turn',
      listMachines: list,
      sendFileToMachine: sendFile as never,
      fetchFileFromMachine: fetchFile as never,
    });

    await deps.listMachines({ includeOffline: true });
    await deps.sendFileToMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a' });
    await deps.fetchFileFromMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: 'C:\\a', destinationPath: '/tmp/a' });

    expect(list).toHaveBeenCalledTimes(3);
    for (const call of list.mock.calls) {
      expect(call[0]).toEqual(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
    }
    expect(sendFile).toHaveBeenCalledWith(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
    expect(fetchFile).toHaveBeenCalledWith(expect.objectContaining({ sharedMachineAuthority: 'signed-shared-turn' }));
  });

  it('never dispatches if active shared-turn authority cannot be proved', async () => {
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => { throw new Error('shared_machine_authority_unavailable'); },
      listMachines: async () => [m({ serverId: 'target' })],
      execRemote: exec,
    });
    await expect(deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'must-not-run' }))
      .rejects.toThrow('shared_machine_authority_unavailable');
    expect(exec).not.toHaveBeenCalled();
  });

  it.each(['local', 'localhost', 'self', 'this', creds.serverId])(
    'loads required shared authority before local Computer Use for %s',
    async (machine) => {
      const localComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
      const listMachines = vi.fn(async () => [m({ serverId: 'target' })]);
      const deps = createDaemonMachineToolDeps({
        loadCredential: async () => creds,
        loadSharedMachineAuthority: async () => { throw new Error('shared_machine_authority_unavailable'); },
        listMachines,
        localComputerUseCall: localComputerUse as never,
      });

      await expect(deps.computerUseCall?.({ machine, tool: 'list_apps' }))
        .rejects.toThrow('shared_machine_authority_unavailable');
      expect(listMachines).not.toHaveBeenCalled();
      expect(localComputerUse).not.toHaveBeenCalled();
    },
  );

  it('snapshots the exact fail-closed result when the required authority loader throws', async () => {
    const localComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => { throw new Error('shared_machine_authority_unavailable'); },
      localComputerUseCall: localComputerUse as never,
    });

    let rejection: unknown;
    try {
      await deps.computerUseCall?.({ machine: 'local', tool: 'list_apps' });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toMatchInlineSnapshot('[Error: shared_machine_authority_unavailable]');
    expect(localComputerUse).not.toHaveBeenCalled();
  });

  it('does not mistake valid turn authority or an unrelated node share for permission to the owner local backend', async () => {
    const order: string[] = [];
    const listMachines = vi.fn(async (input: { sharedMachineAuthority?: string }) => {
      order.push(`revalidate:${input.sharedMachineAuthority ?? 'owner'}`);
      return [m({ serverId: 'target' })];
    });
    const localComputerUse = vi.fn(async () => {
      order.push('local-dispatch');
      return { outcome: 'completed' as const };
    });
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'signed-shared-turn',
      listMachines: listMachines as never,
      localComputerUseCall: localComputerUse as never,
    });

    await expect(deps.computerUseCall?.({ machine: 'local', tool: 'list_apps' }))
      .resolves.toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND });
    expect(order).toEqual(['revalidate:signed-shared-turn']);
    expect(localComputerUse).not.toHaveBeenCalled();
    expect(listMachines).toHaveBeenCalledWith(expect.objectContaining({
      sourceServerId: creds.serverId,
      sourceToken: creds.token,
      sharedMachineAuthority: 'signed-shared-turn',
      includeOffline: true,
    }));
  });

  it.each(['local', 'localhost', 'self', 'this', ' LOCAL ', 'LocalHost', creds.serverId])('a participant alias %s never borrows the owner local backend', async (machine) => {
    const local = vi.fn(async () => ({ outcome: 'completed' as const }));
    const remote = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({ loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'participant', listMachines: async () => [m({ serverId: 'unrelated-shared-node' })],
      localComputerUseCall: local as never, computerUseCall: remote as never });
    expect(await deps.computerUseCall?.({ machine, tool: 'click', arguments: { x: 1, y: 2 } }))
      .toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND });
    expect(local).not.toHaveBeenCalled(); expect(remote).not.toHaveBeenCalled();
  });

  it('denies a stale delegated turn before local Computer Use when live revalidation rejects it', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const localComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'stale-shared-turn',
      listMachines: async () => { throw new MachineControlPlaneError('http_status', 'machines API returned http_403'); },
      localComputerUseCall: localComputerUse as never,
    });

    await expect(deps.computerUseCall?.({ machine: 'self', tool: 'get_app_state' }))
      .resolves.toMatchInlineSnapshot(`
        {
          "error": "machine control plane: http_status (possible transient interruption — HTTP 403 / scoped authorization denial without a specific turn-invalidation code (may reflect an invalidated turn grant from a Server restart or a scoped credential/permission rule; do NOT assume controlled-node downtime — retry on a new turn or verify permissions))",
          "outcome": "not_dispatched",
          "reason": "control_plane_unavailable",
        }
      `);
    expect(localComputerUse).not.toHaveBeenCalled();
  });

  it('unbound daemon: exec → FEATURE_DISABLED, list throws an unbound-kind control-plane error (not an empty list)', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const deps = createDaemonMachineToolDeps({ loadCredential: async () => null });
    expect(await deps.execRemote({ machine: 'a', command: 'x' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await deps.computerUseCall?.({ machine: 'a', tool: 'list_apps' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    await expect(deps.listMachines({})).rejects.toMatchObject({ name: 'MachineControlPlaneError', kind: 'unbound' });
    void MachineControlPlaneError;
  });

  it('maps client machines to canonical nodeId-keyed summaries', async () => {
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srvA', refName: 'mac-a1b2', displayName: 'My Mac', os: 'darwin' })],
      execRemote: async () => ({ outcome: 'completed' }),
    });
    expect(await deps.listMachines({ includeOffline: true })).toEqual([{ name: CONTROLLED_NODE_ID_MIN, displayName: 'My Mac', os: 'darwin', online: true, execEnabled: true, role: 'controlled' }]);
  });

  it('resolves canonical nodeId directly and never falls back to a colliding legacy alias', async () => {
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [
        m({ serverId: 'canonical', nodeId: CONTROLLED_NODE_ID_MIN, refName: 'legacy-canonical' }),
        m({ serverId: 'legacy-collision', nodeId: CONTROLLED_NODE_ID_MAX, refName: CONTROLLED_NODE_ID_MIN }),
      ],
      execRemote: exec,
    });
    await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'x' });
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'canonical' }));
  });

  it('matches a post-migration node by canonical nodeId while its empty alias never resolves', async () => {
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [
        m({ serverId: 'post-migration', nodeId: CONTROLLED_NODE_ID_MIN, refName: '' }),
        m({ serverId: 'legacy', nodeId: CONTROLLED_NODE_ID_MAX, refName: 'legacy-node' }),
      ],
      execRemote: exec,
    });

    expect(await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'canonical' }))
      .toMatchObject({ outcome: 'completed' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'post-migration' }));
    expect(await deps.execRemote({ machine: '', command: 'must-not-dispatch' }))
      .toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND });
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('a control-plane failure during exec name-resolution surfaces as control_plane_unavailable, NOT machine_not_found', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => { throw new MachineControlPlaneError('http_status', 'machines API returned http_503'); },
      execRemote: exec,
    });
    expect(await deps.execRemote({ machine: 'anything', command: 'x' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE });
    expect(exec).not.toHaveBeenCalled();
  });

  it('a control-plane failure during computer-use name-resolution surfaces as control_plane_unavailable', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const computerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => { throw new MachineControlPlaneError('http_status', 'machines API returned http_503'); },
      execRemote: async () => ({ outcome: 'completed' }),
      computerUseCall: computerUse as never,
    });
    expect(await deps.computerUseCall?.({ machine: 'anything', tool: 'list_apps' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE });
    expect(computerUse).not.toHaveBeenCalled();
  });

  it('unknown ref_name → machine_not_found (never a silent retarget)', async () => {
    const deps = createDaemonMachineToolDeps({ loadCredential: async () => creds, listMachines: async () => [m({ refName: 'other' })], execRemote: async () => ({ outcome: 'completed' }) });
    expect(await deps.execRemote({ machine: 'missing', command: 'x' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND });
  });

  it('duplicate ref_name → machine_ambiguous', async () => {
    const deps = createDaemonMachineToolDeps({ loadCredential: async () => creds, listMachines: async () => [m({ serverId: 'a', refName: 'dup' }), m({ serverId: 'b', refName: 'dup' })], execRemote: async () => ({ outcome: 'completed' }) });
    expect(await deps.execRemote({ machine: 'dup', command: 'x' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.MACHINE_AMBIGUOUS });
  });

  it('exec-disabled target → exec_disabled (before dispatch)', async () => {
    const exec = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({ loadCredential: async () => creds, listMachines: async () => [m({ refName: 'off', execEnabled: false })], execRemote: exec });
    expect(await deps.execRemote({ machine: 'off', command: 'x' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
    expect(exec).not.toHaveBeenCalled();
  });

  it('computer-use resolves ref_name → serverId and forwards to the client, preserving the outcome', async () => {
    const resourceOwner = {
      sessionName: 'deck_alpha_w1', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-1',
    };
    const computerUse = vi.fn(async (opts: { targetServerId: string; tool: string }) => ({
      outcome: 'completed' as const,
      result: {
        correlationId: 'cu-12345678',
        ok: true,
        tool: opts.tool,
        content: [{ type: 'text' as const, text: `ran:${opts.tool}@${opts.targetServerId}` }],
        durationMs: 9,
      },
    }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-win', refName: 'win-1' })],
      execRemote: async () => ({ outcome: 'completed' }),
      computerUseCall: computerUse as never,
      resourceOwner,
    });
    const r = await deps.computerUseCall?.({
      machine: 'win-1',
      tool: 'get_app_state',
      arguments: { app: 'msedge' },
      timeoutMs: 3000,
    });
    expect(computerUse).toHaveBeenCalledWith(expect.objectContaining({
      targetServerId: 'srv-win',
      tool: 'get_app_state',
      arguments: { app: 'msedge' },
      timeoutMs: 3000,
      sourceServerId: 's1',
      resourceOwner,
    }));
    expect(r).toMatchObject({ outcome: 'completed', result: { ok: true, content: [{ text: 'ran:get_app_state@srv-win' }] } });
  });

  it('group-shared read-only computer use remains available when execute is not granted', async () => {
    const computerUse = vi.fn(async (opts: { targetServerId: string; tool: string }) => ({
      outcome: 'completed' as const,
      result: {
        correlationId: 'cu-group-12345678', ok: true, tool: opts.tool,
        content: [{ type: 'text' as const, text: 'ok' }], durationMs: 1,
      },
    }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ refName: 'group-only', execEnabled: false })],
      computerUseCall: computerUse as never,
    });
    await expect(deps.computerUseCall?.({ machine: 'group-only', tool: 'list_apps' }))
      .resolves.toMatchObject({ outcome: 'completed' });
    expect(computerUse).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'x', tool: 'list_apps' }));
    await expect(deps.computerUseCall?.({ machine: 'group-only', tool: 'click', arguments: { x: 1, y: 1 } }))
      .resolves.toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.EXEC_DISABLED });
  });


  it('computer-use local target runs on the imcodes daemon host even when unbound', async () => {
    const resourceOwner = {
      sessionName: 'deck_alpha_w1', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-1',
    };
    const localComputerUse = vi.fn(async ({ tool }: { tool: string }) => ({
      outcome: 'completed' as const,
      result: {
        correlationId: 'local-cu-12345678',
        ok: true,
        tool,
        content: [{ type: 'text' as const, text: `local:${tool}` }],
        durationMs: 4,
      },
    }));
    const remoteComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => null,
      computerUseCall: remoteComputerUse as never,
      localComputerUseCall: localComputerUse as never,
      resourceOwner,
    });
    const r = await deps.computerUseCall?.({ machine: 'local', tool: 'list_apps' });
    expect(localComputerUse).toHaveBeenCalledWith(expect.objectContaining({ tool: 'list_apps', resourceOwner }));
    expect(remoteComputerUse).not.toHaveBeenCalled();
    expect(r).toMatchObject({ outcome: 'completed', result: { content: [{ text: 'local:list_apps' }] } });
  });

  it('computer-use local aliases include the daemon serverId and do not resolve through remote machines', async () => {
    const localComputerUse = vi.fn(async ({ tool, arguments: args }: { tool: string; arguments?: Record<string, unknown> }) => ({
      outcome: 'completed' as const,
      result: {
        correlationId: 'local-cu-abcdefgh',
        ok: true,
        tool,
        content: [{ type: 'text' as const, text: `local:${String(args?.app ?? '')}` }],
        durationMs: 5,
      },
    }));
    const listMachines = vi.fn(async () => [m({ serverId: 'remote', refName: 'remote' })]);
    const remoteComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines,
      execRemote: async () => ({ outcome: 'completed' }),
      computerUseCall: remoteComputerUse as never,
      localComputerUseCall: localComputerUse as never,
    });
    const r = await deps.computerUseCall?.({ machine: creds.serverId, tool: 'get_app_state', arguments: { app: 'chrome' } });
    expect(localComputerUse).toHaveBeenCalledWith(expect.objectContaining({ tool: 'get_app_state', arguments: { app: 'chrome' } }));
    expect(listMachines).not.toHaveBeenCalled();
    expect(remoteComputerUse).not.toHaveBeenCalled();
    expect(r).toMatchObject({ outcome: 'completed', result: { content: [{ text: 'local:chrome' }] } });
  });

  it('DB-heartbeat offline is advisory; the authoritative exec route decides live availability', async () => {
    const exec = vi.fn(async () => ({ outcome: 'not_dispatched' as const, reason: MCP_ERROR_REASONS.EXEC_OFFLINE, error: 'target socket is offline' }));
    const deps = createDaemonMachineToolDeps({ loadCredential: async () => creds, listMachines: async () => [m({ refName: 'sleepy', online: false })], execRemote: exec });
    expect(await deps.execRemote({ machine: 'sleepy', command: 'x' })).toMatchObject({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.EXEC_OFFLINE });
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'x', command: 'x' }));
  });

  it('resolves ref_name → serverId and forwards to the client, preserving the outcome', async () => {
    const exec = vi.fn(async (opts: { targetServerId: string; command: string }) => ({ outcome: 'completed' as const, ok: true, exitCode: 0, stdout: `ran:${opts.command}@${opts.targetServerId}` }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-win', refName: 'win-1' })],
      execRemote: exec as never,
    });
    const r = await deps.execRemote({ machine: 'win-1', command: 'whoami', shell: 'powershell', timeoutMs: 3000 });
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'srv-win', command: 'whoami', shell: 'powershell', timeoutMs: 3000, sourceServerId: 's1' }));
    expect(r).toMatchObject({ outcome: 'completed', ok: true, stdout: 'ran:whoami@srv-win' });
  });

  it('resolves file-transfer targets fail-closed and forwards explicit paths', async () => {
    const sendFile = vi.fn(async () => ({ size: 5, attachmentId: 'a'.repeat(32), transport: 'direct' as const, remotePath: '/staging/a.txt' }));
    const fetchFile = vi.fn(async (input: { destinationPath: string }) => ({ size: 7, attachmentId: 'b'.repeat(32), transport: 'relay' as const, destinationPath: input.destinationPath }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [
        m({ serverId: 'srv-win', refName: 'win-1' }),
        m({ serverId: 'srv-offline', refName: 'offline', online: false }),
      ],
      sendFileToMachine: sendFile as never,
      fetchFileFromMachine: fetchFile as never,
    });

    expect(await deps.sendFileToMachine?.({ machine: 'missing', sourcePath: '/tmp/a' })).toMatchObject({ ok: false, reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND });
    expect(await deps.fetchFileFromMachine?.({ machine: 'offline', sourcePath: 'C:\\a', destinationPath: '/tmp/offline-a' })).toMatchObject({ ok: true, destinationPath: '/tmp/offline-a' });
    expect(sendFile).not.toHaveBeenCalled();
    expect(fetchFile).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'srv-offline', destinationPath: '/tmp/offline-a' }));

    expect(await deps.sendFileToMachine?.({ machine: 'win-1', sourcePath: '/tmp/a' })).toMatchObject({ ok: true, remotePath: '/staging/a.txt', transport: 'direct' });
    expect(sendFile).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'srv-win', sourcePath: '/tmp/a', sourceServerId: 's1' }));
    expect(await deps.fetchFileFromMachine?.({ machine: 'win-1', sourcePath: 'C:\\a', destinationPath: '/tmp/a', overwrite: true })).toMatchObject({ ok: true, destinationPath: '/tmp/a' });
    expect(fetchFile).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'srv-win', sourcePath: 'C:\\a', destinationPath: '/tmp/a', overwrite: true }));
  });

  it('maps the authoritative file route offline response after advisory presence allowed dispatch', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const sendFile = vi.fn(async () => { throw new MachineControlPlaneError('http_status', 'daemon_offline'); });
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-stale', refName: 'stale', online: false })],
      sendFileToMachine: sendFile as never,
    });

    expect(await deps.sendFileToMachine?.({ machine: 'stale', sourcePath: '/tmp/a' })).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.EXEC_OFFLINE,
    });
    expect(sendFile).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'srv-stale' }));
  });

  it('allows Owner local computer_use_call even when an ownerMachineAuthority JWT is active, while refusing participant turns', async () => {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const ownerPayload = Buffer.from(JSON.stringify({ type: 'owner-session-machine-authority', sub: 'owner-1' })).toString('base64url');
    const ownerJwt = `${header}.${ownerPayload}.sig`;

    const localComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const listMachines = vi.fn(async () => []);
    const ownerDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => ownerJwt,
      participantTurnRequired: async () => false,
      listMachines,
      localComputerUseCall: localComputerUse as never,
    });

    await expect(ownerDeps.computerUseCall?.({ machine: 'local', tool: 'list_apps' })).resolves.toMatchObject({ outcome: 'completed' });
    expect(localComputerUse).toHaveBeenCalledTimes(1);
    expect(listMachines).not.toHaveBeenCalled();

    const partPayload = Buffer.from(JSON.stringify({ type: 'shared-session-machine-authority', sub: 'part-1' })).toString('base64url');
    const partJwt = `${header}.${partPayload}.sig`;
    const partDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => partJwt,
      participantTurnRequired: async () => true,
      listMachines,
      localComputerUseCall: localComputerUse as never,
    });

    await expect(partDeps.computerUseCall?.({ machine: 'local', tool: 'list_apps' })).resolves.toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.MACHINE_NOT_FOUND,
    });
    expect(localComputerUse).toHaveBeenCalledTimes(1);
    expect(listMachines).toHaveBeenCalledTimes(1);
  });

  it('distinguishes confirmed turn_authority_invalidated vs generic scoped_auth vs permission_denied/target_forbidden and post-dispatch file verification', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'trg_turn_tok',
      listMachines: async () => [m({ serverId: 'srv-1', refName: 'win-1' })],
      execRemote: async ({ command }) => (
        command === 'perm-denied'
          ? { outcome: 'not_dispatched', reason: 'target_forbidden', httpStatus: 403 }
          : command === 'confirmed-restart'
            ? { outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403, authorityInvalidated: true }
            : { outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403 }
      ),
      computerUseCall: async ({ tool }) => (
        tool === 'click'
          ? { outcome: 'not_dispatched', reason: 'exec_disabled', httpStatus: 403 }
          : tool === 'browser_snapshot'
            ? { outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403, authorityInvalidated: true }
            : { outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403 }
      ),
      sendFileToMachine: async () => {
        throw new MachineControlPlaneError(
          'http_status',
          'direct upload rejected; relay upload rejected: turn_authority_invalidated',
          { status: 403, serverError: 'turn_authority_invalidated', serverReason: 'turn_authority_invalidated' },
        );
      },
      fetchFileFromMachine: async ({ sourcePath }) => {
        if (sourcePath === '/tmp/bare403') {
          throw new MachineControlPlaneError(
            'http_status',
            'machines file transfer failed (http_403)',
            { status: 403, serverError: 'forbidden' },
          );
        }
        throw new MachineControlPlaneError(
          'http_status',
          'direct fetch rejected; relay file handle rejected: target_forbidden',
          { status: 403, serverError: 'target_forbidden' },
        );
      },
      openPortForward: async ({ targetPort }) => (
        targetPort === 8081
          ? { ok: false, reason: 'scoped_auth', error: 'failed to open port forward: turn_authority_invalidated (HTTP 403)', httpStatus: 403, authorityInvalidated: true }
          : { ok: false, reason: 'scoped_auth', error: 'failed to open port forward: scoped_auth (HTTP 403)', httpStatus: 403 }
      ),
      listPortForwards: async () => ({ ok: false, reason: 'target_forbidden', error: 'failed to list port forwards: target_forbidden (HTTP 403)', httpStatus: 403 }),
    });

    const execGeneric = await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'whoami' });
    expect(execGeneric).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringMatching(/possible transient interruption.*Server restart/),
    });
    expect(execGeneric.error).not.toContain('NOT a permanent permission block');

    const execConfirmed = await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'confirmed-restart' });
    expect(execConfirmed).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringContaining('NOT a controlled-node outage or permanent permission block'),
    });

    const execForbidden = await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'perm-denied' });
    expect(execForbidden).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: expect.stringMatching(/^machine dispatch refused: target_forbidden .*waiting will not help/),
    });

    const cuGeneric = await deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' });
    expect(cuGeneric).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringMatching(/possible transient interruption.*Server restart/),
    });
    expect(cuGeneric?.error).not.toContain('NOT a permanent permission block');

    const cuConfirmed = await deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'browser_snapshot' });
    expect(cuConfirmed).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringContaining('NOT a controlled-node outage or permanent permission block'),
    });

    const cuDisabled = await deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'click', arguments: { x: 1, y: 1 } });
    expect(cuDisabled).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.EXEC_DISABLED,
      error: expect.stringMatching(/^machine dispatch refused: exec_disabled .*waiting will not help.*enable exec/),
    });

    const sendRestart = await deps.sendFileToMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a' });
    expect(sendRestart).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringMatching(/NOT a controlled-node outage or permanent permission block.*verify remote state before repeating/),
    });

    const fetchBare403 = await deps.fetchFileFromMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/bare403', destinationPath: '/tmp/b' });
    expect(fetchBare403).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: expect.stringMatching(/possible transient interruption.*verify remote state before repeating/),
    });
    expect(fetchBare403?.error).not.toContain('NOT a permanent permission block');

    const fetchForbidden = await deps.fetchFileFromMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a', destinationPath: '/tmp/b' });
    expect(fetchForbidden).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: expect.stringMatching(/^direct fetch rejected; relay file handle rejected: target_forbidden .*waiting will not help/),
    });

    const pfGeneric = await deps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 80 });
    expect(pfGeneric).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringMatching(/possible transient interruption.*Server restart/),
    });
    expect(pfGeneric?.error).not.toContain('NOT a permanent permission block');

    const pfConfirmed = await deps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 8081 });
    expect(pfConfirmed).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringContaining('NOT a controlled-node outage or permanent permission block'),
    });

    const pfForbidden = await deps.portForwardList?.({});
    expect(pfForbidden).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: expect.stringMatching(/^\[target_forbidden\] failed to list port forwards: target_forbidden \(HTTP 403\) .*waiting will not help/),
    });
  });

  it('auto-retries ONCE on 403 turn_authority_invalidated when loadSharedMachineAuthority yields a distinct newer token across all pre-dispatch/read tools', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');

    let currentAuth: string | null = 'imta_g1';
    const invalidatedErr = () => new MachineControlPlaneError(
      'http_status',
      'machines API returned http_403 (turn_authority_invalidated)',
      { status: 403, serverReason: 'turn_authority_invalidated', authorityInvalidatedHeader: true },
    );

    const seenListTokens: Array<string | undefined> = [];
    const seenExecTokens: Array<string | undefined> = [];
    const seenSendTokens: Array<string | undefined> = [];
    const seenFetchTokens: Array<string | undefined> = [];
    const seenCuTokens: Array<string | undefined> = [];
    const seenPfOpenTokens: Array<string | undefined> = [];
    const seenPfListTokens: Array<string | undefined> = [];
    const seenPfCloseTokens: Array<string | undefined> = [];

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => currentAuth,
      listMachines: async ({ sharedMachineAuthority }) => {
        seenListTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g1') {
          currentAuth = 'imta_g2';
          throw invalidatedErr();
        }
        return [m({ serverId: 'srv-1', refName: 'win-1' })];
      },
      execRemote: async ({ sharedMachineAuthority }) => {
        seenExecTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g2') {
          currentAuth = 'imta_g3';
          return { outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403, authorityInvalidated: true };
        }
        return { outcome: 'completed', ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 };
      },
      sendFileToMachine: async ({ sharedMachineAuthority }) => {
        seenSendTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g3') {
          currentAuth = 'imta_g4';
          throw new MachineControlPlaneError('http_status', 'relay upload rejected: turn_authority_invalidated', {
            status: 403,
            serverReason: 'turn_authority_invalidated',
            authorityInvalidatedHeader: true,
          });
        }
        return { size: 5, attachmentId: 'a'.repeat(32), transport: 'relay' as const };
      },
      fetchFileFromMachine: async ({ sharedMachineAuthority, destinationPath }) => {
        seenFetchTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g4') {
          currentAuth = 'imta_g5';
          throw new MachineControlPlaneError('http_status', 'relay file handle rejected: turn_authority_invalidated', {
            status: 403,
            serverReason: 'turn_authority_invalidated',
            authorityInvalidatedHeader: true,
          });
        }
        return { size: 5, attachmentId: 'b'.repeat(32), transport: 'relay' as const, destinationPath };
      },
      computerUseCall: async ({ sharedMachineAuthority }) => {
        seenCuTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g5') {
          currentAuth = 'imta_g6';
          return { outcome: 'not_dispatched', reason: 'scoped_auth', httpStatus: 403, authorityInvalidated: true };
        }
        return { outcome: 'completed', result: { ok: true } as never };
      },
      openPortForward: async ({ sharedMachineAuthority }) => {
        seenPfOpenTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g6') {
          currentAuth = 'imta_g7';
          return { ok: false, reason: 'scoped_auth', error: 'failed: turn_authority_invalidated (HTTP 403)', httpStatus: 403, authorityInvalidated: true };
        }
        return { ok: true, tunnel: { tunnelId: 'tun_1' } as never };
      },
      listPortForwards: async ({ sharedMachineAuthority }) => {
        seenPfListTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g7') {
          currentAuth = 'imta_g8';
          return { ok: false, reason: 'scoped_auth', error: 'failed: turn_authority_invalidated (HTTP 403)', httpStatus: 403, authorityInvalidated: true };
        }
        return { ok: true, tunnels: [] };
      },
      closePortForward: async ({ sharedMachineAuthority }) => {
        seenPfCloseTokens.push(sharedMachineAuthority);
        if (sharedMachineAuthority === 'imta_g8') {
          currentAuth = 'imta_g9';
          return { ok: false, reason: 'scoped_auth', error: 'failed: turn_authority_invalidated (HTTP 403)', httpStatus: 403, authorityInvalidated: true };
        }
        return { ok: true, closedCount: 1, closedTunnelIds: ['tun_1'] };
      },
    });

    const listRes = await deps.listMachines({});
    expect(listRes).toHaveLength(1);
    expect(seenListTokens).toEqual(['imta_g1', 'imta_g2']);

    const execRes = await deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' });
    expect(execRes).toMatchObject({ outcome: 'completed', stdout: 'ok' });
    expect(seenExecTokens).toEqual(['imta_g2', 'imta_g3']);

    const sendRes = await deps.sendFileToMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a' });
    expect(sendRes).toMatchObject({ ok: true, transport: 'relay' });
    expect(seenSendTokens).toEqual(['imta_g3', 'imta_g4']);

    const fetchRes = await deps.fetchFileFromMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a', destinationPath: '/tmp/b' });
    expect(fetchRes).toMatchObject({ ok: true, transport: 'relay' });
    expect(seenFetchTokens).toEqual(['imta_g4', 'imta_g5']);

    const cuRes = await deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' });
    expect(cuRes).toMatchObject({ outcome: 'completed' });
    expect(seenCuTokens).toEqual(['imta_g5', 'imta_g6']);

    const pfOpenRes = await deps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 80 });
    expect(pfOpenRes).toMatchObject({ ok: true });
    expect(seenPfOpenTokens).toEqual(['imta_g6', 'imta_g7']);

    const pfListRes = await deps.portForwardList?.({});
    expect(pfListRes).toMatchObject({ ok: true, tunnels: [] });
    expect(seenPfListTokens).toEqual(['imta_g7', 'imta_g8']);

    const pfCloseRes = await deps.portForwardClose?.({ tunnelId: 'tun_1' });
    expect(pfCloseRes).toMatchObject({ ok: true, closedCount: 1 });
    expect(seenPfCloseTokens).toEqual(['imta_g8', 'imta_g9']);
  });

  it('never retries more than once, never retries with identical/null token, and NEVER retries dispatched_no_result or permanent ACL/exec_disabled failures', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');

    let seq = 0;
    const sameTokenExec = vi.fn(async () => ({ outcome: 'not_dispatched' as const, reason: 'scoped_auth' as const, httpStatus: 403, authorityInvalidated: true }));
    const depsSameToken = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'imta_same',
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: sameTokenExec,
    });
    const rSame = await depsSameToken.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' });
    expect(rSame.outcome).toBe('not_dispatched');
    expect(sameTokenExec).toHaveBeenCalledTimes(1);

    const execTwiceFail = vi.fn(async () => ({ outcome: 'not_dispatched' as const, reason: 'scoped_auth' as const, httpStatus: 403, authorityInvalidated: true }));
    const depsTwoChanges = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_v${++seq}`,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: execTwiceFail,
    });
    const rCap = await depsTwoChanges.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' });
    expect(rCap).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
    });
    expect(execTwiceFail).toHaveBeenCalledTimes(2);

    const execDispatched = vi.fn(async () => ({
      outcome: 'dispatched_no_result' as const,
      diagnostic: 'HTTP 403 (turn_authority_invalidated) (transient interruption)',
    }));
    const cuDispatched = vi.fn(async () => ({
      outcome: 'dispatched_no_result' as const,
      diagnostic: 'HTTP 403 (turn_authority_invalidated) (transient interruption)',
    }));
    const depsDispatched = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_new_${++seq}`,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: execDispatched,
      computerUseCall: cuDispatched as never,
    });
    expect((await depsDispatched.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'rm -rf' })).outcome).toBe('dispatched_no_result');
    expect((await depsDispatched.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'click' }))?.outcome).toBe('dispatched_no_result');
    expect(execDispatched).toHaveBeenCalledTimes(1);
    expect(cuDispatched).toHaveBeenCalledTimes(1);

    const listPerm = vi.fn(async () => {
      throw new MachineControlPlaneError('http_status', 'machines API returned http_403 (permission_denied)', {
        status: 403,
        serverReason: 'permission_denied',
      });
    });
    const depsPerm = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_perm_${++seq}`,
      listMachines: listPerm,
    });
    await expect(depsPerm.listMachines({})).rejects.toThrow();
    expect(listPerm).toHaveBeenCalledTimes(1);
  });

  it('clearly distinguishes waitable offline/transient errors vs non-waitable permission/disablement/shared-host denials across all 6 remote-control tool families', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const { computerUseCall: realComputerUseCall } = await import('../../src/daemon/computer-use-client.js');

    const offlineDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: async () => ({ outcome: 'not_dispatched', reason: 'target_unavailable' }),
      computerUseCall: async () => ({ outcome: 'not_dispatched', reason: 'target_unavailable' }),
      sendFileToMachine: async () => {
        throw new MachineControlPlaneError('http_status', 'daemon_offline', { status: 503, serverReason: 'daemon_offline' });
      },
      fetchFileFromMachine: async () => {
        throw new MachineControlPlaneError('transport', 'relay timeout');
      },
      openPortForward: async () => ({ ok: false, reason: 'node_offline', error: 'node offline', httpStatus: 503 }),
    });

    expect(await offlineDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' })).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.EXEC_OFFLINE,
      error: expect.stringContaining('controlled node is temporarily offline or reconnecting — wait briefly and retry'),
    });
    expect(await offlineDeps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' })).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.EXEC_OFFLINE,
      error: expect.stringContaining('controlled node is temporarily offline or reconnecting — wait briefly and retry'),
    });
    expect(await offlineDeps.sendFileToMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a' })).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.EXEC_OFFLINE,
      error: expect.stringContaining('wait briefly and retry'),
    });
    expect(await offlineDeps.fetchFileFromMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a', destinationPath: '/tmp/b' })).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: expect.stringContaining('temporary Server or network unavailability — wait briefly and retry'),
    });
    expect(await offlineDeps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 80 })).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.EXEC_OFFLINE,
      error: expect.stringContaining('controlled node is temporarily offline or reconnecting — wait briefly and retry'),
    });

    const deniedDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-1', execEnabled: false })],
      openPortForward: async () => ({
        ok: false,
        reason: 'target_forbidden',
        error: 'failed to open port forward: shared_host_daemon_authority_required (HTTP 403)',
        httpStatus: 403,
        diagnosticCode: 'shared_host_daemon_authority_required',
      }),
    });

    expect(await deniedDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' })).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.EXEC_DISABLED,
      error: expect.stringContaining('waiting will not help'),
    });
    expect(await deniedDeps.sendFileToMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a' })).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.EXEC_DISABLED,
      error: expect.stringContaining('waiting will not help'),
    });
    expect(await deniedDeps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'click' })).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.EXEC_DISABLED,
      error: expect.stringContaining('waiting will not help'),
    });
    expect(await deniedDeps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 80 })).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: expect.stringContaining('start a fresh normal user message/turn'),
    });

    // Non-envelope 5xx/429/transport on real computerUseCall preserves dispatched_no_result + diagnostic
    const cu502 = await realComputerUseCall({
      serverUrl: 'https://relay.example',
      sourceServerId: 's1',
      sourceToken: 't1',
      targetServerId: 'tgt',
      tool: 'list_apps',
      fetchImpl: (async () => new Response('Bad Gateway', { status: 502 })) as unknown as typeof fetch,
    });
    expect(cu502.outcome).toBe('dispatched_no_result');
    expect(cu502.diagnostic).toMatch(/HTTP 502.*wait briefly and retry.*verify remote state before repeating/);

    const cuTransport = await realComputerUseCall({
      serverUrl: 'https://relay.example',
      sourceServerId: 's1',
      sourceToken: 't1',
      targetServerId: 'tgt',
      tool: 'list_apps',
      fetchImpl: (async () => { throw new Error('ECONNREFUSED imta_secret999'); }) as unknown as typeof fetch,
    });
    expect(cuTransport.outcome).toBe('dispatched_no_result');
    expect(cuTransport.diagnostic).toContain('wait briefly and retry');
    expect(cuTransport.diagnostic).not.toContain('imta_secret999');
  });

  it('fails closed on non-403 or incomplete-status invalidation markers and distinguishes 429/401/503 envelope status from node offline', async () => {
    const { MachineControlPlaneError, execRemote: realExecRemote } = await import('../../src/daemon/machine-exec-client.js');
    const { computerUseCall: realComputerUseCall } = await import('../../src/daemon/computer-use-client.js');
    const { openPortForward: realOpenPortForward } = await import('../../src/daemon/port-forward-client.js');
    const { encodeMachineExecHttpEnvelope } = await import('../../shared/remote-exec.js');
    const { encodeComputerUseHttpEnvelope } = await import('../../shared/computer-use.js');

    let seq = 0;
    const execNoStatus = vi.fn(async () => ({ outcome: 'not_dispatched' as const, reason: 'scoped_auth' as const, authorityInvalidated: true }));
    const exec500 = vi.fn(async () => ({ outcome: 'not_dispatched' as const, reason: 'scoped_auth' as const, httpStatus: 500, authorityInvalidated: true }));
    const cu500 = vi.fn(async () => ({ outcome: 'not_dispatched' as const, reason: 'scoped_auth' as const, httpStatus: 500, authorityInvalidated: true }));
    const pf500 = vi.fn(async () => ({ ok: false as const, reason: 'scoped_auth' as const, error: 'turn_authority_invalidated', httpStatus: 500, authorityInvalidated: true }));
    const listNoStatus = vi.fn(async () => {
      throw new MachineControlPlaneError('http_status', 'turn_authority_invalidated', {
        serverReason: 'turn_authority_invalidated',
        authorityInvalidatedHeader: true,
      });
    });
    const file500 = vi.fn(async () => {
      throw new MachineControlPlaneError('http_status', 'turn_authority_invalidated', {
        status: 500,
        serverReason: 'turn_authority_invalidated',
        authorityInvalidatedHeader: true,
      });
    });

    const strictNoRetryDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_next_${++seq}`,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: exec500,
      computerUseCall: cu500 as never,
      openPortForward: pf500,
      sendFileToMachine: file500 as never,
      fetchFileFromMachine: file500 as never,
    });
    expect((await strictNoRetryDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' })).outcome).toBe('not_dispatched');
    expect((await strictNoRetryDeps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' }))?.outcome).toBe('not_dispatched');
    expect((await strictNoRetryDeps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 80 }))?.ok).toBe(false);
    expect((await strictNoRetryDeps.sendFileToMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a' }))?.ok).toBe(false);
    expect((await strictNoRetryDeps.fetchFileFromMachine?.({ machine: CONTROLLED_NODE_ID_MIN, sourcePath: '/tmp/a', destinationPath: '/tmp/b' }))?.ok).toBe(false);
    expect(exec500).toHaveBeenCalledTimes(1);
    expect(cu500).toHaveBeenCalledTimes(1);
    expect(pf500).toHaveBeenCalledTimes(1);
    expect(file500).toHaveBeenCalledTimes(2);

    const missingStatusDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_missing_${++seq}`,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: execNoStatus,
    });
    expect((await missingStatusDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' })).outcome).toBe('not_dispatched');
    expect(execNoStatus).toHaveBeenCalledTimes(1);

    const listMissingStatusDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_list_missing_${++seq}`,
      listMachines: listNoStatus,
    });
    await expect(listMissingStatusDeps.listMachines({})).rejects.toThrow();
    expect(listNoStatus).toHaveBeenCalledTimes(1);

    // Real envelope flows with Server HTTP status:
    // 1) HTTP 429 + wireReason target_unavailable -> RATE_LIMITED (NEVER controlled node offline)
    const rateLimitedDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: (opts) => realExecRemote({
        ...opts,
        fetchImpl: (async () => new Response(
          JSON.stringify(encodeMachineExecHttpEnvelope('not_dispatched', undefined, 'target_unavailable')),
          { status: 429 },
        )) as unknown as typeof fetch,
      }),
      computerUseCall: (opts) => realComputerUseCall({
        ...opts,
        fetchImpl: (async () => new Response(
          JSON.stringify(encodeComputerUseHttpEnvelope('not_dispatched', undefined, 'target_unavailable')),
          { status: 429 },
        )) as unknown as typeof fetch,
      }),
    });
    const exec429 = await rateLimitedDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' });
    expect(exec429).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.RATE_LIMITED,
      error: expect.stringMatching(/HTTP 429.*rate limited — wait briefly before retrying/),
    });
    expect(exec429.error).not.toContain('temporarily offline');

    const cu429 = await rateLimitedDeps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' });
    expect(cu429).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.RATE_LIMITED,
      error: expect.stringMatching(/HTTP 429.*rate limited — wait briefly before retrying/),
    });
    expect(cu429?.error).not.toContain('temporarily offline');

    // 2) HTTP 401 + wireReason scoped_auth -> credential denial (NEVER Server restart / turn invalidation), no retry even with forged header
    const exec401Calls = vi.fn(async () => new Response(
      JSON.stringify(encodeMachineExecHttpEnvelope('not_dispatched', undefined, 'scoped_auth')),
      { status: 401, headers: { 'x-imcodes-authority-denial': 'turn_authority_invalidated' } },
    ));
    const auth401Deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => `imta_401_${++seq}`,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: (opts) => realExecRemote({ ...opts, fetchImpl: exec401Calls as unknown as typeof fetch }),
    });
    const exec401 = await auth401Deps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' });
    expect(exec401).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringMatching(/HTTP 401.*waiting will not help/),
    });
    expect(exec401.error).not.toContain('Server restart');
    expect(exec401.error).not.toContain('transient interruption');
    expect(exec401Calls).toHaveBeenCalledTimes(1);

    // 3) HTTP 503 + wireReason target_unavailable on computerUseCall (e.g. Server DB write failure) -> Server transient error, NOT offline
    //    Contrast HTTP 200 + wireReason target_unavailable -> controlled node offline
    const server503Deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      computerUseCall: (opts) => realComputerUseCall({
        ...opts,
        fetchImpl: (async () => new Response(
          JSON.stringify(encodeComputerUseHttpEnvelope('not_dispatched', undefined, 'target_unavailable')),
          { status: 503 },
        )) as unknown as typeof fetch,
      }),
      openPortForward: (opts) => realOpenPortForward({
        ...opts,
        fetchImpl: (async () => new Response(
          JSON.stringify({ ok: false, reason: 'scoped_auth', error: 'unauthorized' }),
          { status: 401, headers: { 'x-imcodes-authority-denial': 'turn_authority_invalidated' } },
        )) as unknown as typeof fetch,
      }),
    });
    const cu503 = await server503Deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' });
    expect(cu503).toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: expect.stringMatching(/HTTP 503.*temporary Server or network unavailability/),
    });
    const pf401 = await server503Deps.portForwardOpen?.({ targetNode: CONTROLLED_NODE_ID_MIN, targetPort: 80 });
    expect(pf401).toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.IDENTITY_REJECTED,
      error: expect.stringMatching(/HTTP 401.*waiting will not help/),
    });
    expect(pf401?.error).not.toContain('Server restart');
  });

  it('recovers stale owner trg_ via refreshSharedMachineAuthority (including absent-header CLI-control fallback) with single retry', async () => {
    const { MachineControlPlaneError } = await import('../../src/daemon/machine-exec-client.js');
    const sentAuthorities: Array<string | undefined> = [];
    let currentToken: string | null = 'trg_stale_1';
    const refreshSharedMachineAuthority = vi.fn(async (used: string | null) => {
      expect(used).toBe('trg_stale_1');
      currentToken = null;
      return { retry: true as const, authority: null };
    });

    const cuCalls = vi.fn(async (opts: Parameters<typeof realComputerUseCall>[0]) => {
      sentAuthorities.push(opts.sharedMachineAuthority);
      if (opts.sharedMachineAuthority === 'trg_stale_1') {
        return {
          outcome: 'not_dispatched' as const,
          reason: 'scoped_auth' as const,
          httpStatus: 403,
          authorityInvalidated: true,
        };
      }
      return { outcome: 'completed' as const, result: { ok: true, data: { apps: [] } } };
    });

    const listCalls = vi.fn(async (opts: { sharedMachineAuthority?: string }) => {
      if (opts.sharedMachineAuthority === 'trg_stale_1') {
        throw new MachineControlPlaneError('http_status', 'machines API returned http_403 (turn_authority_invalidated)', {
          status: 403,
          serverReason: 'turn_authority_invalidated',
          authorityInvalidatedHeader: true,
        });
      }
      return [m({ serverId: 'srv-1' })];
    });

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => currentToken,
      refreshSharedMachineAuthority,
      listMachines: listCalls,
      computerUseCall: cuCalls as never,
    });

    const cuResult = await deps.computerUseCall?.({ machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' });
    expect(cuResult).toMatchObject({ outcome: 'completed' });
    expect(refreshSharedMachineAuthority).toHaveBeenCalledTimes(1);
    expect(listCalls).toHaveBeenCalledTimes(2);
    expect(cuCalls).toHaveBeenCalledWith(expect.objectContaining({ targetServerId: 'srv-1' }));
    expect(sentAuthorities).toEqual([undefined]);

    // Bounded to at most 1 retry when refresh refuses (participant fail-closed)
    const deniedRefresh = vi.fn(async () => ({ retry: false as const, reason: 'participant_turn_forbidden' }));
    const always403 = vi.fn(async () => ({
      outcome: 'not_dispatched' as const,
      reason: 'scoped_auth' as const,
      httpStatus: 403,
      authorityInvalidated: true,
    }));
    const deniedDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'trg_part_revoked',
      refreshSharedMachineAuthority: deniedRefresh,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: always403,
    });
    const deniedRes = await deniedDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' });
    expect(deniedRes.outcome).toBe('not_dispatched');
    expect(deniedRefresh).toHaveBeenCalledTimes(1);
    expect(always403).toHaveBeenCalledTimes(1);

    // Generic scoped_auth / shared_host_daemon_authority_required without confirmed invalidation, OR initialAuthority === null, MUST NOT retry
    const noRefreshFn = vi.fn(async () => ({ retry: true as const, authority: 'trg_should_not_run' }));
    const scopedAuthWithoutInvalidation = vi.fn(async () => ({
      outcome: 'not_dispatched' as const,
      reason: 'scoped_auth' as const,
      httpStatus: 403,
    }));
    const listSharedHostRequired = vi.fn(async () => {
      throw new MachineControlPlaneError('http_status', 'machines API returned http_403 (shared_host_daemon_authority_required)', {
        status: 403,
        serverReason: 'shared_host_daemon_authority_required',
      });
    });
    const noRetryExecDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'trg_valid_but_forbidden',
      refreshSharedMachineAuthority: noRefreshFn,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      execRemote: scopedAuthWithoutInvalidation,
    });
    await expect(noRetryExecDeps.execRemote({ machine: CONTROLLED_NODE_ID_MIN, command: 'pwd' })).resolves.toMatchObject({
      outcome: 'not_dispatched',
    });
    expect(scopedAuthWithoutInvalidation).toHaveBeenCalledTimes(1);
    expect(noRefreshFn).not.toHaveBeenCalled();

    const noRetryNullInitialDeps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => null,
      refreshSharedMachineAuthority: noRefreshFn,
      listMachines: listSharedHostRequired,
    });
    await expect(noRetryNullInitialDeps.listMachines({})).rejects.toThrow();
    expect(listSharedHostRequired).toHaveBeenCalledTimes(1);
    expect(noRefreshFn).not.toHaveBeenCalled();
  });

  it('resolves management targets by nodeId, ^^(nodeId), or serverId regardless of online/execEnabled and retries once on 403 invalidation', async () => {
    const offlineMachine = m({ serverId: 'srv_offline_1', nodeId: CONTROLLED_NODE_ID_MAX, online: false, execEnabled: false });
    const listMachines = vi.fn(async () => [offlineMachine]);
    const renameClient = vi.fn(async (opts: { targetServerId: string; displayName: string; sharedMachineAuthority?: string }) => {
      if (opts.sharedMachineAuthority === 'trg_stale') {
        throw new MachineControlPlaneError('http_status', 'machine display-name API returned http_403 (turn_authority_invalidated)', {
          status: 403,
          serverReason: 'turn_authority_invalidated',
          authorityInvalidatedHeader: true,
        });
      }
      return { ok: true as const, displayName: opts.displayName };
    });
    const remarkClient = vi.fn(async () => ({ ok: true as const, remark: null }));
    const listGroups = vi.fn(async () => [
      { id: 't1', name: 'Ops', role: 'owner' },
      { id: 't2', name: 'Dup', role: 'owner' },
      { id: 't3', name: 'Dup', role: 'admin' },
    ]);
    const setMembership = vi.fn(async (opts: { teamId: string; member: boolean }) => ({
      ok: true as const,
      teamId: opts.teamId,
      member: opts.member,
    }));
    const refresh = vi.fn(async () => ({ retry: true as const, authority: 'trg_fresh' }));

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      loadSharedMachineAuthority: async () => 'trg_stale',
      refreshSharedMachineAuthority: refresh,
      listMachines,
      renameControlledMachine: renameClient,
      setControlledMachineRemark: remarkClient,
      listMachineGroups: listGroups,
      setMachineGroupMembership: setMembership,
    });

    // Supports canonical nodeId, ^^(nodeId), and serverId even when offline & execDisabled
    await expect(deps.renameMachine?.({ machine: `^^(${CONTROLLED_NODE_ID_MAX})`, displayName: 'Updated' })).resolves.toEqual({
      ok: true,
      machine: CONTROLLED_NODE_ID_MAX,
      serverId: 'srv_offline_1',
      displayName: 'Updated',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(renameClient).toHaveBeenNthCalledWith(2, expect.objectContaining({
      targetServerId: 'srv_offline_1',
      sharedMachineAuthority: 'trg_fresh',
    }));

    await expect(deps.setMachineRemark?.({ machine: 'srv_offline_1', remark: null })).resolves.toEqual({
      ok: true,
      machine: CONTROLLED_NODE_ID_MAX,
      serverId: 'srv_offline_1',
      remark: null,
    });

    // groupName resolves uniquely, rejects ambiguous or conflicting groupName/teamId
    await expect(deps.addMachineToGroup?.({ machine: CONTROLLED_NODE_ID_MAX, groupName: 'Ops' })).resolves.toEqual({
      ok: true,
      machine: CONTROLLED_NODE_ID_MAX,
      serverId: 'srv_offline_1',
      teamId: 't1',
      groupName: 'Ops',
      member: true,
    });
    await expect(deps.addMachineToGroup?.({ machine: CONTROLLED_NODE_ID_MAX, groupName: 'Dup' })).resolves.toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    await expect(deps.addMachineToGroup?.({ machine: CONTROLLED_NODE_ID_MAX, teamId: 't1', groupName: 'Dup' })).resolves.toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });

    // removeMachineFromGroup with explicit teamId succeeds even when owner is no longer in GET /api/team
    await expect(deps.removeMachineFromGroup?.({ machine: 'srv_offline_1', teamId: 't_former' })).resolves.toEqual({
      ok: true,
      machine: CONTROLLED_NODE_ID_MAX,
      serverId: 'srv_offline_1',
      teamId: 't_former',
      member: false,
    });
  });

  it('maps controlled-node management HTTP errors to stable MCP reasons and exercises client HTTP serialization', async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/display-name')) {
        expect(init?.method).toBe('POST');
        return new Response(JSON.stringify({ ok: true, displayName: 'Box 1' }), { status: 200 });
      }
      if (url.endsWith('/remark')) {
        return new Response(JSON.stringify({ ok: true, remark: 'rack-2' }), { status: 200 });
      }
      if (url.endsWith('/api/team')) {
        return new Response(JSON.stringify({ teams: [{ id: 'g1', name: 'Prod', role: 'owner' }] }), { status: 200 });
      }
      if (url.includes('/api/machines/desk-binding?serverId=srv-1')) {
        return new Response(JSON.stringify({ error: 'forbidden', reason: 'shared_participant_forbidden' }), { status: 403 });
      }
      return new Response('unexpected', { status: 500 });
    });

    await expect(clientRenameControlledMachine({
      ...creds,
      sourceServerId: creds.serverId,
      sourceToken: creds.token,
      targetServerId: 'srv-1',
      displayName: 'Box 1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).resolves.toEqual({ ok: true, displayName: 'Box 1' });

    await expect(clientSetControlledMachineRemark({
      ...creds,
      sourceServerId: creds.serverId,
      sourceToken: creds.token,
      targetServerId: 'srv-1',
      remark: 'rack-2',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).resolves.toEqual({ ok: true, remark: 'rack-2' });

    await expect(clientListMachineGroups({
      ...creds,
      sourceServerId: creds.serverId,
      sourceToken: creds.token,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).resolves.toEqual([{ id: 'g1', name: 'Prod', role: 'owner' }]);

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [m({ serverId: 'srv-1' })],
      listMachineGroups: (opts) => clientListMachineGroups({ ...opts, fetchImpl: fetchImpl as unknown as typeof fetch }),
      setMachineGroupMembership: (opts) => clientSetMachineGroupMembership({ ...opts, fetchImpl: fetchImpl as unknown as typeof fetch }),
    });
    await expect(deps.addMachineToGroup?.({ machine: CONTROLLED_NODE_ID_MIN, groupName: 'Prod' })).resolves.toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });
  });

  it('rejects unverified teamId+groupName, enforces visible+bound duplicate ambiguity on remove, and preserves listMachines team metadata', async () => {
    const setMembership = vi.fn(async (opts: { teamId: string; member: boolean }) => ({
      ok: true as const,
      teamId: opts.teamId,
      member: opts.member,
    }));
    const targetWithBoundDup = m({
      serverId: 'srv-1',
      nodeId: CONTROLLED_NODE_ID_MIN,
      teamIds: ['t-vis', 't-hidden'],
      teamNames: ['Ops', 'Ops'],
    });
    const targetWithoutGroups = m({ serverId: 'srv-2', nodeId: CONTROLLED_NODE_ID_MAX });
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [targetWithBoundDup, targetWithoutGroups],
      listMachineGroups: async () => [{ id: 't-vis', name: 'Ops', role: 'owner' }],
      setMachineGroupMembership: setMembership,
    });

    // listMachines keeps optional teamIds/teamNames when present and omits when absent (legacy servers)
    await expect(deps.listMachines({})).resolves.toEqual([
      {
        name: CONTROLLED_NODE_ID_MIN,
        displayName: 'X',
        online: true,
        execEnabled: true,
        role: 'controlled',
        teamIds: ['t-vis', 't-hidden'],
        teamNames: ['Ops', 'Ops'],
      },
      {
        name: CONTROLLED_NODE_ID_MAX,
        displayName: 'X',
        online: true,
        execEnabled: true,
        role: 'controlled',
      },
    ]);

    // Unverified teamId + groupName pair (both absent) MUST fail closed without mutating
    await expect(deps.addMachineToGroup?.({ machine: CONTROLLED_NODE_ID_MIN, teamId: 'missing-id', groupName: 'Missing Name' })).resolves.toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    await expect(deps.removeMachineFromGroup?.({ machine: CONTROLLED_NODE_ID_MIN, teamId: 'missing-id', groupName: 'Missing Name' })).resolves.toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });

    // Ambiguous visible ('t-vis') + invisible bound ('t-hidden') duplicate groupName MUST reject remove without mutating
    await expect(deps.removeMachineFromGroup?.({ machine: CONTROLLED_NODE_ID_MIN, groupName: 'Ops' })).resolves.toMatchObject({
      ok: false,
      reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
    });
    expect(setMembership).not.toHaveBeenCalled();

    // Explicit teamId + matching bound groupName succeeds cleanly for the removed-from-team binding
    await expect(deps.removeMachineFromGroup?.({ machine: CONTROLLED_NODE_ID_MIN, teamId: 't-hidden', groupName: 'Ops' })).resolves.toEqual({
      ok: true,
      machine: CONTROLLED_NODE_ID_MIN,
      serverId: 'srv-1',
      teamId: 't-hidden',
      groupName: 'Ops',
      member: false,
    });
    expect(setMembership).toHaveBeenCalledTimes(1);
  });

  it('defaults omitted shell from target OS (powershell on win, sh on mac/linux/unknown) and preserves explicit shell overrides', async () => {
    const exec = vi.fn(async () => ({ outcome: 'completed' as const, ok: true, exitCode: 0, stdout: 'ok' }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [
        m({ serverId: 'srv-win', nodeId: '1000000001', os: 'win' }),
        m({ serverId: 'srv-mac', nodeId: '1000000002', os: 'mac' }),
        m({ serverId: 'srv-lin', nodeId: '1000000003', os: 'linux' }),
        m({ serverId: 'srv-unk', nodeId: '1000000004', os: undefined }),
      ],
      execRemote: exec as never,
    });

    await deps.execRemote({ machine: '1000000001', command: 'echo 1' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'srv-win', shell: 'powershell' }));

    await deps.execRemote({ machine: '1000000002', command: 'echo 2' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'srv-mac', shell: 'sh' }));

    await deps.execRemote({ machine: '1000000003', command: 'echo 3' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'srv-lin', shell: 'sh' }));

    await deps.execRemote({ machine: '1000000004', command: 'echo 4' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'srv-unk', shell: 'sh' }));

    // Explicit shell overrides remain untouched
    await deps.execRemote({ machine: '1000000001', command: 'dir', shell: 'cmd' });
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'srv-win', shell: 'cmd' }));

    await expect(deps.execRemote({ machine: '1000000002', command: 'echo hi', shell: 'bash' })).resolves.toBeDefined();
    expect(exec).toHaveBeenLastCalledWith(expect.objectContaining({ targetServerId: 'srv-mac', shell: 'bash' }));
  });

  it('refuses unlock_screen on machine=local and self host (including runComputerUseTool) while forwarding valid remote unlock_screen', async () => {
    const { runComputerUseTool } = await import('../../src/node/computer-use-runner.js');
    const localRun = await runComputerUseTool({
      correlationId: 'cu_local_unlock',
      tool: 'unlock_screen',
      arguments: {},
    });
    expect(localRun.ok).toBe(false);
    expect(localRun.error).toBe('unlock_screen_local_forbidden');

    const localComputerUse = vi.fn(async () => ({ outcome: 'completed' as const }));
    const remoteComputerUse = vi.fn(async () => ({
      outcome: 'completed' as const,
      result: {
        correlationId: 'cu_remote_unlock',
        ok: true,
        tool: 'unlock_screen' as const,
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, unlocked: true, alreadyUnlocked: false }) }],
        durationMs: 20,
      },
    }));
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: async () => [
        m({ serverId: 'srv-win', nodeId: '1000000001', os: 'win' }),
      ],
      localComputerUseCall: localComputerUse as never,
      computerUseCall: remoteComputerUse as never,
    });

    await expect(deps.computerUseCall?.({ machine: 'local', tool: 'unlock_screen' })).resolves.toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });
    await expect(deps.computerUseCall?.({ machine: creds.serverId, tool: 'unlock_screen' })).resolves.toMatchObject({
      outcome: 'not_dispatched',
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
    });
    expect(localComputerUse).not.toHaveBeenCalled();

    await expect(deps.computerUseCall?.({ machine: '1000000001', tool: 'unlock_screen' })).resolves.toMatchObject({
      outcome: 'completed',
    });
    expect(remoteComputerUse).toHaveBeenCalledWith(expect.objectContaining({
      targetServerId: 'srv-win',
      tool: 'unlock_screen',
    }));
  });

  it('classifies AIKVM, Remote Desktop, headless, and unknown capabilities in listMachines and validates listMachines URL/capabilities forward-compatibly', async () => {
    const { listMachines: clientListMachines } = await import('../../src/daemon/machine-exec-client.js');
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({
        machines: [
          {
            serverId: 'srv-kvm',
            nodeId: '9789066679',
            name: 'onecloud',
            refName: 'onecloud',
            displayName: 'onecloud (linux)',
            os: 'linux',
            online: true,
            nodeRole: 'controlled',
            execEnabled: true,
            capabilities: [
              KVM_CAPABILITY.AIKVM,
              KVM_CAPABILITY.VIDEO_H264,
              KVM_CAPABILITY.HID,
              KVM_CAPABILITY.MSD,
              KVM_CAPABILITY.ATX,
              'future.unknown.cap.v99',
            ],
          },
          {
            serverId: 'srv-rd',
            nodeId: '7454097385',
            name: 'office',
            refName: 'office',
            displayName: 'Office PC (win)',
            os: 'win',
            online: true,
            nodeRole: 'controlled',
            execEnabled: true,
            capabilities: [REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_SESSION_CAPABILITY],
          },
          {
            serverId: 'srv-headless',
            nodeId: '1000000003',
            name: 'build',
            refName: 'build',
            displayName: 'Build Server',
            os: 'linux',
            online: true,
            nodeRole: 'controlled',
            execEnabled: true,
            capabilities: ['file.transfer.directory.v1'],
          },
          {
            serverId: 'srv-legacy',
            nodeId: '1000000004',
            name: 'legacy',
            refName: 'legacy',
            displayName: 'Legacy Node',
            os: 'linux',
            online: true,
            nodeRole: 'controlled',
            execEnabled: true,
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => creds,
      listMachines: (opts) => clientListMachines({ ...opts, fetchImpl: fetchImpl as typeof fetch }),
    });
    const list = await deps.listMachines({});
    expect(seenUrls[0]).toContain('/api/machines?serverId=s1&includeCapabilities=1');
    expect(list).toEqual([
      {
        name: '9789066679',
        displayName: 'onecloud (linux)',
        os: 'linux',
        online: true,
        execEnabled: true,
        role: 'controlled',
        controlMode: 'aikvm',
        kvmFeatures: ['video_h264', 'hid', 'msd', 'atx'],
      },
      {
        name: '7454097385',
        displayName: 'Office PC (win)',
        os: 'win',
        online: true,
        execEnabled: true,
        role: 'controlled',
        controlMode: 'remote_desktop',
      },
      {
        name: '1000000003',
        displayName: 'Build Server',
        os: 'linux',
        online: true,
        execEnabled: true,
        role: 'controlled',
        controlMode: 'headless',
      },
      {
        name: '1000000004',
        displayName: 'Legacy Node',
        os: 'linux',
        online: true,
        execEnabled: true,
        role: 'controlled',
      },
    ]);
  });
});
