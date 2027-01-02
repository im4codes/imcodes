import { readFileSync } from 'node:fs';
import { SEND_COMMAND_ERRORS, SEND_COMMAND_HOOK_PATH } from '../../shared/send-command-mode.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MCP_INJECTED_EXECUTION_BLOCK,
  MCP_INJECTED_SCHEMA_DIALECT,
  MCP_TOOL_SURFACE_AUTHORED_BUDGET_BYTES,
  MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES,
  MCP_TOOL_SURFACE_RAW_BUDGET_BYTES,
  mcpToolSurfaceBytes,
  projectAuthoredMcpToolSurface,
} from '../../shared/mcp-tool-surface-budget.js';
import {
  MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
  MCP_TOOL_DISCOVERY_DESCRIPTION,
  MCP_TOOL_DISCOVERY_NAME,
  MCP_TOOL_GROUPS,
} from '../../shared/mcp-tool-discovery.js';
import { MEMORY_MCP_SERVER_INSTRUCTIONS } from '../../shared/mcp-tool-distribution.js';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MEMORY_MCP_ENV_KEYS, buildMemoryMcpServerEnv } from '../../shared/memory-mcp-env.js';
import { IMPORTANT_MEMORY_MCP_TOOL } from '../../shared/important-memory.js';
import { MEMORY_MCP_TOOL_NAME_LIST, MEMORY_MCP_TOOL_NAMES, RETIRED_MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { DELIVERABLE_MCP_TOOL_NAME_LIST } from '../../shared/deliverables.js';
import { RECENT_TOPIC_MCP_TOOL_NAME_LIST } from '../../shared/recent-topics.js';
import { WORK_REPORT_MCP_TOOL_NAME_LIST } from '../../shared/work-reports.js';
import { WORK_PLAN_MCP_TOOL_NAME_LIST } from '../../shared/work-plans.js';
import { MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST } from '../../shared/mobile-assistant.js';
import { LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL } from '../../shared/local-preview-bookmarks.js';
import { MINI_APPS_MCP_TOOL } from '../../shared/mini-apps.js';
import { ORG_UNIT_MCP_TOOL } from '../../shared/org-units.js';
import { ALIAS_MCP_TOOLS } from '../../shared/alias-types.js';
import { MESSAGE_PIN_MCP_TOOLS } from '../../shared/message-pins.js';
import { CAPABILITY_MCP_TOOL_NAMES } from '../../shared/capability-management.js';
import { VOICE_HOTWORDS_MCP_TOOLS } from '../../shared/voice-hotwords.js';
import { P2P_MCP_TOOL_NAME_LIST } from '../../shared/p2p-mcp-tools.js';
import { SUPERVISION_MCP_TOOLS } from '../../shared/supervision-mcp-tools.js';
import { AGENT_DELEGATION_REPLY_ERRORS, buildAgentDelegationSenderLine } from '../../shared/agent-delegation.js';
import {
  createMemoryMcpServerFromEnv,
  createMemoryMcpServer,
  createResourceOwnerHookWithEpochRefresh,
  mergeDefaultToolDeps,
  postHookSend,
  resolveOperationGuardTimeoutMs,
} from '../../src/daemon/memory-mcp-server.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { MemoryMcpResourceGuard } from '../../src/daemon/memory-mcp-resource-guard.js';
import {
  MEMORY_MCP_WATCHDOG,
  SESSION_RESOURCE_OWNER_ENV,
} from '../../shared/session-resource-lifecycle.js';
import { MEMORY_MCP_DAEMON_RPC_PATH } from '../../shared/memory-mcp-daemon-rpc.js';
import { DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR } from '../../src/daemon/memory-mcp-error-codes.js';
import {
  SHARED_MACHINE_AUTHORITY_HOOK_PATH,
  SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
} from '../../shared/shared-machine-authority.js';
import { deterministicSendMessageId, createSendDispatchId } from '../../shared/send-message-id.js';
import {
  getTransportQueueStore,
  resetTransportQueueStoreForTests,
} from '../../src/daemon/transport-queue-store.js';
import { drainResend, enqueueResend, getResendEntries } from '../../src/daemon/transport-resend-queue.js';

// Hoisted mock: prove the production run-authoritative limit resolver is wired
// into the composed deps WITHOUT a manual inject. A tight cap=1 (distinct from
// the cap=3 default) lets the assertion confirm the daemon resolver — not a
// default — is what backs the merged `resolveExecutionCloneLimits`.
vi.mock('../../src/daemon/execution-clone-limits-resolver.js', () => ({
  resolveExecutionCloneLimitsForParentRun: vi.fn(() => ({
    enabled: false,
    maxParallelClones: 1,
    maxQueuedClones: 1,
    cloneHardTimeoutMs: 1000,
    cloneRetentionMs: 1000,
  })),
}));

const namespace = { scope: 'user_private', userId: 'user-1', projectId: 'repo-1' };

async function writeSessionStore(home: string, options: { includeLatePeer?: boolean; includeForeignBrain?: boolean } = {}): Promise<void> {
  const imcodesDir = join(home, '.imcodes');
  await mkdir(imcodesDir, { recursive: true });
  const now = Date.now();
  await writeFile(join(imcodesDir, 'sessions.json'), JSON.stringify({
    sessions: {
      deck_proj_brain: {
        name: 'deck_proj_brain',
        projectName: 'proj',
        role: 'brain',
        agentType: 'codex-sdk',
        projectDir: join(home, 'proj'),
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: now,
        updatedAt: now,
        runtimeType: 'transport',
      },
      deck_sub_worker: {
        name: 'deck_sub_worker',
        projectName: 'proj',
        role: 'w1',
        agentType: 'codex-sdk',
        projectDir: join(home, 'proj'),
        state: 'idle',
        restarts: 0,
        restartTimestamps: [],
        createdAt: now,
        updatedAt: now,
        parentSession: 'deck_proj_brain',
        runtimeType: 'transport',
        label: 'Worker',
      },
      deck_sub_peer: {
        name: 'deck_sub_peer',
        projectName: 'proj',
        role: 'w1',
        agentType: 'claude-code-sdk',
        projectDir: join(home, 'proj'),
        state: 'idle',
        activeModel: 'claude-opus-4-8',
        requestedModel: 'opus',
        modelDisplay: 'claude-opus-4-8',
        restarts: 0,
        restartTimestamps: [],
        createdAt: now,
        updatedAt: now,
        parentSession: 'deck_proj_brain',
        runtimeType: 'transport',
        label: 'Peer',
      },
      ...(options.includeLatePeer ? {
        deck_sub_late: {
          name: 'deck_sub_late',
          projectName: 'proj',
          role: 'w1',
          agentType: 'gemini-sdk',
          projectDir: join(home, 'proj'),
          state: 'idle',
          restarts: 0,
          restartTimestamps: [],
          createdAt: now,
          updatedAt: now,
          parentSession: 'deck_proj_brain',
          runtimeType: 'transport',
          label: 'Late',
        },
      } : {}),
      ...(options.includeForeignBrain ? {
        deck_other_brain: {
          name: 'deck_other_brain',
          projectName: 'other',
          role: 'brain',
          agentType: 'codex-sdk',
          projectDir: join(home, 'other'),
          state: 'idle',
          restarts: 0,
          restartTimestamps: [],
          createdAt: now,
          updatedAt: now,
          runtimeType: 'transport',
          label: 'OtherBrain',
        },
      } : {}),
    },
  }), 'utf8');
}

async function writeWorkerSessionIdentity(
  home: string,
  identity: { sessionInstanceId: string; runtimeEpoch: string },
  state: 'idle' | 'stopped' = 'idle',
): Promise<void> {
  const imcodesDir = join(home, '.imcodes');
  await mkdir(imcodesDir, { recursive: true });
  const now = Date.now();
  await writeFile(join(imcodesDir, 'sessions.json'), JSON.stringify({
    sessions: {
      deck_sub_worker: {
        name: 'deck_sub_worker',
        projectName: 'proj',
        role: 'w1',
        agentType: 'codex-sdk',
        projectDir: join(home, 'proj'),
        state,
        restarts: 0,
        restartTimestamps: [],
        createdAt: now,
        updatedAt: now,
        parentSession: 'deck_proj_brain',
        runtimeType: 'transport',
        label: 'Worker',
        ...identity,
      },
    },
  }), 'utf8');
}

function mcpEnv(home: string): Record<string, string | undefined> {
  return buildMemoryMcpServerEnv({
    [MEMORY_MCP_ENV_KEYS.USER_ID]: 'user-1',
    [MEMORY_MCP_ENV_KEYS.NAMESPACE]: JSON.stringify(namespace),
    [MEMORY_MCP_ENV_KEYS.SESSION_NAME]: 'deck_sub_worker',
    [MEMORY_MCP_ENV_KEYS.PROJECT_NAME]: 'proj',
    [MEMORY_MCP_ENV_KEYS.PROJECT_ROOT]: join(home, 'proj'),
    [MEMORY_MCP_ENV_KEYS.SERVER_ID]: 'srv-1',
  }, {
    PATH: process.env.PATH,
    HOME: home,
  });
}

function mcpEnvWithResourceOwner(
  home: string,
  identity: { sessionInstanceId: string; runtimeEpoch: string },
): Record<string, string | undefined> {
  return {
    ...mcpEnv(home),
    [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: identity.sessionInstanceId,
    [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: identity.runtimeEpoch,
  };
}

async function callLazyTool(client: Client, name: string, args: Record<string, unknown>) {
  const activation = await client.callTool({
    name: MCP_TOOL_DISCOVERY_NAME,
    arguments: { query: name },
  });
  expect(activation.isError).not.toBe(true);
  return client.callTool({ name, arguments: args });
}

describe('memory MCP stdio server', () => {
  it('starts with local defaults when env identity is absent and rejects invalid namespace', async () => {
    expect(createMemoryMcpServerFromEnv({ env: {} }).isConnected()).toBe(false);
    expect(() => createMemoryMcpServerFromEnv({
      env: {
        [MEMORY_MCP_ENV_KEYS.USER_ID]: 'user-1',
        [MEMORY_MCP_ENV_KEYS.NAMESPACE]: '{not-json',
      },
    })).toThrow('must be valid JSON');
  });

  it('creates a valid server without requiring a local bound-user check', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-mcp-bound-'));
    process.env.IMCODES_SERVER_CONFIG_PATH = join(dir, 'server.json');
    await writeFile(process.env.IMCODES_SERVER_CONFIG_PATH, JSON.stringify({ serverId: 'srv-local' }), 'utf8');
    try {
      const server = createMemoryMcpServerFromEnv({
        env: {
          [MEMORY_MCP_ENV_KEYS.USER_ID]: 'user-1',
          [MEMORY_MCP_ENV_KEYS.NAMESPACE]: JSON.stringify(namespace),
        },
      });
      expect(server.isConnected()).toBe(false);
    } finally {
      delete process.env.IMCODES_SERVER_CONFIG_PATH;
    }
  });

  it('honors the static-full host contract on the initial standard tools/list', async () => {
    const env = mcpEnv('/tmp');
    env[MEMORY_MCP_ENV_KEYS.TOOL_CATALOG_MODE] = 'static_full';
    const server = createMemoryMcpServerFromEnv({ env });
    const client = new Client({ name: 'static-full-host-test', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL);
      expect(names).toContain(MEMORY_MCP_TOOL_NAMES.LIST_MACHINES);
      expect(names).not.toContain(SUPERVISION_MCP_TOOLS.RECOVER);
    } finally {
      await client.close();
    }
  });

  it('preserves one stdio generation and its full catalog across recoverable CPU and RSS overload', async () => {
    let rss = 1;
    const guard = new MemoryMcpResourceGuard({
      maxConcurrent: 2,
      maxRssBytes: 100,
      requestTimeoutMs: 1_000,
      memoryUsage: () => ({ rss }),
      cpuStrikeLimit: 2,
      cpuRecoveryWindowLimit: 2,
    });
    const listMachines = vi.fn(async () => [{
      name: '1472527657', online: true, execEnabled: true, role: 'controlled' as const,
    }]);
    const sendFileToMachine = vi.fn(async () => ({
      ok: true as const,
      remotePath: 'C:\\tmp\\payload.bin',
      attachmentId: 'attachment-1',
      size: 7,
      transport: 'relay' as const,
    }));
    const caller: McpRuntimeCaller = {
      transport: 'stdio',
      userId: 'user-1',
      namespace,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectRoot: '/tmp/proj',
      serverId: 'srv-1',
      providerId: 'codex-sdk',
    };
    const server = createMemoryMcpServer(caller, {
      machineDeps: {
        listMachines,
        execRemote: vi.fn(async () => ({ outcome: 'not_dispatched' as const })),
        sendFileToMachine,
      },
    }, {}, {}, { resourceGuard: guard, toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'memory-mcp-overload-recovery-test', version: '0.1.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      const initialCatalog = (await client.listTools()).tools.map((tool) => tool.name);
      expect(initialCatalog).toEqual(expect.arrayContaining([
        MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
        MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
      ]));

      guard.observeCpuWindow(950_000, 1_000);
      guard.observeCpuWindow(960_000, 1_000);
      const cpuRejected = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
        arguments: {},
      });
      expect(cpuRejected.isError).toBe(true);
      expect(JSON.stringify(cpuRejected.content)).toContain('memory_mcp_cpu_overload');
      expect(listMachines).not.toHaveBeenCalled();

      guard.observeCpuWindow(10_000, 1_000);
      guard.observeCpuWindow(10_000, 1_000);
      await expect(client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
        arguments: {},
      })).resolves.toMatchObject({
        isError: false,
        structuredContent: { status: 'ok' },
      });

      rss = 101;
      const rssRejected = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
        arguments: { machine: '1472527657', sourcePath: '/tmp/payload.bin' },
      });
      expect(rssRejected.isError).toBe(true);
      expect(JSON.stringify(rssRejected.content)).toContain('memory_mcp_memory_limit');
      expect(sendFileToMachine).not.toHaveBeenCalled();

      rss = 1;
      await expect(client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
        arguments: { machine: '1472527657', sourcePath: '/tmp/payload.bin' },
      })).resolves.toMatchObject({
        isError: false,
        structuredContent: { status: 'ok', machine: '1472527657' },
      });
      expect(sendFileToMachine).toHaveBeenCalledOnce();
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(initialCatalog);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('uses the transfer budget instead of the ordinary MCP timeout for send_file_to_machine', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-mcp-transfer-timeout-'));
    const sourcePath = join(dir, 'payload.bin');
    await writeFile(sourcePath, Buffer.alloc(1024));
    const guard = new MemoryMcpResourceGuard({
      maxConcurrent: 2,
      maxRssBytes: Number.MAX_SAFE_INTEGER,
      requestTimeoutMs: 1,
      memoryUsage: () => ({ rss: 1 }),
    });
    const caller: McpRuntimeCaller = {
      transport: 'stdio', userId: 'user-1', namespace, sessionName: 'deck_proj_brain',
      projectName: 'proj', projectRoot: '/tmp/proj', serverId: 'srv-1', providerId: 'codex-sdk',
    };
    const sendFileToMachine = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: true as const, remotePath: '/staging/payload.bin', attachmentId: 'a'.repeat(32), size: 1024, transport: 'relay' as const };
    });
    const server = createMemoryMcpServer(caller, {
      machineDeps: {
        listMachines: async () => [],
        execRemote: async () => ({ outcome: 'completed' as const }),
        sendFileToMachine,
      },
    }, {}, {}, { resourceGuard: guard, toolCatalogMode: 'static_full' });
    const client = new Client({ name: 'memory-mcp-transfer-timeout-test', version: '0.1.0' }, {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      await expect(client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
        arguments: { machine: '1472527657', sourcePath },
      })).resolves.toMatchObject({ isError: false, structuredContent: { status: 'ok', transport: 'relay' } });
      expect(sendFileToMachine).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('gives shell_session1 and exec_remote 1800s default / 3600s max guard headroom past 120s without aborting', async () => {
    expect(await resolveOperationGuardTimeoutMs(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, [{}], 120_000)).toBe(1_860_000);
    expect(await resolveOperationGuardTimeoutMs(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, [{ timeoutMs: 3_600_000 }], 120_000)).toBe(3_660_000);
    expect(await resolveOperationGuardTimeoutMs(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, [{ tool: 'shell_session1' }], 120_000)).toBe(1_860_000);
    expect(await resolveOperationGuardTimeoutMs(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, [{ tool: 'shell_session1', timeoutMs: 3_600_000 }], 120_000)).toBe(3_660_000);
    expect(await resolveOperationGuardTimeoutMs(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, [{ tool: 'click' }], 120_000)).toBe(120_000);
    expect(await resolveOperationGuardTimeoutMs(MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY, [{}], 120_000)).toBeUndefined();
    expect(await resolveOperationGuardTimeoutMs(MCP_TOOL_DISCOVERY_NAME, [{ query: 'computer_use_call' }], 120_000)).toBeUndefined();
    expect(await resolveOperationGuardTimeoutMs(MCP_TOOL_DISCOVERY_NAME, [{
      query: 'computer_use_call',
      activate: false,
      fallbackCall: { name: 'computer_use_call', arguments: { machine: '1472527657', tool: 'shell_session1' } },
    }], 120_000)).toBeUndefined();
    expect(await resolveOperationGuardTimeoutMs(MCP_TOOL_DISCOVERY_NAME, [{
      query: 'computer_use_call',
      fallbackCall: { name: 'computer_use_call', arguments: { machine: '1472527657', tool: 'shell_session1' } },
    }], 120_000)).toBe(1_860_000);
    expect(await resolveOperationGuardTimeoutMs(MCP_TOOL_DISCOVERY_NAME, [{
      query: 'exec_remote',
      fallbackCall: { name: 'exec_remote', arguments: { machine: '1472527657', command: 'make', timeoutMs: 3_600_000 } },
    }], 120_000)).toBe(3_660_000);

    vi.useFakeTimers();
    try {
      const guard = new MemoryMcpResourceGuard({
        maxConcurrent: 4,
        maxRssBytes: Number.MAX_SAFE_INTEGER,
        requestTimeoutMs: 120_000,
        memoryUsage: () => ({ rss: 1 }),
      });
      const caller: McpRuntimeCaller = {
        transport: 'stdio', userId: 'user-1', namespace, sessionName: 'deck_proj_brain',
        projectName: 'proj', projectRoot: '/tmp/proj', serverId: 'srv-1', providerId: 'codex-sdk',
      };
      let resolveShell!: () => void;
      let resolveExec!: () => void;
      const computerUseCall = vi.fn(() => new Promise<{ outcome: 'completed'; result: { correlationId: string; ok: boolean; tool: 'shell_session1'; content: Array<{ type: 'text'; text: string }>; durationMs: number } }>((resolve) => {
        resolveShell = () => resolve({
          outcome: 'completed',
          result: { correlationId: 'corr-1234', ok: true, tool: 'shell_session1', content: [{ type: 'text', text: 'built' }], durationMs: 200_000 },
        });
      }));
      const execRemote = vi.fn(() => new Promise<{ outcome: 'completed'; ok: boolean; exitCode: number; stdout: string; stderr: string; timedOut: boolean; truncated: boolean; durationMs: number }>((resolve) => {
        resolveExec = () => resolve({ outcome: 'completed', ok: true, exitCode: 0, stdout: 'done', stderr: '', timedOut: false, truncated: false, durationMs: 200_000 });
      }));
      const server = createMemoryMcpServer(caller, {
        machineDeps: {
          listMachines: async () => [],
          execRemote,
          computerUseCall,
        },
      }, {}, {}, { resourceGuard: guard, toolCatalogMode: 'static_full' });
      const client = new Client({ name: 'memory-mcp-long-exec-timeout-test', version: '0.1.0' }, {});
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
        const shellCall = client.callTool(
          {
            name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
            arguments: { machine: '1472527657', tool: 'shell_session1', arguments: { command: 'xcodebuild' } },
          },
          undefined,
          { timeout: 300_000 },
        );
        const remoteCall = client.callTool(
          {
            name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
            arguments: { machine: '1472527657', command: 'make build' },
          },
          undefined,
          { timeout: 300_000 },
        );
        // Advance past the old 120s guard default: neither call may be aborted
        await vi.advanceTimersByTimeAsync(200_000);
        resolveShell();
        resolveExec();
        await expect(shellCall).resolves.toMatchObject({ isError: false, structuredContent: { outcome: 'completed' } });
        await expect(remoteCall).resolves.toMatchObject({ isError: false, structuredContent: { outcome: 'completed', exitCode: 0 } });
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends guard timeout for mcp_tool_search exact fallbackCall to long machine tools while keeping ordinary discovery at 120s', async () => {
    vi.useFakeTimers();
    try {
      const guard = new MemoryMcpResourceGuard({
        maxConcurrent: 6,
        maxRssBytes: Number.MAX_SAFE_INTEGER,
        requestTimeoutMs: 120_000,
        memoryUsage: () => ({ rss: 1 }),
      });
      const caller: McpRuntimeCaller = {
        transport: 'stdio', userId: 'user-1', namespace, sessionName: 'deck_proj_brain',
        projectName: 'proj', projectRoot: '/tmp/proj', serverId: 'srv-1', providerId: 'codex-sdk',
      };
      let resolveShell!: () => void;
      const computerUseCall = vi.fn(() => new Promise<{ outcome: 'completed'; result: { correlationId: string; ok: boolean; tool: 'shell_session1'; content: Array<{ type: 'text'; text: string }>; durationMs: number } }>((resolve) => {
        resolveShell = () => resolve({
          outcome: 'completed',
          result: { correlationId: 'corr-fb-1234', ok: true, tool: 'shell_session1', content: [{ type: 'text', text: 'fallback-built' }], durationMs: 200_000 },
        });
      }));
      const server = createMemoryMcpServer(caller, {
        machineDeps: {
          listMachines: async () => [],
          execRemote: async () => ({ outcome: 'completed' as const, ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1 }),
          computerUseCall,
        },
      }, {}, {}, { resourceGuard: guard, toolCatalogMode: 'dynamic' });
      const client = new Client({ name: 'memory-mcp-fallback-timeout-test', version: '0.1.0' }, {});
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
        const fallbackCall = client.callTool(
          {
            name: MCP_TOOL_DISCOVERY_NAME,
            arguments: {
              query: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
              fallbackCall: {
                name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
                arguments: { machine: '1472527657', tool: 'shell_session1', arguments: { command: 'xcodebuild' } },
              },
            },
          },
          undefined,
          { timeout: 300_000 },
        );
        // Advance past the outer 120s discovery default: fallbackCall must not abort
        await vi.advanceTimersByTimeAsync(200_000);
        resolveShell();
        await expect(fallbackCall).resolves.toMatchObject({ isError: false, structuredContent: { outcome: 'completed' } });
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists the registered shared tools over stdio and does not leak secret env', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-mcp-stdio-'));
    const serverConfigPath = join(dir, 'server.json');
    await writeFile(serverConfigPath, JSON.stringify({ serverId: 'srv-local' }), 'utf8');

    const env = buildMemoryMcpServerEnv({
      [MEMORY_MCP_ENV_KEYS.USER_ID]: 'user-1',
      [MEMORY_MCP_ENV_KEYS.NAMESPACE]: JSON.stringify(namespace),
      [MEMORY_MCP_ENV_KEYS.SESSION_NAME]: 'deck_proj_brain',
      [MEMORY_MCP_ENV_KEYS.PROJECT_NAME]: 'proj',
      [MEMORY_MCP_ENV_KEYS.PROJECT_ROOT]: dir,
      [MEMORY_MCP_ENV_KEYS.SERVER_ID]: 'srv-1',
    }, {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      IMCODES_SERVER_TOKEN: 'server-secret',
      OPENAI_API_KEY: 'api-secret',
    });
    env.IMCODES_SERVER_CONFIG_PATH = serverConfigPath;

    const client = new Client({ name: 'memory-mcp-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env,
      stderr: 'pipe',
    });

    try {
      await client.connect(transport);
      const bootstrap = await client.listTools();
      // Core tools must be usable WITHOUT a discovery round-trip; only the long
      // tail is hidden. Asserting the exact set both ways keeps this honest: a
      // shrunken allowlist and a leaked non-core tool both fail here.
      const bootstrapNames = bootstrap.tools.map((tool) => tool.name).sort();
      expect(bootstrapNames).toEqual([MCP_TOOL_DISCOVERY_NAME, ...MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE].sort());
      expect(bootstrap.tools).toHaveLength(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE.length + 1);
      expect(new Set(bootstrapNames).size).toBe(bootstrapNames.length);
      expect(bootstrapNames).not.toContain(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE);
      expect(bootstrapNames).not.toContain(MEMORY_MCP_TOOL_NAMES.LIST_MACHINES);
      expect(bootstrapNames).not.toContain(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL);
      expect(bootstrapNames).toContain(MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES);
      expect(bootstrapNames).toEqual(expect.arrayContaining([
        MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_LIST,
        MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_SET,
        MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_REMOVE,
        MEMORY_MCP_TOOL_NAMES.VERIFICATION_MACHINE_VERIFY,
      ]));
      expect(bootstrapNames).toEqual(expect.arrayContaining([
        MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
        MEMORY_MCP_TOOL_NAMES.CRON_LIST,
        MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
        MEMORY_MCP_TOOL_NAMES.CRON_DELETE,
      ]));
      expect(bootstrapNames).toContain(MEMORY_MCP_TOOL_NAMES.PAIR_CREATE);
      expect(bootstrapNames).toContain(MEMORY_MCP_TOOL_NAMES.SESSION_RESTART);
      expect(bootstrapNames).toContain(MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY);
      expect(bootstrapNames).toEqual(expect.arrayContaining(Object.values(ALIAS_MCP_TOOLS)));
      expect(bootstrapNames).toEqual(expect.arrayContaining([
        MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF,
      ]));
      expect(bootstrapNames).toContain(MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY);
      expect(mcpToolSurfaceBytes(bootstrap.tools)).toBeLessThanOrEqual(MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES);
      expect(client.getInstructions()).toBe(MEMORY_MCP_SERVER_INSTRUCTIONS);
      expect(client.getInstructions()?.length).toBeLessThanOrEqual(240);
      expect(client.getInstructions()).toContain('[CloudDoc: <name> | id=<docId>]');
      const bootstrapDescriptions = bootstrap.tools.map((tool) => tool.description ?? '').join('\n');
      expect(bootstrapDescriptions.split(MCP_TOOL_DISCOVERY_DESCRIPTION)).toHaveLength(2);
      expect(bootstrapDescriptions.match(/mcp_tool_search/g)).toHaveLength(1);

      const wildcard = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: '*' },
      });
      expect(wildcard).toMatchObject({
        isError: true,
        structuredContent: { status: 'error', reason: 'validation_failed' },
      });

      // Build the aggregate budget fixture by visiting bounded groups one at a
      // time. No connection ever receives the full long-tail catalog.
      const collected = new Map(bootstrap.tools.map((tool) => [tool.name, tool]));
      for (const group of MCP_TOOL_GROUPS) {
        const publication = await client.callTool({
          name: MCP_TOOL_DISCOVERY_NAME,
          arguments: { query: `group:${group.id}` },
        });
        expect(publication.isError).not.toBe(true);
        const bounded = await client.listTools();
        for (const tool of bounded.tools) collected.set(tool.name, tool);
        const nonCore = bounded.tools.filter((tool) => (
          tool.name !== MCP_TOOL_DISCOVERY_NAME
          && !MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE.includes(tool.name)
        ));
        expect(nonCore.every((tool) => group.tools.includes(tool.name))).toBe(true);
      }
      const listed = { tools: [...collected.values()] };
      const listedNames = listed.tools.map((tool) => tool.name);
      const retiredMemorySet = new Set<string>(RETIRED_MEMORY_MCP_TOOL_NAMES);
      const expectedFullNames = new Set([
        MCP_TOOL_DISCOVERY_NAME,
        ...MEMORY_MCP_TOOL_NAME_LIST.filter((name) => !retiredMemorySet.has(name)),
        IMPORTANT_MEMORY_MCP_TOOL,
        ...Object.values(ALIAS_MCP_TOOLS),
        ...Object.values(MESSAGE_PIN_MCP_TOOLS),
        ...DELIVERABLE_MCP_TOOL_NAME_LIST,
        ...RECENT_TOPIC_MCP_TOOL_NAME_LIST,
        ...WORK_REPORT_MCP_TOOL_NAME_LIST,
        ...WORK_PLAN_MCP_TOOL_NAME_LIST,
        ...MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST,
        LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
        MINI_APPS_MCP_TOOL,
        ORG_UNIT_MCP_TOOL,
        ...Object.values(VOICE_HOTWORDS_MCP_TOOLS),
        ...P2P_MCP_TOOL_NAME_LIST,
        ...CAPABILITY_MCP_TOOL_NAMES,
      ]);
      expect(new Set(listedNames)).toEqual(expectedFullNames);
      expect(listedNames).toContain(MCP_TOOL_DISCOVERY_NAME);
      expect(listedNames).toContain(IMPORTANT_MEMORY_MCP_TOOL);
      for (const retiredName of RETIRED_MEMORY_MCP_TOOL_NAMES) {
        expect(listedNames).not.toContain(retiredName);
      }
      // Active memory tools plus the full alias CRUD tool set share the same server surface.
      expect(listedNames).toEqual(
        expect.arrayContaining(MEMORY_MCP_TOOL_NAME_LIST.filter((name) => !retiredMemorySet.has(name))),
      );
      expect(listedNames).toEqual(expect.arrayContaining([
        ALIAS_MCP_TOOLS.RESOLVE,
        ALIAS_MCP_TOOLS.LIST,
        ALIAS_MCP_TOOLS.SAVE,
        ALIAS_MCP_TOOLS.DELETE,
      ]));
      // Legacy supervision schemas remain available only for historical/internal
      // decoding; the live MCP surface must not publish them.
      expect(listedNames).not.toContain(MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE);
      expect(listedNames).not.toContain(MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT);
      const sendSchema = listed.tools.find(
        (tool) => tool.name === MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE,
      )?.inputSchema as { properties?: { task?: { properties?: Record<string, unknown> } } } | undefined;
      expect(sendSchema?.properties?.task?.properties).toHaveProperty('assignmentId');
      for (const tool of listed.tools) {
        expect(tool.description).toBeTruthy();
        // The protocol name already identifies the tool; repeating it as title
        // costs prompt tokens without adding model-visible semantics.
        expect(tool.title).toBeUndefined();
      }
      // Provider tokenizers differ, so enforce the stable serialized payload
      // size here. This keeps the fixed tools/list prompt bounded while
      // allowing the complete message-pin CRUD/search schemas.
      // Explicit-path machine file-transfer tools plus the strict structured
      // peer-audit reply envelope, recurring-cron completion policy, and the
      // four unified capability-management contracts add safety contracts to
      // the fixed surface. Keep explicit headroom bounded rather than silently
      // dropping those schemas from managed providers.
      // DUAL ACCOUNTING. See shared/mcp-tool-surface-budget.ts.
      //
      // Raw is the literal wire payload. Authored is raw minus the only two
      // shapes the SDK/JSON-Schema layer injects for us and that registerTool
      // gives no supported way to suppress. Both are bounded, so neither
      // authored growth nor protocol growth can hide behind the other.
      const raw = mcpToolSurfaceBytes(listed.tools);
      const { authored, removed } = projectAuthoredMcpToolSurface(listed.tools);
      const authoredBytes = mcpToolSurfaceBytes(authored);

      // Every exclusion must be one of the two KNOWN injected forms. This is
      // what stops the projection from becoming a way to make the number go
      // down by quietly dropping real authored content.
      expect(removed.length).toBeGreaterThan(0);
      for (const entry of removed) {
        expect(['$schema', 'execution']).toContain(entry.key);
        if (entry.key === '$schema') expect(entry.value).toBe(MCP_INJECTED_SCHEMA_DIALECT);
        else expect(entry.value).toEqual(MCP_INJECTED_EXECUTION_BLOCK);
      }
      // Aggregate backstop: the projection may only remove what those two
      // shapes actually cost. A projection that stripped anything else would
      // push authoredBytes below this floor.
      const injectedBytes = raw - authoredBytes;
      expect(injectedBytes).toBe(removed.reduce(
        (sum, entry) => sum + JSON.stringify({ [entry.key]: entry.value }).length - 1,
        0,
      ));

      expect(raw).toBeLessThanOrEqual(MCP_TOOL_SURFACE_RAW_BUDGET_BYTES);
      expect(authoredBytes).toBeLessThanOrEqual(MCP_TOOL_SURFACE_AUTHORED_BUDGET_BYTES);
      expect(JSON.stringify(listed)).not.toContain('server-secret');
      expect(JSON.stringify(listed)).not.toContain('api-secret');
    } finally {
      await client.close();
    }

    expect(readFileSync(serverConfigPath, 'utf8')).not.toContain('userId');
  });

  it('keeps the real stdio child and initial catalog alive after the RSS watchdog samples overload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'imcodes-mcp-rss-overload-'));
    const serverConfigPath = join(dir, 'server.json');
    await writeFile(serverConfigPath, JSON.stringify({ serverId: 'srv-local' }), 'utf8');
    const env = buildMemoryMcpServerEnv({
      [MEMORY_MCP_ENV_KEYS.USER_ID]: 'user-1',
      [MEMORY_MCP_ENV_KEYS.NAMESPACE]: JSON.stringify(namespace),
      [MEMORY_MCP_ENV_KEYS.SESSION_NAME]: 'deck_proj_brain',
      [MEMORY_MCP_ENV_KEYS.PROJECT_NAME]: 'proj',
      [MEMORY_MCP_ENV_KEYS.PROJECT_ROOT]: dir,
      [MEMORY_MCP_ENV_KEYS.SERVER_ID]: 'srv-1',
    }, {
      PATH: process.env.PATH,
      HOME: dir,
      IMCODES_SERVER_CONFIG_PATH: serverConfigPath,
      IMCODES_MEMORY_MCP_MAX_RSS_BYTES: '1',
      [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'instance-rss-watchdog',
      [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-rss-watchdog',
    });
    const client = new Client({ name: 'memory-mcp-rss-watchdog-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: env as Record<string, string>,
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const initialPid = transport.pid;
      expect(initialPid).toEqual(expect.any(Number));
      const initialCatalog = (await client.listTools()).tools.map((tool) => tool.name);
      expect(initialCatalog).toContain(MCP_TOOL_DISCOVERY_NAME);
      await new Promise((resolve) => setTimeout(resolve, MEMORY_MCP_WATCHDOG.SAMPLE_INTERVAL_MS + 250));
      expect(transport.pid).toBe(initialPid);
      expect(() => process.kill(initialPid!, 0)).not.toThrow();
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(initialCatalog);
    } finally {
      await client.close();
    }
  }, MEMORY_MCP_WATCHDOG.SAMPLE_INTERVAL_MS + 10_000);

  it('lists tools over stdio without identity env', async () => {
    const client = new Client({ name: 'memory-mcp-local-default-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
      },
      stderr: 'pipe',
    });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const listedNames = listed.tools.map((tool) => tool.name);
      expect(listedNames).toEqual(expect.arrayContaining([MCP_TOOL_DISCOVERY_NAME, ...MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE]));
    } finally {
      await client.close();
    }
  });

  it('activates only matching tools and replaces the previous lazy result set', async () => {
    const client = new Client({ name: 'memory-mcp-lazy-tools-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      stderr: 'pipe',
    });

    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([MCP_TOOL_DISCOVERY_NAME, ...MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE]));

      const sendSearch = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE },
      });
      expect(sendSearch.structuredContent).toMatchObject({ activated: [MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE] });
      // Replacement applies to the DISCOVERED tail only: core tools are never
      // retired by a later search, or an agent would lose delegation mid-workflow.
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
        MCP_TOOL_DISCOVERY_NAME,
        ...MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE,
      ].sort());

      // Replacement is observable between two lazy tools: activate one, then
      // search another and require the first to be retired.
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL },
      });
      const cronSearch = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES },
      });
      expect(cronSearch.structuredContent).toMatchObject({
        activated: expect.arrayContaining([MEMORY_MCP_TOOL_NAMES.LIST_MACHINES]),
      });
      const cronNames = (await client.listTools()).tools.map((tool) => tool.name);
      expect(cronNames).toContain(MCP_TOOL_DISCOVERY_NAME);
      expect(cronNames).toContain(MEMORY_MCP_TOOL_NAMES.LIST_MACHINES);
      // send_message and send_im_message are core, so they survive an unrelated search.
      expect(cronNames).toContain(MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE);
      expect(cronNames).toContain(MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE);
      // ...while the previously discovered lazy tool is retired as designed.
      expect(cronNames).not.toContain(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL);
      // Cached self-wakeup loops survive every replacement without searching.
      expect(cronNames).toEqual(expect.arrayContaining([
        MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF,
      ]));
    } finally {
      await client.close();
    }
  });

  it('previews and atomically activates a named group for multiple authoritative calls', async () => {
    const client = new Client({ name: 'memory-mcp-group-activation-test', version: '0.1.0' }, {});
    const server = createMemoryMcpServer({
      transport: 'in_process',
      userId: 'user-1',
      namespace,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectRoot: '/tmp/proj',
    }, {}, {
      listAliases: vi.fn(async () => ({ status: 'ok' as const, aliases: [] })),
      listPins: vi.fn(async () => ({ status: 'ok' as const, pins: [] })),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      const publish = vi.spyOn(server, 'sendToolListChanged');

      // Aliases are core and callable before any discovery round-trip; only
      // the pin half of this compatibility group starts hidden.
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(ALIAS_MCP_TOOLS.LIST);
      await expect(client.callTool({ name: ALIAS_MCP_TOOLS.LIST, arguments: {} })).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ status: 'ok' }),
      });
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(MESSAGE_PIN_MCP_TOOLS.LIST);

      const preview = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:aliases-pins', activate: false },
      });
      expect(preview.structuredContent).toMatchObject({
        status: 'ok',
        activated: [],
        activatedGroups: [],
        groups: [expect.objectContaining({
          id: 'aliases-pins', name: 'aliases-pins', toolCount: 8,
          active: true, published: false, direct: false,
          tools: expect.arrayContaining([ALIAS_MCP_TOOLS.LIST, MESSAGE_PIN_MCP_TOOLS.LIST]),
        })],
      });
      expect(JSON.stringify(preview.structuredContent)).not.toMatch(/inputSchema|properties|additionalProperties/);
      expect(publish).not.toHaveBeenCalled();

      const activation = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:aliases-pins' },
      });
      expect(activation.structuredContent).toMatchObject({
        status: 'ok',
        activatedGroups: ['aliases-pins'],
        activated: expect.arrayContaining([
          ALIAS_MCP_TOOLS.LIST, ALIAS_MCP_TOOLS.RESOLVE,
          MESSAGE_PIN_MCP_TOOLS.LIST, MESSAGE_PIN_MCP_TOOLS.SAVE,
        ]),
        groups: [expect.objectContaining({ id: 'aliases-pins', toolCount: 8, active: true })],
      });
      expect(publish).toHaveBeenCalledTimes(1);

      await expect(client.callTool({ name: ALIAS_MCP_TOOLS.LIST, arguments: {} })).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ status: 'ok' }),
      });
      await expect(client.callTool({ name: MESSAGE_PIN_MCP_TOOLS.LIST, arguments: {} })).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ status: 'ok', pins: [] }),
      });

      // Re-publishing an unchanged exact selector repairs hosts that missed a
      // prior invalidation without broadening the bounded view.
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:aliases-pins' },
      });
      expect(publish).toHaveBeenCalledTimes(2);

      const replacement = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:scheduling' },
      });
      expect(replacement.structuredContent).toMatchObject({
        activatedGroups: ['scheduling'],
        groups: [expect.objectContaining({ id: 'scheduling', toolCount: 11, active: true })],
      });
      expect(publish).toHaveBeenCalledTimes(3);
      const replacementNames = (await client.listTools()).tools.map((tool) => tool.name);
      expect(replacementNames).toEqual(expect.arrayContaining([
        MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES,
        MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF,
        MEMORY_MCP_TOOL_NAMES.CRON_CREATE,
        MEMORY_MCP_TOOL_NAMES.CRON_LIST,
        MEMORY_MCP_TOOL_NAMES.CRON_UPDATE,
        MEMORY_MCP_TOOL_NAMES.CRON_DELETE,
      ]));
      expect(replacementNames).toContain(ALIAS_MCP_TOOLS.LIST);
      expect(replacementNames).not.toContain(MESSAGE_PIN_MCP_TOOLS.LIST);
      await expect(client.callTool({ name: ALIAS_MCP_TOOLS.LIST, arguments: {} })).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ status: 'ok' }),
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('matches task phrases to groups and fails closed for unknown or unauthorized groups', async () => {
    const client = new Client({ name: 'memory-mcp-group-authority-test', version: '0.1.0' }, {});
    const server = createMemoryMcpServer({
      transport: 'in_process',
      userId: 'user-1',
      namespace,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectRoot: '/tmp/proj',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      expect(MCP_TOOL_GROUPS.every((group) => group.summary.length <= 180)).toBe(true);

      const phrase = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'scheduled work', activate: false },
      });
      expect(phrase.structuredContent).toMatchObject({
        groups: [expect.objectContaining({ id: 'scheduling', toolCount: 11 })],
      });

      const unknown = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:not-real' },
      });
      expect(unknown).toMatchObject({ isError: true, structuredContent: {
        status: 'error', reason: 'validation_failed',
      } });

      // The capability group exists, but an unbound node registers none of its
      // members. Group discovery must neither disclose nor manufacture them.
      const unauthorized = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:capability-management' },
      });
      expect(unauthorized.structuredContent).toMatchObject({
        status: 'ok', activated: [], activatedGroups: [],
        groups: [expect.objectContaining({
          id: 'capability-management', toolCount: 0, tools: [], active: false,
        })],
      });
      expect((await client.callTool({ name: 'capability_install', arguments: {} })).isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('atomically activates a hidden tool, preserves handler scope, and rejects unknown or unavailable tools', async () => {
    const client = new Client({ name: 'memory-mcp-activation-authority-test', version: '0.1.0' }, {});
    const server = createMemoryMcpServer({
      transport: 'in_process',
      userId: 'user-1',
      namespace,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectRoot: '/tmp/proj',
    }, {}, {
      listPins: vi.fn(async () => ({ status: 'ok' as const, pins: [] })),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

      const activation = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: MESSAGE_PIN_MCP_TOOLS.LIST },
      });
      expect(activation.structuredContent).toMatchObject({
        status: 'ok',
        activated: [MESSAGE_PIN_MCP_TOOLS.LIST],
        matches: [expect.objectContaining({ name: MESSAGE_PIN_MCP_TOOLS.LIST, active: true })],
      });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(MESSAGE_PIN_MCP_TOOLS.LIST);
      await expect(client.callTool({ name: MESSAGE_PIN_MCP_TOOLS.LIST, arguments: {} })).resolves.toMatchObject({
        isError: false,
        structuredContent: expect.objectContaining({ status: 'ok' }),
      });

      const unknown = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'definitely_not_an_imcodes_tool' },
      });
      expect(unknown.structuredContent).toMatchObject({ status: 'ok', matches: [], activated: [] });
      const unknownCall = await client.callTool({ name: 'definitely_not_an_imcodes_tool', arguments: {} });
      expect(unknownCall.isError).toBe(true);

      // Capability tools are not even registered without an authorized node
      // service. Discovery cannot manufacture authority or a callable schema.
      const unauthorized = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'capability_install' },
      });
      expect(unauthorized.structuredContent).toMatchObject({ status: 'ok', matches: [], activated: [] });
      const unauthorizedCall = await client.callTool({ name: 'capability_install', arguments: {} });
      expect(unauthorizedCall.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  // Must observe a NON-core tool: core tools are already enabled at bootstrap, so
  // activating one is a no-op and emits no tools/list_changed at all.
  // Blind spot in the original lazy-tools change: nothing covered what happens
  // when a client calls a tool WITHOUT searching first. That is the exact path a
  // cached tool list or a hard-coded call takes, so both outcomes are pinned.
  it('serves core tools without discovery and rejects a hidden one', async () => {
    const client = new Client({ name: 'memory-mcp-no-discovery-test', version: '0.1.0' }, {});
    const server = createMemoryMcpServer({
      transport: 'in_process',
      userId: 'user-1',
      namespace,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectRoot: '/tmp/proj',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      // Core: callable with no discovery round-trip at all.
      const core = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS,
        arguments: {},
      });
      expect(core.isError).not.toBe(true);
      // Non-core: still hidden, and the failure is explicit rather than silent.
      const hidden = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
        arguments: {},
      });
      // Surfaces as an error RESULT, not a thrown rejection: a caller that
      // ignores isError would read this as success, which is why it is pinned.
      expect(hidden.isError).toBe(true);
      expect(JSON.stringify(hidden.content)).toMatch(/disabled/i);
    } finally {
      await client.close();
    }
  });

  it('publishes a refreshed tool list when discovery changes the active set', async () => {
    let resolveChanged: ((names: string[]) => void) | undefined;
    const changed = new Promise<string[]>((resolve) => { resolveChanged = resolve; });
    const client = new Client({ name: 'memory-mcp-list-changed-test', version: '0.1.0' }, {
      listChanged: {
        tools: {
          debounceMs: 0,
          onChanged: (error, tools) => {
            if (!error && tools?.some((tool) => tool.name === MEMORY_MCP_TOOL_NAMES.LIST_MACHINES)) {
              resolveChanged?.(tools.map((tool) => tool.name));
            }
          },
        },
      },
    });
    const server = createMemoryMcpServer({
      transport: 'in_process',
      userId: 'user-1',
      namespace,
      sessionName: 'deck_proj_brain',
      projectName: 'proj',
      projectRoot: '/tmp/proj',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES },
      });
      await expect(changed).resolves.toEqual(expect.arrayContaining([
        MCP_TOOL_DISCOVERY_NAME,
        MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
      ]));
    } finally {
      await client.close();
    }
  });

  it('retires supervision_task_recover on an existing connection without a host relist', async () => {
    const recover = vi.fn(() => ({ ok: true as const, value: { status: 'recovered' } }));
    const registry = {
      getStatus: vi.fn(() => 'cancelled'),
      applyIntent: vi.fn(),
      list: vi.fn(() => []),
      get: vi.fn(() => ({ taskId: 'task-1', projectName: 'proj', assignments: [] })),
      recover,
      housekeeping: vi.fn(() => ({})),
    };
    const client = new Client({ name: 'supervision-self-refresh-test', version: '0.1.0' });
    const server = createMemoryMcpServer({
      transport: 'in_process', userId: 'user-1', namespace,
      sessionName: 'deck_proj_brain', projectName: 'proj', projectRoot: '/tmp/proj',
    }, {}, {}, { registry, isAdmin: () => true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(SUPERVISION_MCP_TOOLS.RECOVER);
      const search = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: SUPERVISION_MCP_TOOLS.RECOVER },
      });
      expect(search).toMatchObject({ isError: true });
      expect(JSON.stringify(search)).toMatch(/retired/i);
      const direct = await client.callTool({ name: SUPERVISION_MCP_TOOLS.RECOVER, arguments: {} });
      expect(direct).toMatchObject({ isError: true });
      expect(recover).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('loads persisted sessions before serving scoped send targets over stdio', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-session-store-'));
    await writeSessionStore(home);

    const client = new Client({ name: 'memory-mcp-send-target-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });

    try {
      await client.connect(transport);
      const result = await callLazyTool(client, 'send_list_targets', {});
      expect(result.structuredContent).toMatchObject({
        status: 'ok',
        items: [
          expect.objectContaining({ target: 'deck_proj_brain' }),
          expect.objectContaining({
            target: 'deck_sub_peer',
            label: 'Peer',
            model: 'claude-opus-4-8',
            activeModel: 'claude-opus-4-8',
            requestedModel: 'opus',
          }),
        ],
      });
      expect(JSON.stringify(result.structuredContent)).not.toContain('deck_sub_worker');

      await writeSessionStore(home, { includeLatePeer: true });
      const refreshed = await callLazyTool(client, 'send_list_targets', { query: 'Late' });
      expect(refreshed.structuredContent).toMatchObject({
        status: 'ok',
        items: [expect.objectContaining({ target: 'deck_sub_late', label: 'Late' })],
      });
    } finally {
      await client.close();
    }
  });

  it('dispatches send_message through the daemon hook server from stdio MCP', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-hook-send-'));
    await writeSessionStore(home);
    const hookBodies: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/send') {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        hookBodies.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body.deliveryMode === 'queue'
          ? { ok: true, queued: true, target: body.to }
          : { ok: true, delivered: true, target: body.to }));
      });
    });

    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
    await writeFile(join(home, '.imcodes', 'hook-port'), String(address.port), 'utf8');

    const client = new Client({ name: 'memory-mcp-hook-send-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });

    try {
      await client.connect(transport);
      const result = await callLazyTool(client, 'send_message', {
          target: 'deck_sub_peer',
          message: 'hello from stdio mcp',
      });

      expect(result.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_peer', status: 'delivered' })],
      });
      expect(hookBodies).toEqual([{
        from: 'deck_sub_worker',
        to: 'deck_sub_peer',
        message: `${buildAgentDelegationSenderLine('deck_sub_worker', 'Worker')}\n\nhello from stdio mcp`,
        depth: 0,
        deliveryMode: 'append',
      }]);

      const queuedResult = await callLazyTool(client, 'send_message', {
          target: 'deck_sub_peer',
          message: 'queue this from stdio mcp',
          deliveryMode: 'queue',
      });
      expect(queuedResult.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_peer', status: 'queued' })],
      });
      expect(hookBodies.at(-1)).toEqual({
        from: 'deck_sub_worker',
        to: 'deck_sub_peer',
        message: `${buildAgentDelegationSenderLine('deck_sub_worker', 'Worker')}\n\nqueue this from stdio mcp`,
        depth: 0,
        deliveryMode: 'queue',
      });

      await writeSessionStore(home, { includeLatePeer: true });
      const refreshedSend = await callLazyTool(client, 'send_message', {
          target: 'deck_sub_late',
          message: 'hello late peer',
      });
      expect(refreshedSend.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_late', status: 'delivered' })],
      });
      expect(hookBodies.at(-1)).toMatchObject({
        from: 'deck_sub_worker',
        to: 'deck_sub_late',
        message: `${buildAgentDelegationSenderLine('deck_sub_worker', 'Worker')}\n\nhello late peer`,
        depth: 0,
      });

      const emergencySend = await callLazyTool(client, 'send_message', {
        target: 'deck_sub_peer',
        message: 'urgent emergency steer',
        emergency: true,
      });
      expect(emergencySend.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_peer', status: 'delivered' })],
      });
      expect(hookBodies.at(-1)).toMatchObject({
        from: 'deck_sub_worker',
        to: 'deck_sub_peer',
        message: `${buildAgentDelegationSenderLine('deck_sub_worker', 'Worker')}\n\nurgent emergency steer`,
        depth: 0,
        deliveryMode: 'append',
        emergency: true,
      });

      const aliasSend = await client.callTool({
        name: MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE,
        arguments: {
          target: 'deck_sub_peer',
          message: 'hello from send_im_message alias',
        },
      });
      expect(aliasSend.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_peer', status: 'delivered' })],
      });
      expect(hookBodies.at(-1)).toEqual({
        from: 'deck_sub_worker',
        to: 'deck_sub_peer',
        message: `${buildAgentDelegationSenderLine('deck_sub_worker', 'Worker')}\n\nhello from send_im_message alias`,
        depth: 0,
        deliveryMode: 'append',
      });
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('send_message command=true posts the exact text to the dedicated /send-command hook path, and refuses (not wraps) against an older daemon', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-hook-command-'));
    await writeSessionStore(home);
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    let olderDaemon = false;
    const hookServer = createServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        seen.push({ url: req.url ?? '', body: raw ? JSON.parse(raw) as Record<string, unknown> : {} });
        if (req.url === SEND_COMMAND_HOOK_PATH && !olderDaemon) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, delivered: true, target: 'deck_sub_peer' }));
          return;
        }
        // An older daemon knows only /send and answers every other route with an empty 404.
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
    await writeFile(join(home, '.imcodes', 'hook-port'), String(address.port), 'utf8');

    const client = new Client({ name: 'memory-mcp-hook-command-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const raw = '  \n/compact 第二行 ✓\n ';
      const ok = await callLazyTool(client, 'send_message', { target: 'deck_sub_peer', message: raw, command: true });
      expect(ok.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_peer', status: 'delivered' })],
      });
      expect(seen).toEqual([{
        url: SEND_COMMAND_HOOK_PATH,
        body: { from: 'deck_sub_worker', to: 'deck_sub_peer', message: raw.trim(), depth: 0, deliveryMode: 'append' },
      }]);

      olderDaemon = true;
      seen.length = 0;
      const refused = await callLazyTool(client, 'send_message', { target: 'deck_sub_peer', message: '/compact', command: true });
      expect(JSON.stringify(refused.structuredContent ?? refused)).toContain(SEND_COMMAND_ERRORS.UNSUPPORTED_DAEMON);
      expect(seen.map((entry) => entry.url)).toEqual([SEND_COMMAND_HOOK_PATH]);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('stdio send_message & send_im_message reject cross-project by default with force=true hint and forward force:true to /send and /send-command', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-cross-force-'));
    await writeSessionStore(home, { includeForeignBrain: true });
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || (req.url !== '/send' && req.url !== SEND_COMMAND_HOOK_PATH)) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        seen.push({ url: req.url ?? '', body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, delivered: true, target: body.to }));
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP address');
    await writeFile(join(home, '.imcodes', 'hook-port'), String(address.port), 'utf8');

    const client = new Client({ name: 'memory-mcp-cross-force-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const denied = await callLazyTool(client, 'send_message', {
        target: 'deck_other_brain',
        message: 'blocked by default',
      });
      expect(denied.structuredContent).toMatchObject({ status: 'error', reason: 'identity_rejected' });
      expect(JSON.stringify(denied.structuredContent ?? denied)).toContain('force=true');
      expect(seen).toEqual([]);

      const forced = await callLazyTool(client, 'send_im_message', {
        target: 'deck_other_brain',
        message: 'cross alert',
        force: true,
      });
      expect(forced.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_other_brain', status: 'delivered' })],
      });

      const forcedCmd = await callLazyTool(client, 'send_message', {
        target: 'deck_other_brain',
        message: ' /status ',
        command: true,
        force: true,
      });
      expect(forcedCmd.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_other_brain', status: 'delivered' })],
      });

      expect(seen).toHaveLength(2);
      expect(seen[0]).toEqual({
        url: '/send',
        body: expect.objectContaining({ from: 'deck_sub_worker', to: 'deck_other_brain', force: true }),
      });
      expect(seen[1]).toEqual({
        url: SEND_COMMAND_HOOK_PATH,
        body: { from: 'deck_sub_worker', to: 'deck_other_brain', message: '/status', depth: 0, force: true, deliveryMode: 'append' },
      });
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('submits peer_audit_reply to dedicated ingress with the runtime-bound sender header', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-audit-reply-'));
    await writeSessionStore(home);
    const received: Array<{ body: Record<string, unknown>; sender?: string }> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/audit-reply') {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        received.push({
          body,
          sender: typeof req.headers['x-imcodes-session'] === 'string' ? req.headers['x-imcodes-session'] : undefined,
        });
        if (body.assignmentId === 'supervision_assignment_rejected_1') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: false,
            error: 'assignment_mismatch',
            message: 'audit assignment binding rejected: assignmentId actual="supervision_assignment_rejected_1"',
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
    await writeFile(join(home, '.imcodes', 'hook-port'), String(address.port), 'utf8');
    const client = new Client({ name: 'memory-mcp-audit-reply-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const validReply = {
          taskId: 'supervision_task_12345678',
          assignmentId: 'supervision_assignment_12345678',
          attemptId: 'attempt_12345678',
          revision: 'revision_12345678',
          receiptKind: 'final',
          verdict: 'PASS',
          findings: 'Focused checks passed.',
          validations: [{ kind: 'test', label: 'focused', outcome: 'passed', summary: '12 passed' }],
      };
      for (const missing of ['taskId', 'assignmentId', 'revision'] as const) {
        const incomplete: Record<string, unknown> = { ...validReply };
        delete incomplete[missing];
        const rejected = await client.callTool({ name: 'peer_audit_reply', arguments: incomplete });
        expect(rejected).toMatchObject({ isError: true });
      }
      expect(received).toEqual([]);
      const result = await callLazyTool(client, 'peer_audit_reply', validReply);
      expect(result.structuredContent).toEqual({ status: 'ok', accepted: true });
      expect(received).toEqual([{
        sender: 'deck_sub_worker',
        body: expect.objectContaining({
          version: 'peer_audit_reply_v1',
          taskId: 'supervision_task_12345678',
          assignmentId: 'supervision_assignment_12345678',
          attemptId: 'attempt_12345678',
          revision: 'revision_12345678',
          receiptKind: 'final',
        }),
      }]);
      const rejected = await callLazyTool(client, 'peer_audit_reply', {
        ...validReply,
        assignmentId: 'supervision_assignment_rejected_1',
      });
      expect(rejected.structuredContent).toMatchObject({
        status: 'error',
        reason: 'identity_rejected',
        message: expect.stringContaining('assignmentId actual="supervision_assignment_rejected_1"'),
      });
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('submits delegation_reply to dedicated ingress with the runtime-bound sender header', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-delegation-reply-'));
    await writeSessionStore(home);
    const received: Array<{ body: Record<string, unknown>; sender?: string }> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/delegation-reply') {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        received.push({
          body: JSON.parse(raw) as Record<string, unknown>,
          sender: typeof req.headers['x-imcodes-session'] === 'string' ? req.headers['x-imcodes-session'] : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          delivered: false,
          pending: true,
          reason: AGENT_DELEGATION_REPLY_ERRORS.DELIVERY_PENDING,
        }));
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
    await writeFile(join(home, '.imcodes', 'hook-port'), String(address.port), 'utf8');
    const client = new Client({ name: 'memory-mcp-delegation-reply-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });
    try {
      await client.connect(transport);
      const result = await callLazyTool(client, 'delegation_reply', {
          delegationId: 'delegation_identity_1234567890',
          result: 'Completed with exact evidence.',
      });
      expect(result.structuredContent).toEqual({
        status: 'ok',
        accepted: true,
        delivered: false,
        pending: true,
      });
      expect(received).toEqual([{
        sender: 'deck_sub_worker',
        body: {
          version: 'agent_delegation_reply_v1',
          delegationId: 'delegation_identity_1234567890',
          result: 'Completed with exact evidence.',
        },
      }]);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('bounds a delegation hook request when the daemon accepts the socket but never replies', async () => {
    const hookServer = createServer((_req, _res) => {
      // Deliberately leave the response open: this is the daemon-side hang
      // that previously left the MCP tool running until the user pressed Stop.
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
    try {
      await expect(postHookSend(
        address.port,
        { result: 'done' },
        '/delegation-reply',
        'deck_sub_worker',
        25,
      )).rejects.toThrow('hook request timed out after 25ms');
    } finally {
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('keeps listed send targets usable across a transient empty session-store refresh', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-send-stable-'));
    await writeSessionStore(home);
    const hookBodies: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/sessions/live') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          sessions: [
            { name: 'deck_sub_worker', state: 'idle', live: true },
            { name: 'deck_sub_peer', state: 'idle', live: true },
          ],
        }));
        return;
      }
      if (req.method !== 'POST' || req.url !== '/send') {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        hookBodies.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body.deliveryMode === 'queue'
          ? { ok: true, queued: true, target: body.to }
          : { ok: true, delivered: true, target: body.to }));
      });
    });

    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address();
    if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
    await writeFile(join(home, '.imcodes', 'hook-port'), String(address.port), 'utf8');

    const client = new Client({ name: 'memory-mcp-stable-send-target-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/index.ts', 'memory', 'mcp'],
      cwd: process.cwd(),
      env: mcpEnv(home),
      stderr: 'pipe',
    });

    try {
      await client.connect(transport);
      const listed = await callLazyTool(client, 'send_list_targets', { query: 'claude-opus' });
      expect(listed.structuredContent).toMatchObject({
        status: 'ok',
        items: [expect.objectContaining({
          target: 'deck_sub_peer',
          label: 'Peer',
          model: 'claude-opus-4-8',
        })],
      });

      await writeFile(join(home, '.imcodes', 'sessions.json'), JSON.stringify({ sessions: {} }), 'utf8');

      const sent = await callLazyTool(client, 'send_message', {
          target: 'deck_sub_peer',
          message: 'hello after transient empty store',
      });

      expect(sent.structuredContent).toMatchObject({
        status: 'accepted',
        deliveries: [expect.objectContaining({ target: 'deck_sub_peer', status: 'delivered' })],
      });
      expect(hookBodies).toEqual([{
        from: 'deck_sub_worker',
        to: 'deck_sub_peer',
        message: `${buildAgentDelegationSenderLine('deck_sub_worker', 'Worker')}\n\nhello after transient empty store`,
        depth: 0,
        deliveryMode: 'append',
      }]);
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe('mergeDefaultToolDeps per-field composition', () => {
  const caller: McpRuntimeCaller = {
    userId: 'user-1',
    namespace: namespace as McpRuntimeCaller['namespace'],
    sessionName: 'deck_sub_worker',
    projectName: 'proj',
    projectRoot: '/tmp/proj',
    serverId: 'srv-1',
    transport: 'stdio',
  };

  it('composes default cancelSession, capability + limit resolvers when only dispatchMessage is injected', () => {
    const dispatchSpy = vi.fn(async () => {});
    const merged = mergeDefaultToolDeps(caller, {
      // ONLY a custom dispatcher — no cancelSession, no resolveExecutionCloneLimits,
      // no isExecutionCloneCapabilityEnabled. The old early-return dropped all three.
      sendDeps: { dispatchMessage: dispatchSpy },
    });

    // The injected dispatcher must be the one preserved (not clobbered by the default).
    expect(merged.sendDeps?.dispatchMessage).toBe(dispatchSpy);

    // ...and the other three production defaults must STILL compose.
    expect(typeof merged.sendDeps?.cancelSession).toBe('function');
    expect(typeof merged.sendDeps?.resolveExecutionCloneLimits).toBe('function');
    expect(typeof merged.sendDeps?.isExecutionCloneCapabilityEnabled).toBe('function');
    expect(merged.capabilityService).toBeDefined();

    // The composed limit resolver is backed by the daemon resolver (mocked cap=1),
    // proving it is wired without a manual inject.
    expect(merged.sendDeps?.resolveExecutionCloneLimits?.('run-x')).toMatchObject({
      maxParallelClones: 1,
    });
  });

  it('keeps capability management absent when the scoped daemon identity is unavailable', () => {
    const merged = mergeDefaultToolDeps({ ...caller, serverId: null }, {});
    expect(merged.capabilityService).toBeUndefined();
  });

  it('enables daemon-shared memory workers only for an exact runtime owner', () => {
    const owner = {
      sessionName: 'deck_sub_worker',
      sessionInstanceId: 'instance-1',
      runtimeEpoch: 'epoch-1',
    };
    const merged = mergeDefaultToolDeps(caller, {}, owner);
    expect(typeof merged.invokeDaemonMemoryTool).toBe('function');

    const standalone = mergeDefaultToolDeps(caller, {}, null);
    expect(standalone.invokeDaemonMemoryTool).toBeUndefined();
  });

  it('durably queues an exact recipient-bound transport continuation while the hook is absent', async () => {
    resetTransportQueueStoreForTests();
    const messageId = deterministicSendMessageId('hook-outage-supervision-continuation');
    const target = {
      name: 'deck_sub_peer',
      projectName: 'proj',
      role: 'w1' as const,
      agentType: 'claude-code-sdk' as const,
      runtimeType: 'transport' as const,
      projectDir: '/tmp/proj',
      state: 'idle' as const,
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      sessionInstanceId: 'peer-instance',
      runtimeEpoch: 'peer-epoch',
    };
    const resolveHookPort = vi.fn(async () => null);
    const merged = mergeDefaultToolDeps(caller, {}, null, { resolveHookPort });
    const options = {
      dispatchId: createSendDispatchId(),
      messageId,
      deliveryMode: 'append' as const,
      supervision: { taskId: 'tsk_exact', assignmentId: 'asg_exact' },
    };

    try {
      await expect(merged.sendDeps?.dispatchMessage?.(target, 'continue exact work', options))
        .resolves.toBe('queued');
      // An unknown-result replay carrying the same authoritative message id is
      // idempotent in SQLite and cannot create a second eventual dispatch.
      await expect(merged.sendDeps?.dispatchMessage?.(target, 'continue exact work', options))
        .resolves.toBe('queued');
      await expect(merged.sendDeps?.dispatchMessage?.(target, 'different bytes', options))
        .rejects.toThrow('idempotency_conflict');
      await expect(merged.sendDeps?.dispatchMessage?.({
        ...target,
        runtimeEpoch: 'replacement-epoch',
      }, 'continue exact work', options)).rejects.toThrow('idempotency_conflict');

      const snapshot = getTransportQueueStore().readSnapshot(target.name);
      expect(snapshot.pendingMessageEntries).toEqual([
        expect.objectContaining({
          clientMessageId: messageId,
          commandId: messageId,
          status: 'queued',
        }),
      ]);
      expect(getTransportQueueStore().queueBelongsTo(target.name, {
        sessionInstanceId: target.sessionInstanceId,
        runtimeEpoch: target.runtimeEpoch,
      })).toBe(true);
      expect(getResendEntries(target.name)).toEqual([]);
      // The stdio process is never an in-memory queue owner. This exact replay
      // models the daemon's later SQLite rehydration before its owned drain.
      expect(enqueueResend(target.name, {
        recipient: {
          sessionInstanceId: target.sessionInstanceId,
          runtimeEpoch: target.runtimeEpoch,
        },
        text: 'continue exact work',
        commandId: messageId,
        clientMessageId: messageId,
        deliveryMode: 'append',
        queuedAt: Date.now(),
      }).accepted).toBe(true);
      const delivered = vi.fn(async () => undefined);
      await expect(drainResend(target.name, delivered, undefined, undefined, undefined, {
        sessionInstanceId: target.sessionInstanceId,
        runtimeEpoch: target.runtimeEpoch,
      })).resolves.toBe(1);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(getResendEntries(target.name)).toEqual([]);
      // A retry after daemon-owned finalization uses the exact recipient-bound
      // delivery tombstone and must neither requeue nor redeliver the write.
      await expect(merged.sendDeps?.dispatchMessage?.(target, 'continue exact work', options))
        .resolves.toBe('sent');
      expect(getTransportQueueStore().readSnapshot(target.name).pendingMessageEntries).toEqual([]);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(resolveHookPort).toHaveBeenCalledTimes(5);
    } finally {
      resetTransportQueueStoreForTests();
    }
  });

  it('keeps non-append, unbound, and process sends fail-closed while the hook is absent', async () => {
    resetTransportQueueStoreForTests();
    const merged = mergeDefaultToolDeps(caller, {}, null, {
      resolveHookPort: async () => null,
    });
    const target = {
      name: 'deck_sub_process', projectName: 'proj', role: 'w1' as const,
      agentType: 'claude-code' as const, runtimeType: 'process' as const,
      projectDir: '/tmp/proj', state: 'idle' as const, restarts: 0,
      restartTimestamps: [], createdAt: 1, updatedAt: 1,
      sessionInstanceId: 'process-instance', runtimeEpoch: 'process-epoch',
    };
    const base = {
      dispatchId: createSendDispatchId(),
      messageId: deterministicSendMessageId('hook-outage-rejected'),
    };
    try {
      await expect(merged.sendDeps?.dispatchMessage?.(target, 'process send', {
        ...base,
        deliveryMode: 'append',
        supervision: { taskId: 'tsk_exact', assignmentId: 'asg_exact' },
      })).rejects.toThrow('daemon hook server is unavailable');
      await expect(merged.sendDeps?.dispatchMessage?.({
        ...target,
        name: 'deck_sub_transport',
        agentType: 'codex-sdk',
        runtimeType: 'transport',
      }, 'ordinary send', base)).rejects.toThrow('daemon hook server is unavailable');
      expect(getTransportQueueStore().readSnapshot(target.name).pendingMessageEntries).toEqual([]);
      expect(getTransportQueueStore().readSnapshot('deck_sub_transport').pendingMessageEntries).toEqual([]);
    } finally {
      resetTransportQueueStoreForTests();
    }
  });

  it('fails recoverably instead of growing the cross-process durable fallback past its hard cap', async () => {
    resetTransportQueueStoreForTests();
    const merged = mergeDefaultToolDeps(caller, {}, null, {
      resolveHookPort: async () => null,
    });
    const target = {
      name: 'deck_sub_bounded', projectName: 'proj', role: 'w1' as const,
      agentType: 'codex-sdk' as const, runtimeType: 'transport' as const,
      projectDir: '/tmp/proj', state: 'idle' as const, restarts: 0,
      restartTimestamps: [], createdAt: 1, updatedAt: 1,
      sessionInstanceId: 'bounded-instance', runtimeEpoch: 'bounded-epoch',
    };
    try {
      for (let index = 0; index < 10; index += 1) {
        await expect(merged.sendDeps?.dispatchMessage?.(target, `message-${index}`, {
          dispatchId: createSendDispatchId(),
          messageId: deterministicSendMessageId(`hook-outage-cap-${index}`),
          deliveryMode: 'append',
          supervision: { taskId: 'tsk_exact', assignmentId: 'asg_exact' },
        })).resolves.toBe('queued');
      }
      await expect(merged.sendDeps?.dispatchMessage?.(target, 'overflow', {
        dispatchId: createSendDispatchId(),
        messageId: deterministicSendMessageId('hook-outage-cap-overflow'),
        deliveryMode: 'append',
        supervision: { taskId: 'tsk_exact', assignmentId: 'asg_exact' },
      })).rejects.toThrow('capacity_exhausted');
      expect(getTransportQueueStore().readSnapshot(target.name).pendingMessageEntries).toHaveLength(10);
      expect(getResendEntries(target.name)).toEqual([]);
    } finally {
      resetTransportQueueStoreForTests();
    }
  });

  it('preserves upstream shared machine authority in durable private resend material', () => {
    resetTransportQueueStoreForTests();
    const recipient = { sessionInstanceId: 'authority-instance', runtimeEpoch: 'authority-epoch' };
    try {
      expect(enqueueResend('deck_sub_authority', {
        recipient,
        text: 'authorized work',
        commandId: 'authority-command',
        clientMessageId: 'authority-message',
        sharedMachineAuthority: 'server-signed-authority',
        queuedAt: Date.now(),
      }).accepted).toBe(true);
      expect(JSON.parse(getTransportQueueStore().readPrivateDispatchMaterial(
        'deck_sub_authority',
        'authority-message',
        recipient,
      ) ?? '{}')).toMatchObject({
        sharedMachineAuthority: 'server-signed-authority',
      });
    } finally {
      resetTransportQueueStoreForTests();
    }
  });

  it('self-heals invokeDaemonMemoryTool after a stale_runtime 409 from an ordinary session restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-stale-heal-'));
    const previousHome = process.env.HOME;
    const previousImcodesHome = process.env.IMCODES_HOME;
    process.env.HOME = home;
    process.env.IMCODES_HOME = join(home, '.imcodes'); // the state directory wins over HOME: move both
    const requests: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== MEMORY_MCP_DAEMON_RPC_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        void (async () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          requests.push(body);
          if (body.runtimeEpoch === 'epoch-old') {
            // Simulate the daemon having restarted this SAME session (a bumped
            // runtimeEpoch, same sessionInstanceId) in the background, exactly
            // as `didRuntimeAuthorityChange` would produce, while this stdio
            // MCP child keeps running with its now-stale env-derived identity.
            await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' });
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: { status: 'ok' } }));
        })();
      });
    });
    try {
      await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
      await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
      const address = hookServer.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
      const owner = { sessionName: 'deck_sub_worker', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' };
      const merged = mergeDefaultToolDeps(caller, {}, owner, {
        resolveHookAuthority: async () => ({ ok: true, port: address.port, owner: null }),
      });

      const result = await merged.invokeDaemonMemoryTool!(MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION, { content: 'x' });

      expect(result).toEqual({ status: 'ok' });
      expect(requests).toEqual([
        expect.objectContaining({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' }),
        expect.objectContaining({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' }),
      ]);
    } finally {
      process.env.HOME = previousHome;
      if (previousImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previousImcodesHome;
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('never retries a stale_runtime 409 under a different sessionInstanceId, preserving the anti-spoofing check', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-stale-no-heal-'));
    const previousHome = process.env.HOME;
    const previousImcodesHome = process.env.IMCODES_HOME;
    process.env.HOME = home;
    process.env.IMCODES_HOME = join(home, '.imcodes'); // the state directory wins over HOME: move both
    const requests: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== MEMORY_MCP_DAEMON_RPC_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        void (async () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          requests.push(body);
          // The name was reused by an unrelated, genuinely different session
          // (a different sessionInstanceId) — this must stay blocked, never
          // silently adopt the new owner's identity.
          await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-2', runtimeEpoch: 'epoch-new' });
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR }));
        })();
      });
    });
    try {
      await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
      await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
      const address = hookServer.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
      const owner = { sessionName: 'deck_sub_worker', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' };
      const merged = mergeDefaultToolDeps(caller, {}, owner, {
        resolveHookAuthority: async () => ({ ok: true, port: address.port, owner: null }),
      });

      await expect(merged.invokeDaemonMemoryTool!(MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION, { content: 'x' }))
        .rejects.toThrow(DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR);
      expect(requests).toEqual([
        expect.objectContaining({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' }),
      ]);
    } finally {
      process.env.HOME = previousHome;
      if (previousImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previousImcodesHome;
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('does not retry daemon-memory RPC for a stopped exact session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-stale-stopped-'));
    const previousHome = process.env.HOME;
    const previousImcodesHome = process.env.IMCODES_HOME;
    process.env.HOME = home;
    process.env.IMCODES_HOME = join(home, '.imcodes'); // the state directory wins over HOME: move both
    const requests: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== MEMORY_MCP_DAEMON_RPC_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        void (async () => {
          requests.push(JSON.parse(raw) as Record<string, unknown>);
          await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' }, 'stopped');
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR }));
        })();
      });
    });
    try {
      await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
      await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
      const address = hookServer.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
      const merged = mergeDefaultToolDeps(caller, {}, {
        sessionName: 'deck_sub_worker', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old',
      }, {
        resolveHookAuthority: async () => ({ ok: true, port: address.port, owner: null }),
      });

      await expect(merged.invokeDaemonMemoryTool!(MEMORY_MCP_TOOL_NAMES.SAVE_OBSERVATION, { content: 'x' }))
        .rejects.toThrow(DAEMON_MEMORY_WORKER_STALE_RUNTIME_ERROR);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
    } finally {
      process.env.HOME = previousHome;
      if (previousImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previousImcodesHome;
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('self-heals shared machine authority after an ordinary session restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-machine-authority-heal-'));
    const previousHome = process.env.HOME;
    const previousImcodesHome = process.env.IMCODES_HOME;
    process.env.HOME = home;
    process.env.IMCODES_HOME = join(home, '.imcodes'); // the state directory wins over HOME: move both
    const requests: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== SHARED_MACHINE_AUTHORITY_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        void (async () => {
          const body = JSON.parse(raw) as Record<string, unknown>;
          requests.push(body);
          if (body.runtimeEpoch === 'epoch-old') {
            await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' });
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, authority: 'authority-after-restart' }));
        })();
      });
    });
    try {
      await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
      await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
      const address = hookServer.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
      const owner = { sessionName: 'deck_sub_worker', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' };
      const postHook = createResourceOwnerHookWithEpochRefresh({
        resourceOwner: owner,
        callerSessionName: caller.sessionName!,
        requireHookPort: async () => address.port,
        hookPath: SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        timeoutMs: 2_000,
        staleRuntimeError: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
        rejectStopped: true,
      });
      await expect(postHook()).resolves.toMatchObject({ authority: 'authority-after-restart' });
      await expect(postHook()).resolves.toMatchObject({ authority: 'authority-after-restart' });
      expect(requests).toEqual([
        expect.objectContaining({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' }),
        expect.objectContaining({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' }),
        expect.objectContaining({ sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' }),
      ]);
    } finally {
      process.env.HOME = previousHome;
      if (previousImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previousImcodesHome;
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('does not adopt a replacement session when machine authority sees stale runtime', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-machine-authority-reuse-'));
    const previousHome = process.env.HOME;
    const previousImcodesHome = process.env.IMCODES_HOME;
    process.env.HOME = home;
    process.env.IMCODES_HOME = join(home, '.imcodes'); // the state directory wins over HOME: move both
    const requests: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== SHARED_MACHINE_AUTHORITY_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        void (async () => {
          requests.push(JSON.parse(raw) as Record<string, unknown>);
          await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-2', runtimeEpoch: 'epoch-new' });
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR }));
        })();
      });
    });
    try {
      await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
      await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
      const address = hookServer.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
      const postHook = createResourceOwnerHookWithEpochRefresh({
        resourceOwner: { sessionName: 'deck_sub_worker', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' },
        callerSessionName: caller.sessionName!,
        requireHookPort: async () => address.port,
        hookPath: SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        timeoutMs: 2_000,
        staleRuntimeError: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
        rejectStopped: true,
      });
      await expect(postHook())
        .rejects.toThrow(SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR);
      expect(requests).toHaveLength(1);
    } finally {
      process.env.HOME = previousHome;
      if (previousImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previousImcodesHome;
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('does not retry machine authority for a stopped exact session', async () => {
    const home = await mkdtemp(join(tmpdir(), 'imcodes-mcp-machine-authority-stopped-'));
    const previousHome = process.env.HOME;
    const previousImcodesHome = process.env.IMCODES_HOME;
    process.env.HOME = home;
    process.env.IMCODES_HOME = join(home, '.imcodes'); // the state directory wins over HOME: move both
    const requests: Array<Record<string, unknown>> = [];
    const hookServer = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== SHARED_MACHINE_AUTHORITY_HOOK_PATH) {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        void (async () => {
          requests.push(JSON.parse(raw) as Record<string, unknown>);
          await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-new' }, 'stopped');
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR }));
        })();
      });
    });
    try {
      await writeWorkerSessionIdentity(home, { sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' });
      await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
      const address = hookServer.address();
      if (!address || typeof address === 'string') throw new Error('expected TCP hook server address');
      const postHook = createResourceOwnerHookWithEpochRefresh({
        resourceOwner: { sessionName: 'deck_sub_worker', sessionInstanceId: 'instance-1', runtimeEpoch: 'epoch-old' },
        callerSessionName: caller.sessionName!,
        requireHookPort: async () => address.port,
        hookPath: SHARED_MACHINE_AUTHORITY_HOOK_PATH,
        timeoutMs: 2_000,
        staleRuntimeError: SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR,
        rejectStopped: true,
      });
      await expect(postHook())
        .rejects.toThrow(SHARED_MACHINE_AUTHORITY_STALE_RUNTIME_ERROR);
      expect(requests).toHaveLength(1);
    } finally {
      process.env.HOME = previousHome;
      if (previousImcodesHome === undefined) delete process.env.IMCODES_HOME;
      else process.env.IMCODES_HOME = previousImcodesHome;
      await new Promise<void>((resolve, reject) => hookServer.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe('createMemoryMcpServerFromEnv supervision wiring', () => {
  // Regression: createMemoryMcpServer takes four parameters, but FromEnv passed
  // only three, so supervisionToolDeps silently fell back to {} and every
  // task-registry call failed with "registry not bound" on every start. No crash
  // was needed for the symptom, which is why it survived unnoticed.
  //
  // This asserts the ACTUAL forwarded argument. An earlier attempt only checked
  // the options type with `as never` casts and stayed green when the fix was
  // reverted, i.e. it proved nothing.
  it('forwards supervisionToolDeps to registerSupervisionMcpTools', async () => {
    vi.resetModules();
    const seen: unknown[] = [];
    vi.doMock('../../src/daemon/supervision-mcp-tools.js', () => ({
      registerSupervisionMcpTools: (_s: unknown, _c: unknown, deps: unknown) => {
        seen.push(deps);
        return new Map();
      },
    }));
    const mod = await import('../../src/daemon/memory-mcp-server.js');
    const marker = { boundRegistry: Symbol('registry') };
    mod.createMemoryMcpServerFromEnv({
      env: { IMCODES_MCP_CALLER_SERVER_ID: 's1', IMCODES_MCP_CALLER_SESSION_NAME: 'deck_x' },
      supervisionToolDeps: marker as never,
    });
    vi.doUnmock('../../src/daemon/supervision-mcp-tools.js');
    vi.resetModules();
    expect(seen).toHaveLength(1);
    // Reverting the wiring makes this undefined (deps default to {}), so the
    // assertion is load-bearing rather than decorative.
    expect(seen[0]).toBe(marker);
  });
});

describe('ask_user eager MCP tool', () => {
  it('exposes ask_user in both dynamic bootstrap and static_full tools/list without mcp_tool_search and validates payloads cleanly', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createMemoryMcpServerFromEnv } = await import('../../src/daemon/memory-mcp-server.js');
    const { createMemoryMcpToolHandlers } = await import('../../src/daemon/memory-mcp-tools.js');
    const { MEMORY_MCP_TOOL_NAMES } = await import('../../shared/memory-mcp-contracts.js');

    for (const mode of [undefined, 'static_full'] as const) {
      const server = createMemoryMcpServerFromEnv({
        env: mode ? { IMCODES_MCP_TOOL_CATALOG_MODE: mode } : {},
      });
      const client = new Client({ name: 'ask-user-test', version: '1' });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), server.connect(st)]);
      try {
        const listed = await client.listTools();
        const askTool = listed.tools.find((t) => t.name === MEMORY_MCP_TOOL_NAMES.ASK_USER);
        expect(askTool, `ask_user missing in mode=${mode ?? 'dynamic'}`).toBeDefined();
        expect(askTool?.description).toContain('(Recommended)');

        const okRes = await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.ASK_USER,
          arguments: {
            questions: [{
              question: 'Choose mode',
              header: 'Mode',
              options: [{ label: 'Fast (Recommended)', recommended: true }, { label: 'Thorough' }],
            }],
          },
        });
        expect(okRes.structuredContent ?? JSON.parse((okRes.content[0] as { text: string }).text)).toMatchObject({
          status: 'ok',
          surfaced: true,
          questionCount: 1,
        });

        const emptyRes = await client.callTool({
          name: MEMORY_MCP_TOOL_NAMES.ASK_USER,
          arguments: { questions: [{ question: '   ' }] },
        });
        const emptyParsed = emptyRes.structuredContent ?? JSON.parse((emptyRes.content[0] as { text: string }).text);
        expect(emptyParsed).toMatchObject({
          status: 'error',
          reason: 'validation_failed',
        });

        const { resolveAskQuestionToolCall } = await import('../../shared/ask-question-normalize.js');
        for (const badArgs of [
          { question: 'Choose' },
          { questions: [{ question: 'Pick?', options: ['A', 'B'] }] },
          { questions: [{ question: 'Pick?', is_multi_select: true }] },
          { questions: [{ question: 'Pick?', unknownField: true }] },
        ]) {
          let rejected = false;
          try {
            const badRes = await client.callTool({
              name: MEMORY_MCP_TOOL_NAMES.ASK_USER,
              arguments: badArgs as Record<string, unknown>,
            });
            rejected = Boolean(badRes.isError);
          } catch {
            rejected = true;
          }
          expect(rejected, `expected MCP rejection for ${JSON.stringify(badArgs)}`).toBe(true);
          expect(resolveAskQuestionToolCall('mcp__imcodes-memory__ask_user', badArgs)?.questions).toEqual([]);
          expect(resolveAskQuestionToolCall('call_mcp_tool', {
            ServerName: 'imcodes-memory',
            ToolName: 'ask_user',
            Arguments: badArgs,
          })?.questions).toEqual([]);
        }
      } finally {
        await client.close();
      }
    }

    const handlers = createMemoryMcpToolHandlers({ sessionName: 'deck_sub_1', projectName: 'proj' });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.ASK_USER]({ questions: [] })).resolves.toMatchObject({
      status: 'error',
      reason: 'validation_failed',
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.ASK_USER]({ question: 'Choose' })).resolves.toMatchObject({
      status: 'error',
      reason: 'validation_failed',
    });
    await expect(handlers[MEMORY_MCP_TOOL_NAMES.ASK_USER]({
      questions: [{ question: 'Pick?', options: ['A', 'B'] }],
    })).resolves.toMatchObject({
      status: 'error',
      reason: 'validation_failed',
    });
  });
});
