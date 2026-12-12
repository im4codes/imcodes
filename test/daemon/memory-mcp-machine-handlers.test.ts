import { describe, it, expect, vi } from 'vitest';
import type { ContextNamespace } from '../../shared/context-types.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { createMemoryMcpToolHandlers, registerMemoryMcpTools, type MachineToolDeps } from '../../src/daemon/memory-mcp-tools.js';
import { execRemote as clientExecRemote, execRemoteList as clientExecRemoteList, execRemoteStop as clientExecRemoteStop, MachineControlPlaneError } from '../../src/daemon/machine-exec-client.js';
import { computerUseCall as clientComputerUseCall } from '../../src/daemon/computer-use-client.js';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import { CONTROLLED_NODE_ID_MIN } from '../../shared/controlled-node-identity.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';

function caller(): McpRuntimeCaller {
  const namespace: ContextNamespace = { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' };
  return { userId: 'user-1', namespace, sessionName: 'deck_proj_brain', projectName: 'proj', projectRoot: '/tmp/proj', serverId: 'srv-1', transport: 'in_process' };
}

const listMachines = MEMORY_MCP_TOOL_NAMES.LIST_MACHINES;
const execRemote = MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE;
const execRemoteList = MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_LIST;
const execRemoteStop = MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE_STOP;
const sendFile = MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE;
const fetchFile = MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE;
const computerUseDocs = MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS;
const computerUseCall = MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL;

describe('exec_remote / list_machines handlers (10.12)', () => {
  it('returns feature_disabled when the node cannot control machines (no machineDeps)', async () => {
    const handlers = createMemoryMcpToolHandlers(caller(), {});
    expect(await handlers[execRemote]({ machine: 'm', command: 'x' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await handlers[execRemoteList]({ machine: 'm' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await handlers[execRemoteStop]({ machine: 'm', all: true })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await handlers[listMachines]({})).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await handlers[computerUseCall]({ machine: 'm', tool: 'list_apps' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await handlers[sendFile]({ machine: 'm', sourcePath: '/tmp/a' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
    expect(await handlers[fetchFile]({ machine: 'm', sourcePath: '/tmp/a', destinationPath: '/tmp/b' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.FEATURE_DISABLED });
  });

  it('validates and returns metadata for explicit machine file transfers', async () => {
    const send = vi.fn(async () => ({ ok: true as const, remotePath: '/staging/a.txt', attachmentId: 'a'.repeat(32), size: 5, transport: 'direct' as const }));
    const fetch = vi.fn(async ({ destinationPath }: { destinationPath: string }) => ({ ok: true as const, destinationPath, attachmentId: 'b'.repeat(32), size: 7, transport: 'relay' as const }));
    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'completed' as const }),
      sendFileToMachine: send,
      fetchFileFromMachine: fetch,
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    expect(await handlers[sendFile]({ machine: 'win', sourcePath: '' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[fetchFile]({ machine: 'win', sourcePath: '/remote/a' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(send).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    expect(await handlers[sendFile]({ machine: '^^(win)', sourcePath: '/tmp/a' })).toMatchObject({ status: 'ok', machine: 'win', remotePath: '/staging/a.txt', size: 5, transport: 'direct' });
    expect(await handlers[fetchFile]({ machine: '^^(win)', sourcePath: '/remote/a', destinationPath: '/tmp/a', overwrite: true })).toMatchObject({
      status: 'ok', machine: 'win', destinationPath: '/tmp/a', size: 7, transport: 'relay',
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ machine: 'win' }));
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ machine: 'win' }));
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ overwrite: true }));
  });

  it('fails closed when a successful send dependency omits its transport mode', async () => {
    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'completed' as const }),
      sendFileToMachine: (async () => ({
        ok: true,
        remotePath: '/staging/a.txt',
        attachmentId: 'a'.repeat(32),
        size: 5,
      })) as never,
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });

    expect(await handlers[sendFile]({ machine: 'win', sourcePath: '/tmp/a' })).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
    });
  });

  it('validates required + typed fields before dispatching', async () => {
    const machineDeps: MachineToolDeps = { listMachines: async () => [], execRemote: vi.fn(async () => ({ outcome: 'completed' as const })) };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    expect(await handlers[execRemote]({ command: 'x' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: 'm' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: 'm', command: 'x', shell: 'zsh' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: 'm', command: 'x', timeoutMs: -5 })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: 'm', command: 'x', timeoutMs: 999_999_999 })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: 'bad target', command: 'x' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: ' ^^(m) ', command: 'x' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: 'run ^^(m)', command: 'x' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[execRemote]({ machine: '^^(na(me))', command: 'x' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(machineDeps.execRemote).not.toHaveBeenCalled();
  });

  it('maps a typed reason from the dep to a shared MCP error (offline is not a command failure)', async () => {
    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'not_dispatched', reason: MCP_ERROR_REASONS.EXEC_OFFLINE, error: 'machine "m" is offline' }),
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    const r = await handlers[execRemote]({ machine: 'm', command: 'x' });
    expect(r).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_OFFLINE });
  });

  it('passes a completed outcome through untouched (discriminated union preserved)', async () => {
    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async ({ machine, command, shell, timeoutMs }) => {
        expect({ machine, command, shell, timeoutMs }).toEqual({ machine: 'win', command: 'echo hi', shell: 'powershell', timeoutMs: 5000 });
        return {
          outcome: 'completed',
          ok: true,
          exitCode: 0,
          stdout: 'hi',
          stderr: '',
          timedOut: false,
          truncated: false,
          durationMs: 12,
        };
      },
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    const r = await handlers[execRemote]({ machine: '^^(win)', command: 'echo hi', shell: 'powershell', timeoutMs: 5000 });
    expect(r).toMatchObject({ status: 'ok', outcome: 'completed', ok: true, exitCode: 0, stdout: 'hi' });
  });

  it('list_machines returns the machines from the dep', async () => {
    const machineDeps: MachineToolDeps = {
      listMachines: async ({ includeOffline }) => (includeOffline ? [
        { name: '1000000001', os: 'win', online: true, execEnabled: true, role: 'controlled' },
        { name: '1000000002', os: 'linux', online: false, execEnabled: true, role: 'controlled' },
      ] : [{ name: '1000000001', os: 'win', online: true, execEnabled: true, role: 'controlled' }]),
      execRemote: async () => ({ outcome: 'completed' as const }),
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    expect(await handlers[listMachines]({})).toMatchObject({ status: 'ok', machines: [{ name: '1000000001' }] });
    expect(await handlers[listMachines]({ includeOffline: true })).toMatchObject({ status: 'ok', machines: [{ name: '1000000001' }, { name: '1000000002' }] });
  });

  it('computer_use_docs returns focused documentation without machine deps', async () => {
    const handlers = createMemoryMcpToolHandlers(caller(), {});
    const r = await handlers[computerUseDocs]({ topic: 'workflow' });
    expect(r).toMatchObject({ status: 'ok', topic: 'workflow' });
    expect((r as { text: string }).text).toContain('get_app_state');
  });

  it('computer_use_call validates input before dispatching', async () => {
    const computerUse = vi.fn(async ({ tool }: { tool: 'shell_session1' | 'list_apps' }) => ({
      outcome: 'completed' as const,
      result: {
        correlationId: 'cu-12345678',
        ok: true,
        tool,
        content: [{ type: 'text' as const, text: 'ok' }],
        durationMs: 1,
      },
    }));
    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'completed' as const }),
      computerUseCall: computerUse,
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    expect(await handlers[computerUseCall]({ tool: 'list_apps' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[computerUseCall]({ machine: 'm' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[computerUseCall]({ machine: 'm', tool: 'nope' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[computerUseCall]({ machine: 'm', tool: 'list_apps', arguments: [] })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[computerUseCall]({ machine: 'm', tool: 'list_apps', timeoutMs: -1 })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(await handlers[computerUseCall]({ machine: 'm', tool: 'list_apps', timeoutMs: 120_001 })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(computerUse).not.toHaveBeenCalled();

    expect(await handlers[computerUseCall]({ machine: '^^(m)', tool: 'shell_session1', timeoutMs: 3_600_000 })).toMatchObject({ status: 'ok', outcome: 'completed' });
    expect(computerUse).toHaveBeenCalledWith(expect.objectContaining({ machine: 'm', tool: 'shell_session1', timeoutMs: 3_600_000 }));
    expect(await handlers[computerUseCall]({ machine: 'm', tool: 'shell_session1', timeoutMs: 3_600_001 })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    expect(computerUse).toHaveBeenCalledTimes(1);
  });

  it('computer_use_call maps typed pre-dispatch reasons to MCP errors and passes completed results through', async () => {
    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'completed' as const }),
      computerUseCall: vi.fn(async ({ machine, tool, arguments: args, timeoutMs }) => {
        if (machine === 'offline') return { outcome: 'not_dispatched' as const, reason: MCP_ERROR_REASONS.EXEC_OFFLINE, error: 'offline' };
        expect({ machine, tool, args, timeoutMs }).toEqual({ machine: 'win', tool: 'list_apps', args: {}, timeoutMs: 5000 });
        return {
          outcome: 'completed' as const,
          result: {
            correlationId: 'cu-12345678',
            ok: true,
            tool,
            content: [{ type: 'text' as const, text: 'apps' }],
            durationMs: 7,
          },
        };
      }),
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    expect(await handlers[computerUseCall]({ machine: 'offline', tool: 'list_apps' })).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.EXEC_OFFLINE });
    const r = await handlers[computerUseCall]({ machine: 'win', tool: 'list_apps', arguments: {}, timeoutMs: 5000 });
    expect(r).toMatchObject({ status: 'ok', outcome: 'completed', result: { ok: true, content: [{ text: 'apps' }] } });
  });

  it('list_machines surfaces transient Server-restart hint on 403 turn_authority_invalidated without masking 503', async () => {
    const machineDeps403: MachineToolDeps = {
      listMachines: async () => {
        throw new MachineControlPlaneError(
          'http_status',
          'machines API returned http_403 (turn_authority_invalidated)',
          { status: 403, serverError: 'forbidden', serverReason: 'turn_authority_invalidated' },
        );
      },
      execRemote: async () => ({ outcome: 'completed' as const }),
    };
    const handlers403 = createMemoryMcpToolHandlers(caller(), { machineDeps: machineDeps403 });
    expect(await handlers403[listMachines]({})).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      message: expect.stringMatching(/http_403.*turn_authority_invalidated.*Server restart/),
    });

    const machineDeps503: MachineToolDeps = {
      listMachines: async () => {
        throw new MachineControlPlaneError('http_status', 'machines API returned http_503', { status: 503 });
      },
      execRemote: async () => ({ outcome: 'completed' as const }),
    };
    const handlers503 = createMemoryMcpToolHandlers(caller(), { machineDeps: machineDeps503 });
    expect(await handlers503[listMachines]({})).toMatchObject({
      status: 'error',
      reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
      message: 'machines API returned http_503',
    });
  });

  it('preserves conditional and explicit 403 diagnostics through indeterminate exec_remote and computer_use_call MCP schemas', async () => {
    const mockList = async () => [{
      serverId: 'srv-1',
      nodeId: CONTROLLED_NODE_ID_MIN,
      name: CONTROLLED_NODE_ID_MIN,
      refName: 'win-1',
      displayName: 'Win 1',
      online: true,
      execEnabled: true,
      nodeRole: NODE_ROLE.CONTROLLED,
    }];
    let fetchStep = 0;
    const mockFetch = vi.fn<typeof fetch>(async () => {
      fetchStep++;
      if (fetchStep === 1 || fetchStep === 2) {
        return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 });
      }
      return new Response(JSON.stringify({
        error: 'private_device_blocked_for_host',
        reason: 'private_device_blocked_for_host',
      }), { status: 403 });
    });

    const machineDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://relay.example', serverId: 'full-1', token: 'tok' }),
      listMachines: mockList,
      execRemote: (opts) => clientExecRemote({ ...opts, fetchImpl: mockFetch }),
      computerUseCall: (opts) => clientComputerUseCall({ ...opts, fetchImpl: mockFetch }),
    });

    const server = new McpServer({ name: 'test', version: '1' });
    registerMemoryMcpTools(server, caller(), { machineDeps });
    const client = new Client({ name: 'test-client', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const execBare403 = await client.callTool({
        name: execRemote,
        arguments: { machine: CONTROLLED_NODE_ID_MIN, command: 'whoami' },
      });
      expect(execBare403.isError).not.toBe(true);
      expect(execBare403.structuredContent).toMatchObject({
        status: 'ok',
        outcome: 'dispatched_no_result',
        diagnostic: expect.stringMatching(/HTTP 403.*possible transient interruption.*verify remote state before repeating/),
      });
      expect(String((execBare403.structuredContent as { diagnostic?: string }).diagnostic)).not.toContain('NOT a permanent permission block');

      const cuBare403 = await client.callTool({
        name: computerUseCall,
        arguments: { machine: CONTROLLED_NODE_ID_MIN, tool: 'list_apps' },
      });
      expect(cuBare403.isError).not.toBe(true);
      expect(cuBare403.structuredContent).toMatchObject({
        status: 'ok',
        outcome: 'dispatched_no_result',
        diagnostic: expect.stringMatching(/HTTP 403.*possible transient interruption.*verify remote state before repeating/),
      });
      expect(String((cuBare403.structuredContent as { diagnostic?: string }).diagnostic)).not.toContain('NOT a permanent permission block');

      const execBlocked = await client.callTool({
        name: execRemote,
        arguments: { machine: CONTROLLED_NODE_ID_MIN, command: 'whoami' },
      });
      expect(execBlocked.isError).not.toBe(true);
      expect(execBlocked.structuredContent).toMatchObject({
        status: 'ok',
        outcome: 'dispatched_no_result',
        diagnostic: expect.stringContaining('private_device_blocked_for_host'),
      });
      expect(String((execBlocked.structuredContent as { diagnostic?: string }).diagnostic)).not.toContain('Server restart');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('validates and relays exec_remote_list and exec_remote_stop end-to-end with strict scope validation', async () => {
    const mockList = vi.fn(async () => [{
      serverId: 'ctl-1',
      nodeId: CONTROLLED_NODE_ID_MIN,
      name: 'ctl-1',
      refName: '',
      displayName: 'ctl-1',
      online: true,
      execEnabled: true,
      nodeRole: NODE_ROLE.CONTROLLED,
    }]);
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/machine/exec/list')) {
        return new Response(JSON.stringify({
          ok: true,
          workloads: [{
            id: 'corr-1',
            unit: 'imcodes-exec-corr-1.scope',
            shell: 'sh',
            commandPreview: 'sleep 300',
            pid: 999,
            rssBytes: 4096,
            elapsedMs: 1200,
            state: 'running',
            tracked: true,
          }],
          liveScopeCount: 1,
          maxLiveScopes: 16,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/machine/exec/stop')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { workload?: string; all?: boolean };
        return new Response(JSON.stringify({
          ok: true,
          stopped: body.all ? ['corr-1'] : [body.workload ?? ''],
          notFound: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`unexpected URL ${url}`);
    }) as unknown as typeof fetch;

    const machineDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://relay.example', serverId: 'full-1', token: 'tok' }),
      listMachines: mockList,
      execRemoteList: (opts) => clientExecRemoteList({ ...opts, fetchImpl: mockFetch }),
      execRemoteStop: (opts) => clientExecRemoteStop({ ...opts, fetchImpl: mockFetch }),
    });

    const server = new McpServer({ name: 'test', version: '1' });
    registerMemoryMcpTools(server, caller(), { machineDeps });
    const client = new Client({ name: 'test-client', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const listRes = await client.callTool({
        name: execRemoteList,
        arguments: { machine: CONTROLLED_NODE_ID_MIN },
      });
      expect(listRes.isError).not.toBe(true);
      expect(listRes.structuredContent).toMatchObject({
        status: 'ok',
        machine: CONTROLLED_NODE_ID_MIN,
        liveScopeCount: 1,
        maxLiveScopes: 16,
      });

      const stopRes = await client.callTool({
        name: execRemoteStop,
        arguments: { machine: CONTROLLED_NODE_ID_MIN, workload: 'imcodes-exec-corr-1.scope' },
      });
      expect(stopRes.isError).not.toBe(true);
      expect(stopRes.structuredContent).toMatchObject({
        status: 'ok',
        machine: CONTROLLED_NODE_ID_MIN,
        stopped: ['imcodes-exec-corr-1.scope'],
        notFound: [],
      });

      const badStopRes = await client.callTool({
        name: execRemoteStop,
        arguments: { machine: CONTROLLED_NODE_ID_MIN, workload: 'imcodes-edge.service' },
      });
      expect(badStopRes.isError).toBe(true);
      expect(badStopRes.structuredContent).toBeUndefined();
      expect(JSON.parse((badStopRes.content as Array<{ text: string }>)[0].text)).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });

      const emptyStopRes = await client.callTool({
        name: execRemoteStop,
        arguments: { machine: CONTROLLED_NODE_ID_MIN },
      });
      expect(emptyStopRes.isError).toBe(true);
      expect(emptyStopRes.structuredContent).toBeUndefined();
      expect(JSON.parse((emptyStopRes.content as Array<{ text: string }>)[0].text)).toMatchObject({
        status: 'error',
        reason: MCP_ERROR_REASONS.VALIDATION_FAILED,
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
