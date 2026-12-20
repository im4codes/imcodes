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
import { createMemoryMcpServer, resolveOperationGuardTimeoutMs } from '../../src/daemon/memory-mcp-server.js';
import { MemoryMcpResourceGuard } from '../../src/daemon/memory-mcp-resource-guard.js';
import { MCP_TOOL_DISCOVERY_NAME } from '../../shared/mcp-tool-discovery.js';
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
        { name: '1000000001', os: 'win', online: true, execEnabled: true, role: 'controlled', controlMode: 'remote_desktop' },
        { name: '1000000002', os: 'linux', online: false, execEnabled: true, role: 'controlled', controlMode: 'aikvm', kvmFeatures: ['video_h264', 'hid', 'msd', 'atx'] },
      ] : [{ name: '1000000001', os: 'win', online: true, execEnabled: true, role: 'controlled', controlMode: 'remote_desktop' }]),
      execRemote: async () => ({ outcome: 'completed' as const }),
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });
    expect(await handlers[listMachines]({})).toMatchObject({
      status: 'ok',
      machines: [{ name: '1000000001', controlMode: 'remote_desktop' }],
    });
    expect(await handlers[listMachines]({ includeOffline: true })).toMatchObject({
      status: 'ok',
      machines: [
        { name: '1000000001', controlMode: 'remote_desktop' },
        { name: '1000000002', controlMode: 'aikvm', kvmFeatures: ['video_h264', 'hid', 'msd', 'atx'] },
      ],
    });
  });

  it('computer_use_docs returns focused documentation without machine deps', async () => {
    const handlers = createMemoryMcpToolHandlers(caller(), {});
    const r = await handlers[computerUseDocs]({ topic: 'workflow' });
    expect(r).toMatchObject({ status: 'ok', topic: 'workflow' });
    expect((r as { text: string }).text).toContain('get_app_state');
    const tools = await handlers[computerUseDocs]({ topic: 'tools' });
    expect(tools).toMatchObject({ status: 'ok', topic: 'tools' });
    const toolsText = (tools as { text: string }).text;
    expect(toolsText).toContain('screen-absolute coordinates');
    expect(toolsText).toContain('On macOS native app coordinate paths');
    expect(toolsText).toContain('window-relative coordinates');
    expect(toolsText).toContain('AIKVM (kvm.aikvm.v1)');
    expect(toolsText).toContain('frame coordinates directly');
    const callSchema = (await import('../../shared/memory-mcp-contracts.js')).MEMORY_MCP_TOOL_CONTRACTS[computerUseCall];
    const argsDesc = String((callSchema.inputSchema as { properties: { arguments: { description: string } } }).properties.arguments.description);
    expect(argsDesc).toContain('macOS native {app,x,y} is window-relative');
    expect(argsDesc).toContain('screen-absolute');
    expect(argsDesc).toContain('AIKVM x/y is frame-relative');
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
    await expect(handlers[computerUseCall]({ machine: 'm', tool: 'shell_session1', timeoutMs: 3_600_001 })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    await expect(handlers[computerUseCall]({ machine: 'm', tool: 'unlock_screen', arguments: { password: 'secret' } })).resolves.toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    await expect(handlers[computerUseCall]({ machine: 'm', tool: 'unlock_screen' })).resolves.toMatchObject({ status: 'ok', outcome: 'completed' });
    expect(computerUse).toHaveBeenCalledWith(expect.objectContaining({ machine: 'm', tool: 'unlock_screen' }));
    expect(computerUse).toHaveBeenCalledTimes(2);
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

  it('computer_use_call multi-machine batch: validates boundaries, deduplicates, bounds concurrency, handles continueOnError=false, and forwards abort', async () => {
    let activeCalls = 0;
    let peakCalls = 0;
    const seenSignals = new Map<string, AbortSignal | undefined>();
    const releaseWaiters: Record<string, () => void> = {};

    const computerUse = vi.fn(async ({ machine, tool, signal }: {
      machine: string;
      tool: 'list_apps' | 'action_batch';
      signal?: AbortSignal;
    }) => {
      seenSignals.set(machine, signal);
      activeCalls += 1;
      peakCalls = Math.max(peakCalls, activeCalls);
      try {
        if (machine === 'slow-fail') {
          await new Promise<void>((r) => {
            releaseWaiters[machine] = r;
          });
          return { outcome: 'not_dispatched' as const, reason: MCP_ERROR_REASONS.EXEC_OFFLINE, error: 'offline' };
        }
        if (machine === 'in-flight-ok') {
          await new Promise<void>((r) => {
            releaseWaiters[machine] = r;
          });
        }
        if (machine === 'tool-err') {
          return {
            outcome: 'tool_error' as const,
            result: {
              correlationId: 'cu-tool-err-1',
              ok: false,
              tool,
              content: [{ type: 'text' as const, text: 'stoppedEarly' }],
              error: 'window_changed',
              durationMs: 4,
            },
          };
        }
        if (machine === 'throws-err') {
          throw new Error('socket reset');
        }
        return {
          outcome: 'completed' as const,
          result: {
            correlationId: `cu-${machine}-1234`,
            ok: true,
            tool,
            content: [
              { type: 'text' as const, text: `state:${machine}` },
              { type: 'image' as const, data: 'ZmFrZQ==', mimeType: 'image/png' as const },
            ],
            durationMs: 3,
          },
        };
      } finally {
        activeCalls -= 1;
      }
    });

    const machineDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'completed' as const }),
      computerUseCall: computerUse,
    };
    const handlers = createMemoryMcpToolHandlers(caller(), { machineDeps });

    // Validation boundaries before dispatching any call
    for (const badInput of [
      { machine: 'local', machines: ['local'], tool: 'list_apps' },
      { tool: 'list_apps' },
      { machines: [], tool: 'list_apps' },
      { machines: Array.from({ length: 17 }, (_, i) => `10000000${String(i).padStart(2, '0')}`), tool: 'list_apps' },
      { machines: ['local', 'bad target'], tool: 'list_apps' },
      { machines: ['local'], tool: 'list_apps', maxConcurrency: 0 },
      { machines: ['local'], tool: 'list_apps', maxConcurrency: 9 },
      { machines: ['local'], tool: 'list_apps', continueOnError: 'yes' },
      { machines: ['local'], tool: 'action_batch', arguments: { steps: [] } },
    ]) {
      expect(await handlers[computerUseCall](badInput)).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.VALIDATION_FAILED });
    }
    expect(computerUse).not.toHaveBeenCalled();

    // Deduplication + bounded concurrency + mixed outcomes + continueOnError=true
    const mixedRes = await handlers[computerUseCall]({
      machines: ['2519154400', '^^(2519154400)', 'tool-err', 'throws-err', '7454097385', 'local', 'self'],
      tool: 'list_apps',
      maxConcurrency: 2,
    }) as Record<string, unknown>;
    expect(computerUse).toHaveBeenCalledTimes(5);
    expect(peakCalls).toBeLessThanOrEqual(2);
    expect(mixedRes).toMatchObject({
      status: 'ok',
      batch: true,
      summary: {
        total: 5,
        completed: 3,
        toolError: 1,
        notDispatched: 0,
        dispatchedNoResult: 1,
        skipped: 0,
      },
    });
    const mixedResults = mixedRes.results as Array<Record<string, unknown>>;
    expect(mixedResults.map((r) => r.machine)).toEqual(['2519154400', 'tool-err', 'throws-err', '7454097385', 'local']);
    expect(mixedResults[2]).toMatchObject({ outcome: 'dispatched_no_result', diagnostic: 'socket reset' });

    // continueOnError=false: stops queueing remaining unstarted targets while letting in-flight settle cleanly
    computerUse.mockClear();
    const stopPending = handlers[computerUseCall]({
      machines: ['slow-fail', 'in-flight-ok', 'after-stop-1', 'after-stop-2'],
      tool: 'list_apps',
      maxConcurrency: 2,
      continueOnError: false,
    }) as Promise<Record<string, unknown>>;
    await vi.waitFor(() => expect(releaseWaiters['slow-fail'] && releaseWaiters['in-flight-ok']).toBeTruthy());
    releaseWaiters['slow-fail']!();
    await new Promise((r) => setTimeout(r, 15));
    releaseWaiters['in-flight-ok']!();
    const stopRes = await stopPending;
    expect(computerUse).toHaveBeenCalledTimes(2);
    expect(stopRes).toMatchObject({
      status: 'ok',
      batch: true,
      summary: { total: 4, completed: 1, notDispatched: 1, skipped: 2 },
    });
    expect((stopRes.results as Array<Record<string, unknown>>).map((r) => r.outcome)).toEqual([
      'not_dispatched',
      'completed',
      'skipped',
      'skipped',
    ]);

    // context.signal abort propagates to in-flight call and skips remaining targets
    computerUse.mockClear();
    const ac = new AbortController();
    const abortPending = handlers[computerUseCall]({
      machines: ['in-flight-ok', 'queued-after-abort'],
      tool: 'list_apps',
      maxConcurrency: 1,
    }, { signal: ac.signal }) as Promise<Record<string, unknown>>;
    await vi.waitFor(() => expect(releaseWaiters['in-flight-ok']).toBeTruthy());
    ac.abort();
    expect(seenSignals.get('in-flight-ok')?.aborted).toBe(true);
    releaseWaiters['in-flight-ok']!();
    const abortRes = await abortPending;
    expect(computerUse).toHaveBeenCalledTimes(1);
    expect((abortRes.results as Array<Record<string, unknown>>).map((r) => r.outcome)).toEqual(['completed', 'skipped']);

    // Full McpServer round-trip extracts top-level ImageContent for each batch machine result
    computerUse.mockClear();
    const server = new McpServer({ name: 'test-cu-batch', version: '1' });
    registerMemoryMcpTools(server, caller(), { machineDeps });
    const client = new Client({ name: 'test-cu-client', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const mcpOut = await client.callTool({
        name: computerUseCall,
        arguments: {
          machines: ['2519154400', '7454097385'],
          tool: 'action_batch',
          arguments: {
            app: 'Settings',
            returnStateAfter: 'snapshot',
            steps: [{ tool: 'click', arguments: { x: 5, y: 5 } }],
          },
          maxConcurrency: 2,
        },
      });
      expect(mcpOut.isError).not.toBe(true);
      const content = mcpOut.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      expect(content.filter((c) => c.type === 'image')).toHaveLength(2);
      const summaryJson = JSON.parse(content[0]!.text!);
      expect(summaryJson.summary).toMatchObject({ total: 2, completed: 2 });
      expect(JSON.stringify(summaryJson.results)).not.toContain('ZmFrZQ==');

      // Single-machine text placeholder MUST omit imageIndex (backward compat), while batch keeps imageIndex
      const singleMcpOut = await client.callTool({
        name: computerUseCall,
        arguments: {
          machine: '2519154400',
          tool: 'action_batch',
          arguments: { app: 'Settings', returnStateAfter: 'snapshot', steps: [{ tool: 'click', arguments: { x: 5, y: 5 } }] },
        },
      });
      const singleContent = singleMcpOut.content as Array<{ type: string; text?: string }>;
      const singleJson = JSON.parse(singleContent[0]!.text!);
      const singlePlaceholder = singleJson.result.content.find((c: { type: string }) => c.type === 'image');
      expect(singlePlaceholder).toEqual({ type: 'image', mimeType: 'image/png', attached: true });
      expect('imageIndex' in singlePlaceholder).toBe(false);
      expect(summaryJson.results[0].result.content.find((c: { type: string }) => c.type === 'image')).toHaveProperty('imageIndex', 0);
      expect(summaryJson.results[1].result.content.find((c: { type: string }) => c.type === 'image')).toHaveProperty('imageIndex', 1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('preserves single-machine uncaught error wrapping while sanitizing batch throws, and dedupes nodeId/alias/local via resolved serverId', async () => {
    const throwingDeps: MachineToolDeps = {
      listMachines: async () => [],
      execRemote: async () => ({ outcome: 'completed' }),
      computerUseCall: vi.fn(async () => {
        throw new Error('upstream failed Authorization: Bearer sk-super-secret-token');
      }),
    };
    const errHandlers = createMemoryMcpToolHandlers(caller(), { machineDeps: throwingDeps });
    const directSingleErr = await errHandlers[computerUseCall]({ machine: '2519154400', tool: 'list_apps' }) as Record<string, unknown>;
    expect(directSingleErr).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.INTERNAL_ERROR });
    expect(directSingleErr.message).not.toContain('sk-super-secret-token');

    // Full wrapHandlers path maps single-machine throw to status=error / internal_error
    const errServer = new McpServer({ name: 'test-cu-err', version: '1' });
    registerMemoryMcpTools(errServer, caller(), { machineDeps: throwingDeps });
    const errClient = new Client({ name: 'test-cu-err-client', version: '1' });
    const [ea, eb] = InMemoryTransport.createLinkedPair();
    await Promise.all([errClient.connect(ea), errServer.connect(eb)]);
    try {
      const singleErr = await errClient.callTool({ name: computerUseCall, arguments: { machine: '2519154400', tool: 'list_apps' } });
      expect(singleErr.isError).toBe(true);
      const singleParsed = JSON.parse((singleErr.content[0] as { text: string }).text);
      expect(singleParsed).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.INTERNAL_ERROR });

      const batchErr = await errClient.callTool({ name: computerUseCall, arguments: { machines: ['2519154400'], tool: 'list_apps' } });
      expect(batchErr.isError).not.toBe(true);
      const batchParsed = JSON.parse((batchErr.content[0] as { text: string }).text);
      expect(batchParsed.results[0]).toMatchObject({ outcome: 'dispatched_no_result' });
      expect(batchParsed.results[0].diagnostic).not.toContain('sk-super-secret-token');
    } finally {
      await errClient.close();
      await errServer.close();
    }

    // Identity-based deduplication & target pinning with createDaemonMachineToolDeps
    const dispatchedTargets: string[] = [];
    const localRuns: string[] = [];
    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://worker.test', serverId: 'srv-host', token: 'tok' }),
      listMachines: async () => [
        { serverId: 'srv-host', nodeId: '9999999999', refName: 'host-alias', displayName: 'Host', os: 'linux', online: true, execEnabled: true, role: NODE_ROLE.CONTROLLED },
        { serverId: 'srv-same', nodeId: '2519154400', refName: 'mini-mac', displayName: 'Mini', os: 'macos', online: true, execEnabled: true, role: NODE_ROLE.CONTROLLED },
        { serverId: 'srv-amb1', nodeId: '1111111111', refName: 'dup-alias', displayName: 'Dup1', os: 'linux', online: true, execEnabled: true, role: NODE_ROLE.CONTROLLED },
        { serverId: 'srv-amb2', nodeId: '2222222222', refName: 'dup-alias', displayName: 'Dup2', os: 'linux', online: true, execEnabled: true, role: NODE_ROLE.CONTROLLED },
      ],
      localComputerUseCall: async ({ tool }) => {
        localRuns.push(tool);
        return { outcome: 'completed', result: { correlationId: 'corr_local_1', ok: true, tool, content: [], durationMs: 1 } };
      },
      computerUseCall: async ({ targetServerId, tool }) => {
        dispatchedTargets.push(targetServerId);
        return { outcome: 'completed', result: { correlationId: `corr_${targetServerId}`, ok: true, tool, content: [], durationMs: 1 } };
      },
    });
    const resolvedHandlers = createMemoryMcpToolHandlers(caller(), { machineDeps: deps });
    const dedupeRes = await resolvedHandlers[computerUseCall]({
      machines: ['2519154400', '^^(mini-mac)', 'local', '9999999999', '^^(host-alias)', 'missing-node', 'dup-alias'],
      tool: 'list_apps',
      maxConcurrency: 2,
    }) as Record<string, unknown>;
    expect(dispatchedTargets).toEqual(['srv-same']);
    expect(localRuns).toEqual(['list_apps']);
    expect(dedupeRes).toMatchObject({
      status: 'ok',
      batch: true,
      summary: { total: 4, completed: 2, notDispatched: 2, skipped: 0 },
    });
    expect((dedupeRes.results as Array<Record<string, unknown>>).map((r) => [r.machine, r.outcome, r.reason])).toEqual([
      ['2519154400', 'completed', undefined],
      ['local', 'completed', undefined],
      ['missing-node', 'not_dispatched', MCP_ERROR_REASONS.MACHINE_NOT_FOUND],
      ['dup-alias', 'not_dispatched', MCP_ERROR_REASONS.MACHINE_AMBIGUOUS],
    ]);

    localRuns.length = 0;
    const reverseHostFirst = await resolvedHandlers[computerUseCall]({
      machines: ['9999999999', 'local', '^^(host-alias)'],
      tool: 'list_apps',
    }) as Record<string, unknown>;
    expect(localRuns).toEqual(['list_apps']);
    expect(reverseHostFirst).toMatchObject({ status: 'ok', batch: true, summary: { total: 1, completed: 1 } });
  });

  it('scales guard timeout per HTTP wave and stops dispatching new batch targets after timeout/abort on direct and fallbackCall', async () => {
    // 5 serial targets @ 30s default -> waves=5 -> 5 * (30s + 45s) + 60s headroom = 435s (> 375s)
    const fiveSerialBudget = await resolveOperationGuardTimeoutMs(computerUseCall, [{
      machines: ['m1', 'm2', 'm3', 'm4', 'm5'],
      maxConcurrency: 1,
      tool: 'list_apps',
    }]);
    expect(fiveSerialBudget).toBe(435_000);

    vi.useFakeTimers();
    try {
      for (const mode of ['direct', 'fallback'] as const) {
        const dispatched: string[] = [];
        const abortedSignals: boolean[] = [];
        const stalledDeps: MachineToolDeps = {
          listMachines: async () => [],
          execRemote: async () => ({ outcome: 'completed' }),
          computerUseCall: vi.fn(({ machine, signal }) => new Promise((resolve) => {
            dispatched.push(machine);
            const idx = dispatched.length - 1;
            abortedSignals[idx] = Boolean(signal?.aborted);
            signal?.addEventListener('abort', () => {
              abortedSignals[idx] = true;
              resolve({ outcome: 'dispatched_no_result', diagnostic: 'aborted' });
            }, { once: true });
          })),
        };
        const guard = new MemoryMcpResourceGuard({ maxRssBytes: 512 * 1024 * 1024, requestTimeoutMs: 500, maxConcurrent: 4 });
        const stdioCaller: McpRuntimeCaller = { ...caller(), transport: 'stdio' };
        const mcpServer = createMemoryMcpServer(stdioCaller, { machineDeps: stalledDeps }, {}, {}, {
          toolCatalogMode: mode === 'fallback' ? 'dynamic' : 'static_full',
          resourceGuard: guard,
        });
        const mcpClient = new Client({ name: `test-timeout-${mode}`, version: '1' });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await Promise.all([mcpClient.connect(a), mcpServer.connect(b)]);
        try {
          const batchArgs = {
            machines: ['stall-1', 'after-timeout-2', 'after-timeout-3'],
            maxConcurrency: 1,
            continueOnError: true,
            tool: 'list_apps',
            timeoutMs: 1_000,
          };
          const pending = mode === 'direct'
            ? mcpClient.callTool({ name: computerUseCall, arguments: batchArgs }, undefined, { timeout: 600_000 })
            : mcpClient.callTool({
                name: MCP_TOOL_DISCOVERY_NAME,
                arguments: {
                  query: computerUseCall,
                  activate: true,
                  fallbackCall: { name: computerUseCall, arguments: batchArgs },
                },
              }, undefined, { timeout: 600_000 });
          await vi.waitFor(() => expect(dispatched).toEqual(['stall-1']));
          await vi.advanceTimersByTimeAsync(210_000);
          const timedOutRes = await pending;
          expect(timedOutRes.isError).toBe(true);
          expect(abortedSignals[0]).toBe(true);
          expect(dispatched).toEqual(['stall-1']);
        } finally {
          await mcpClient.close();
          await mcpServer.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts hung listMachines fetch inside real createDaemonMachineToolDeps + releases guard slot cleanly and forwards signal to local runner', async () => {
    const { createDaemonMachineToolDeps } = await import('../../src/daemon/machine-mcp-deps.js');
    const { listMachines } = await import('../../src/daemon/machine-exec-client.js');

    let observedFetchSignal: AbortSignal | undefined;
    let fetchRejectsOnAbort = false;
    const hangingFetch: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      observedFetchSignal = init?.signal as AbortSignal | undefined;
      observedFetchSignal?.addEventListener('abort', () => {
        fetchRejectsOnAbort = true;
        reject(new Error('fetch aborted'));
      }, { once: true });
    });

    const realDeps = createDaemonMachineToolDeps({
      loadCredential: async () => ({
        serverUrl: 'http://127.0.0.1:19999',
        serverId: 'srv-local',
        token: 'tok-local',
      }),
      listMachines: (opts) => listMachines({ ...opts, fetchImpl: hangingFetch }),
    });

    const guard = new MemoryMcpResourceGuard({ maxRssBytes: 512 * 1024 * 1024, requestTimeoutMs: 5_000, maxConcurrent: 1 });
    const mcpServer = createMemoryMcpServer({ ...caller(), transport: 'stdio' }, { machineDeps: realDeps }, {}, {}, {
      toolCatalogMode: 'static_full',
      resourceGuard: guard,
    });
    const mcpClient = new Client({ name: 'test-real-abort', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpClient.connect(a), mcpServer.connect(b)]);
    try {
      // 1. Pre-resolution listMachines hangs -> external AbortController aborts -> real fetch aborted & slot freed immediately
      const acList = new AbortController();
      setTimeout(() => acList.abort(), 50);
      const tList = Date.now();
      await expect(mcpClient.callTool({
        name: computerUseCall,
        arguments: { machines: ['7454097385'], tool: 'list_apps' },
      }, undefined, { signal: acList.signal, timeout: 10_000 })).rejects.toThrow();
      expect(Date.now() - tList).toBeLessThan(1_000);
      expect(observedFetchSignal?.aborted).toBe(true);
      expect(fetchRejectsOnAbort).toBe(true);
      await vi.waitFor(async () => {
        expect(await guard.run('verify-slot-after-list-abort', () => 'freed')).toBe('freed');
      }, { timeout: 300 });

      // 2. Guard slot (maxConcurrent: 1) is truly free and defaultLocalComputerUseCall forwards real AbortSignal into runComputerUseTool
      const acLocal = new AbortController();
      setTimeout(() => acLocal.abort(), 50);
      const tLocal = Date.now();
      await expect(mcpClient.callTool({
        name: computerUseCall,
        arguments: {
          machines: ['local'],
          tool: 'action_batch',
          arguments: { stopOnWindowChange: false, steps: [{ tool: 'sleep', arguments: { ms: 2_000 } }] },
        },
      }, undefined, { signal: acLocal.signal, timeout: 10_000 })).rejects.toThrow();
      expect(Date.now() - tLocal).toBeLessThan(1_000);
      await vi.waitFor(async () => {
        expect(await guard.run('verify-slot-after-local-abort', () => 'freed')).toBe('freed');
      }, { timeout: 300 });

      // 3. Direct resolveComputerUseTargets honors signal without waiting
      observedFetchSignal = undefined;
      fetchRejectsOnAbort = false;
      const acResolve = new AbortController();
      setTimeout(() => acResolve.abort(), 40);
      const resResolve = await realDeps.resolveComputerUseTargets!({ machines: ['7454097385'], signal: acResolve.signal });
      expect(resResolve).toMatchObject([{
        machine: '7454097385',
        canonicalKey: 'unresolved:7454097385',
        preflightError: {
          outcome: 'not_dispatched',
          reason: 'control_plane_unavailable',
          error: 'computer use call aborted',
        },
      }]);
      expect(observedFetchSignal?.aborted).toBe(true);
      expect(fetchRejectsOnAbort).toBe(true);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }

    // 4. Server-side MemoryMcpResourceGuard timeout also aborts hung listMachines fetch and immediately frees maxConcurrent: 1 slot
    observedFetchSignal = undefined;
    fetchRejectsOnAbort = false;
    const timeoutGuard = new MemoryMcpResourceGuard({ maxRssBytes: 512 * 1024 * 1024, requestTimeoutMs: 80, maxConcurrent: 1 });
    const mcpServerTimeout = createMemoryMcpServer({ ...caller(), transport: 'stdio' }, { machineDeps: realDeps }, {}, {}, {
      toolCatalogMode: 'static_full',
      resourceGuard: timeoutGuard,
    });
    const mcpClientTimeout = new Client({ name: 'test-real-timeout', version: '1.0.0' });
    const [ta, tb] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpClientTimeout.connect(ta), mcpServerTimeout.connect(tb)]);
    try {
      const tTimeout = Date.now();
      const timeoutRes = await mcpClientTimeout.callTool({
        name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
        arguments: {},
      });
      expect(Date.now() - tTimeout).toBeLessThan(1_000);
      expect((timeoutRes as { isError?: boolean }).isError).toBe(true);
      expect(JSON.stringify(timeoutRes)).toContain('memory_mcp_request_timeout');
      expect(observedFetchSignal?.aborted).toBe(true);
      expect(fetchRejectsOnAbort).toBe(true);
      await vi.waitFor(async () => {
        expect(await timeoutGuard.run('verify-slot-after-server-timeout', () => 'freed')).toBe('freed');
      }, { timeout: 300 });

      observedFetchSignal = undefined;
      fetchRejectsOnAbort = false;
      const tDirectTimeout = Date.now();
      await expect(timeoutGuard.run(
        computerUseCall,
        (guardSignal) => realDeps.computerUseCall!({ machines: ['7454097385'], tool: 'list_apps', signal: guardSignal }),
        80,
      )).rejects.toThrow('memory_mcp_request_timeout');
      expect(Date.now() - tDirectTimeout).toBeLessThan(1_000);
      expect(observedFetchSignal?.aborted).toBe(true);
      expect(fetchRejectsOnAbort).toBe(true);
      await vi.waitFor(async () => {
        expect(await timeoutGuard.run('verify-slot-after-cuc-timeout', () => 'freed')).toBe('freed');
      }, { timeout: 300 });
    } finally {
      await mcpClientTimeout.close();
      await mcpServerTimeout.close();
    }
  });
});
