import { describe, it, expect, vi } from 'vitest';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { CONTROLLED_NODE_ID_MIN, CONTROLLED_NODE_ID_MAX } from '../../shared/controlled-node-identity.js';

const creds = { serverUrl: 'https://relay.example', serverId: 's1', token: 't1' };
type ClientMachine = { serverId: string; nodeId: string; name: string; refName: string; displayName: string; os?: string; online: boolean; nodeRole: 'controlled'; execEnabled: boolean };
const m = (over: Partial<ClientMachine>): ClientMachine => ({ serverId: 'x', nodeId: CONTROLLED_NODE_ID_MIN, name: 'x', refName: 'x', displayName: 'X', online: true, nodeRole: 'controlled', execEnabled: true, ...over });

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
          ? { outcome: 'not_dispatched', reason: 'target_forbidden' }
          : command === 'confirmed-restart'
            ? { outcome: 'not_dispatched', reason: 'scoped_auth', authorityInvalidated: true }
            : { outcome: 'not_dispatched', reason: 'scoped_auth' }
      ),
      computerUseCall: async ({ tool }) => (
        tool === 'click'
          ? { outcome: 'not_dispatched', reason: 'exec_disabled' }
          : tool === 'browser_snapshot'
            ? { outcome: 'not_dispatched', reason: 'scoped_auth', authorityInvalidated: true }
            : { outcome: 'not_dispatched', reason: 'scoped_auth' }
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
          ? { ok: false, reason: 'scoped_auth', error: 'failed to open port forward: turn_authority_invalidated (HTTP 403)', authorityInvalidated: true }
          : { ok: false, reason: 'scoped_auth', error: 'failed to open port forward: scoped_auth (HTTP 403)' }
      ),
      listPortForwards: async () => ({ ok: false, reason: 'target_forbidden', error: 'failed to list port forwards: target_forbidden (HTTP 403)' }),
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
      error: 'machine dispatch refused: target_forbidden',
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
      error: 'machine dispatch refused: exec_disabled',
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
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      error: 'direct fetch rejected; relay file handle rejected: target_forbidden',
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
    expect(pfForbidden).toEqual({
      ok: false,
      reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN,
      error: '[target_forbidden] failed to list port forwards: target_forbidden (HTTP 403)',
    });
  });
});
