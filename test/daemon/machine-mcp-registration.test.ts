import { mcpToolPayload } from '../helpers/mcp-tool-result.js';
import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerMemoryMcpTools, type MachineToolDeps } from '../../src/daemon/memory-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { MEMORY_MCP_TOOL_CONTRACTS, MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { MACHINE_LIST_MAX_ITEMS, MACHINE_LIST_MAX_ITEMS_ENV, NODE_ROLE, REMOTE_EXEC_MAX_COMMAND_BYTES } from '../../shared/remote-exec.js';
import { FILE_TRANSFER_LIMITS } from '../../shared/transport/file-transfer.js';
import { CONTROLLED_NODE_ID_MIN } from '../../shared/controlled-node-identity.js';

// Machine tool handlers never touch the runtime caller; a bare stub is enough.
const stubCaller = {} as unknown as McpRuntimeCaller;

async function connect(machineDeps: MachineToolDeps): Promise<Client> {
  const server = new McpServer({ name: 'test-machine-mcp', version: '0.0.0' });
  registerMemoryMcpTools(server, stubCaller, { machineDeps, nodeRole: NODE_ROLE.FULL });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const okDeps: MachineToolDeps = {
  listMachines: () => [{ name: CONTROLLED_NODE_ID_MIN, displayName: 'Win Box', os: 'win', online: true, execEnabled: true, role: NODE_ROLE.CONTROLLED }],
  execRemote: () => ({ outcome: 'completed', ok: true, exitCode: 7, stdout: 'ok', stderr: '', timedOut: false, truncated: false, durationMs: 3 }),
  sendFileToMachine: () => ({ ok: true, remotePath: '/var/lib/imcodes/uploads/a.txt', attachmentId: 'a'.repeat(32), size: 5, transport: 'direct' }),
  fetchFileFromMachine: ({ destinationPath }) => ({ ok: true, destinationPath, attachmentId: 'b'.repeat(32), size: 7, transport: 'relay' }),
  computerUseCall: ({ tool }) => ({
    outcome: 'completed',
    result: {
      correlationId: 'cu-12345678',
      ok: true,
      tool,
      content: [{ type: 'text', text: 'apps' }],
      durationMs: 4,
    },
  }),
  renameMachine: ({ displayName }) => ({ ok: true, machine: CONTROLLED_NODE_ID_MIN, serverId: 'srv-1', displayName }),
  setMachineRemark: ({ remark }) => ({ ok: true, machine: CONTROLLED_NODE_ID_MIN, serverId: 'srv-1', remark }),
  listMachineGroups: () => ({ ok: true, groups: [{ id: 'team-1', name: 'Ops', role: 'owner' }] }),
  addMachineToGroup: ({ teamId, groupName }) => ({
    ok: true,
    machine: CONTROLLED_NODE_ID_MIN,
    serverId: 'srv-1',
    teamId: teamId ?? 'team-1',
    groupName: groupName ?? 'Ops',
    member: true,
  }),
  removeMachineFromGroup: ({ teamId, groupName }) => ({
    ok: true,
    machine: CONTROLLED_NODE_ID_MIN,
    serverId: 'srv-1',
    teamId: teamId ?? 'team-1',
    groupName: groupName ?? 'Ops',
    member: false,
  }),
};

type PublishedSchema = {
  properties?: Record<string, PublishedSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: PublishedSchema;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
};

function requiredKeys(schema: PublishedSchema | undefined): string[] {
  return [...(schema?.required ?? [])].sort();
}

function optionalKeys(schema: PublishedSchema | undefined): string[] {
  const required = new Set(schema?.required ?? []);
  return Object.keys(schema?.properties ?? {}).filter((key) => !required.has(key)).sort();
}

describe('machine MCP tools — in-process discovery + call parity', () => {
  it('tools/list advertises machine + computer-use tools WITH output schemas and no caller idempotencyKey', async () => {
    const client = await connect(okDeps);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const exec = byName.get(MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE);
    const list = byName.get(MEMORY_MCP_TOOL_NAMES.LIST_MACHINES);
    const docs = byName.get(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS);
    const call = byName.get(MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL);
    const sendFile = byName.get(MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE);
    const fetchFile = byName.get(MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE);
    const rename = byName.get(MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE);
    const remark = byName.get(MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK);
    const listGroups = byName.get(MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS);
    const addGroup = byName.get(MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP);
    const removeGroup = byName.get(MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP);
    expect(exec).toBeTruthy();
    expect(list).toBeTruthy();
    expect(docs).toBeTruthy();
    expect(call).toBeTruthy();
    expect(sendFile?.outputSchema).toBeTruthy();
    expect(fetchFile?.outputSchema).toBeTruthy();
    expect(rename?.outputSchema).toBeTruthy();
    expect(remark?.outputSchema).toBeTruthy();
    expect(listGroups?.outputSchema).toBeTruthy();
    expect(addGroup?.outputSchema).toBeTruthy();
    expect(removeGroup?.outputSchema).toBeTruthy();
    expect(Object.keys(exec!.inputSchema.properties ?? {})).not.toContain('idempotencyKey');
    expect(exec!.outputSchema).toBeTruthy();
    expect(list!.outputSchema).toBeTruthy();
    expect(docs!.outputSchema).toBeTruthy();
    expect(call!.outputSchema).toBeTruthy();
    // Published input schema enforces the single-source minimum timeout (1000ms).
    const timeoutMs = (exec!.inputSchema.properties as Record<string, { minimum?: number }>).timeoutMs;
    expect(timeoutMs?.minimum).toBe(1000);
    const computerUseTimeout = (call!.inputSchema.properties as Record<string, { minimum?: number; maximum?: number }>).timeoutMs;
    expect(computerUseTimeout).toMatchObject({ minimum: 1_000, maximum: 3_600_000 });
    await client.close();
  });

  it('published input/output required and optional fields match the shared JSON contracts', async () => {
    const client = await connect(okDeps);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of [
      MEMORY_MCP_TOOL_NAMES.LIST_MACHINES,
      MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE,
      MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
      MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
      MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS,
      MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
    ] as const) {
      const published = byName.get(name)!;
      const shared = MEMORY_MCP_TOOL_CONTRACTS[name];
      for (const key of ['inputSchema', 'outputSchema'] as const) {
        const publishedSchema = published[key] as PublishedSchema;
        const sharedSchema = shared[key] as PublishedSchema;
        expect(requiredKeys(publishedSchema), `${name} ${key} required`).toEqual(requiredKeys(sharedSchema));
        expect(optionalKeys(publishedSchema), `${name} ${key} optional`).toEqual(optionalKeys(sharedSchema));
        expect(publishedSchema.additionalProperties, `${name} ${key} additionalProperties`).toBe(sharedSchema.additionalProperties);
      }
    }

    const publishedList = byName.get(MEMORY_MCP_TOOL_NAMES.LIST_MACHINES)!.outputSchema as PublishedSchema;
    const sharedList = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.LIST_MACHINES].outputSchema as PublishedSchema;
    const publishedItems = publishedList.properties!.machines!.items;
    const sharedItems = sharedList.properties!.machines!.items;
    expect(requiredKeys(publishedItems)).toEqual(requiredKeys(sharedItems));
    expect(optionalKeys(publishedItems)).toEqual(optionalKeys(sharedItems));
    expect(publishedList.properties!.machines!.maxItems).toBe(MACHINE_LIST_MAX_ITEMS);
    expect(publishedList.properties!.machines!.maxItems).toBe(sharedList.properties!.machines!.maxItems);
    const publishedSend = byName.get(MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE)!.outputSchema as PublishedSchema;
    expect(publishedSend.properties!.size!.maximum).toBe(Number.MAX_SAFE_INTEGER);
    expect(requiredKeys(publishedSend)).toContain('transport');
    await client.close();
  });

  it('an unbound daemon surfaces list_machines as FEATURE_DISABLED (not control_plane_unavailable)', async () => {
    const client = await connect({
      listMachines: () => { const e = new Error('daemon is not bound to a server'); (e as unknown as { kind: string }).kind = 'unbound'; throw e; },
      execRemote: okDeps.execRemote,
    });
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
    expect(res.isError).toBe(true);
    expect(mcpToolPayload(res).reason).toBe('feature_disabled');
    await client.close();
  });

  it('tools/call exec_remote returns SDK-validated structuredContent (nonzero exit is still completed/ok)', async () => {
    const client = await connect(okDeps);
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: '^^(win-1)', command: 'whoami' } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ status: 'ok', outcome: 'completed', ok: true, exitCode: 7 });
    await client.close();
  });

  it('tools/call rejects malformed or prose-wrapped machine markers before dispatch', async () => {
    const execRemote = vi.fn(okDeps.execRemote);
    const client = await connect({ ...okDeps, execRemote });
    for (const machine of [' ^^(win-1) ', 'run ^^(win-1)', '^^(na(me))', `^^(${'x'.repeat(41)})`]) {
      const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine, command: 'whoami' } });
      expect(res.isError).toBe(true);
    }
    expect(execRemote).not.toHaveBeenCalled();
    await client.close();
  });

  it('tools/call computer_use_docs and computer_use_call return SDK-validated structuredContent', async () => {
    const client = await connect(okDeps);
    const docs = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS, arguments: { topic: 'tools' } });
    expect(docs.isError).toBeFalsy();
    expect(docs.structuredContent).toMatchObject({ status: 'ok', topic: 'tools' });

    const call = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: '^^(win-1)', tool: 'list_apps', arguments: {} } });
    expect(call.isError).toBeFalsy();
    expect(call.structuredContent).toMatchObject({ status: 'ok', outcome: 'completed', result: { ok: true, content: [{ text: 'apps' }] } });

    const shell = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: 'win-1', tool: 'shell_session1', timeoutMs: 3_600_000 } });
    expect(shell.isError).toBeFalsy();
    const overlongShell = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: 'win-1', tool: 'shell_session1', timeoutMs: 3_600_001 } });
    expect(overlongShell.isError).toBe(true);
    const overlongGui = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL, arguments: { machine: 'win-1', tool: 'list_apps', timeoutMs: 120_001 } });
    expect(overlongGui.isError).toBe(true);
    await client.close();
  });

  it('forwards Computer Use images as top-level MCP image content visible to the model', async () => {
    const client = await connect({
      ...okDeps,
      computerUseCall: vi.fn(async () => ({
        outcome: 'completed' as const,
        result: {
          correlationId: 'computer-use-image-1',
          ok: true,
          tool: 'browser_snapshot' as const,
          content: [
            { type: 'text' as const, text: '{"title":"Example"}' },
            { type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/jpeg' },
          ],
          durationMs: 12,
        },
      })),
    });
    const response = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL,
      arguments: { machine: 'local', tool: 'browser_snapshot' },
    });

    expect(response.isError).toBeFalsy();
    expect(response.content).toEqual(expect.arrayContaining([
      { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/jpeg' },
    ]));
    expect(response.content[0]).toMatchObject({ type: 'text' });
    expect((response.content[0] as { text: string }).text).toContain('"attached":true');
    expect((response.content[0] as { text: string }).text).not.toContain('aW1hZ2U=');
    expect(response.structuredContent).toMatchObject({
      status: 'ok',
      outcome: 'completed',
      result: { content: expect.arrayContaining([{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/jpeg' }]) },
    });
    await client.close();
  });

  it('tools/call sends and fetches explicit files with SDK-validated metadata', async () => {
    const client = await connect(okDeps);
    const sent = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
      arguments: { machine: '^^(win-1)', sourcePath: '/tmp/a.txt' },
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent).toMatchObject({ status: 'ok', machine: 'win-1', size: 5, transport: 'direct', remotePath: '/var/lib/imcodes/uploads/a.txt' });

    const fetched = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.FETCH_FILE_FROM_MACHINE,
      arguments: { machine: '^^(win-1)', sourcePath: 'C:\\Temp\\a.txt', destinationPath: '/tmp/a.txt' },
    });
    expect(fetched.isError).toBeFalsy();
    expect(fetched.structuredContent).toMatchObject({ status: 'ok', machine: 'win-1', size: 7, destinationPath: '/tmp/a.txt' });
    await client.close();
  });

  it('accepts and reports a direct controlled-node transfer above the relay ceiling', async () => {
    const size = FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + 1;
    const client = await connect({
      ...okDeps,
      sendFileToMachine: () => ({
        ok: true,
        remotePath: '/var/lib/imcodes/uploads/large.bin',
        attachmentId: 'c'.repeat(32),
        size,
        transport: 'direct',
      }),
    });
    const sent = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SEND_FILE_TO_MACHINE,
      arguments: { machine: 'win-1', sourcePath: '/tmp/large.bin' },
    });
    expect(sent.isError).toBeFalsy();
    expect(sent.structuredContent).toMatchObject({
      status: 'ok',
      machine: 'win-1',
      size,
      transport: 'direct',
    });
    await client.close();
  });

  it('streams ordered stdout/stderr through standard MCP progress notifications', async () => {
    const client = await connect({
      listMachines: okDeps.listMachines,
      execRemote: async ({ onOutput }) => {
        await onOutput?.({ seq: 0, stream: 'stdout', chunk: 'first' });
        await onOutput?.({ seq: 1, stream: 'stderr', chunk: 'warn' });
        return {
          outcome: 'completed', ok: true, exitCode: 0,
          stdout: 'first', stderr: 'warn', timedOut: false, truncated: false, durationMs: 3,
        };
      },
    });
    const progress: Array<{ progress: number; message?: string }> = [];
    const res = await client.callTool(
      { name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: 'win-1', command: 'long task' } },
      undefined,
      { onprogress: (update) => progress.push({ progress: update.progress, message: update.message }) },
    );

    expect(progress).toEqual([
      { progress: 1, message: '[stdout] first' },
      { progress: 2, message: '[stderr] warn' },
    ]);
    expect(res.structuredContent).toMatchObject({ status: 'ok', outcome: 'completed', stdout: 'first', stderr: 'warn' });
    await client.close();
  });

  it('exec_remote output schema accepts a null exitCode (signal/spawn failure)', async () => {
    const client = await connect({
      listMachines: okDeps.listMachines,
      execRemote: () => ({ outcome: 'spawn_error', ok: false, exitCode: null, stdout: '', stderr: '', timedOut: false, truncated: false, error: 'shell not found', durationMs: 1 }),
    });
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: 'win-1', command: 'x' } });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ status: 'ok', outcome: 'spawn_error', ok: false, exitCode: null });
    await client.close();
  });

  it('rejects an over-limit UTF-8 command before calling machine deps', async () => {
    const execRemote = vi.fn(okDeps.execRemote);
    const client = await connect({ listMachines: okDeps.listMachines, execRemote });
    const command = '界'.repeat(Math.floor(REMOTE_EXEC_MAX_COMMAND_BYTES / 3) + 1);
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: 'win-1', command } });
    expect(res.isError).toBe(true);
    expect(mcpToolPayload(res)).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(execRemote).not.toHaveBeenCalled();
    await client.close();
  });

  it('rejects an over-limit injected machine list instead of publishing or truncating it', async () => {
    const machines = Array.from({ length: MACHINE_LIST_MAX_ITEMS + 1 }, (_, index) => ({
      name: `machine-${index}`,
      online: true,
      execEnabled: true,
      role: NODE_ROLE.CONTROLLED,
    }));
    const client = await connect({ listMachines: () => machines, execRemote: okDeps.execRemote });
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
    expect(res.isError).toBe(true);
    expect(mcpToolPayload(res)).toMatchObject({ status: 'error', reason: 'control_plane_unavailable' });
    await client.close();
  });

  it('honors IMCODES_MACHINE_LIST_MAX_ITEMS dynamically in list_machines output schema and runtime guard', async () => {
    const prev = process.env[MACHINE_LIST_MAX_ITEMS_ENV];
    const buildMachines = (count: number) => Array.from({ length: count }, (_, index) => ({
      name: String(1_000_000_000 + index),
      online: true,
      execEnabled: true,
      role: NODE_ROLE.CONTROLLED,
    }));
    try {
      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2';
      const cappedClient = await connect({ listMachines: () => buildMachines(3), execRemote: okDeps.execRemote });
      const cappedTools = await cappedClient.listTools();
      const cappedSchema = cappedTools.tools.find((t) => t.name === MEMORY_MCP_TOOL_NAMES.LIST_MACHINES)!.outputSchema as PublishedSchema;
      expect(cappedSchema.properties!.machines!.maxItems).toBe(2);
      const cappedRes = await cappedClient.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
      expect(cappedRes.isError).toBe(true);
      await cappedClient.close();

      process.env[MACHINE_LIST_MAX_ITEMS_ENV] = '2500';
      const raisedClient = await connect({ listMachines: () => buildMachines(2500), execRemote: okDeps.execRemote });
      const raisedTools = await raisedClient.listTools();
      const raisedSchema = raisedTools.tools.find((t) => t.name === MEMORY_MCP_TOOL_NAMES.LIST_MACHINES)!.outputSchema as PublishedSchema;
      expect(raisedSchema.properties!.machines!.maxItems).toBe(2500);
      const raisedRes = await raisedClient.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
      expect(raisedRes.isError).toBeFalsy();
      expect((mcpToolPayload(raisedRes) as { machines: unknown[] }).machines).toHaveLength(2500);
      await raisedClient.close();
    } finally {
      if (prev === undefined) delete process.env[MACHINE_LIST_MAX_ITEMS_ENV];
      else process.env[MACHINE_LIST_MAX_ITEMS_ENV] = prev;
    }
  });

  it('rejects malformed injected list items and does not leak their fields', async () => {
    const client = await connect({
      listMachines: () => [{ name: 'bad', online: true, role: NODE_ROLE.CONTROLLED, injected: 'secret' } as never],
      execRemote: okDeps.execRemote,
    });
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(mcpToolPayload(res))).not.toContain('secret');
    await client.close();
  });

  it('maps every malformed injected outcome/result combination to indeterminate without leaking it', async () => {
    const invalidResults = [
      { outcome: 'completed', ok: 'forged', injected: 'secret' },
      { outcome: 'completed', ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, error: '' },
      { outcome: 'completed', ok: true, exitCode: 0, timedOut: false, truncated: false, durationMs: 1 },
      { outcome: 'node_timeout', ok: false, exitCode: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, error: 'timeout' },
      { outcome: 'spawn_error', ok: false, exitCode: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 1, error: '' },
      { outcome: 'not_dispatched', error: 'untyped failure' },
      { outcome: 'dispatched_no_result', stdout: 'forbidden' },
    ];
    for (const injected of invalidResults) {
      const client = await connect({
        listMachines: okDeps.listMachines,
        execRemote: () => injected as never,
      });
      const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE, arguments: { machine: 'win-1', command: 'whoami' } });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toEqual({ status: 'ok', outcome: 'dispatched_no_result' });
      expect(JSON.stringify(res.structuredContent)).not.toContain('secret');
      await client.close();
    }
  });

  it('tools/call list_machines returns machines carrying role + os and optional teamIds/teamNames', async () => {
    const client = await connect({
      ...okDeps,
      listMachines: () => [
        { name: CONTROLLED_NODE_ID_MIN, displayName: 'Win Box', os: 'win', online: true, execEnabled: true, role: NODE_ROLE.CONTROLLED, teamIds: ['t1'], teamNames: ['Ops'] },
        { name: CONTROLLED_NODE_ID_MIN, displayName: 'Legacy Box', os: 'linux', online: true, execEnabled: false, role: NODE_ROLE.CONTROLLED },
      ],
    });
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
    expect(res.isError).toBeFalsy();
    const machines = (res.structuredContent as { machines: Array<Record<string, unknown>> }).machines;
    expect(machines[0]).toEqual({ name: CONTROLLED_NODE_ID_MIN, displayName: 'Win Box', role: 'controlled', os: 'win', online: true, execEnabled: true, teamIds: ['t1'], teamNames: ['Ops'] });
    expect(machines[1]).toEqual({ name: CONTROLLED_NODE_ID_MIN, displayName: 'Legacy Box', role: 'controlled', os: 'linux', online: true, execEnabled: false });
    await client.close();
  });

  it('a control-plane failure surfaces as an error result, not an empty machine list', async () => {
    const client = await connect({
      listMachines: () => { throw new Error('machines API returned http_503'); },
      execRemote: okDeps.execRemote,
    });
    const res = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINES, arguments: {} });
    expect(res.isError).toBe(true);
    expect(mcpToolPayload(res).reason).toBe('control_plane_unavailable');
    await client.close();
  });

  it('registers and executes machine management tools with schema/validation parity', async () => {
    const renameMachine = vi.fn(okDeps.renameMachine!);
    const setMachineRemark = vi.fn(okDeps.setMachineRemark!);
    const listMachineGroups = vi.fn(okDeps.listMachineGroups!);
    const addMachineToGroup = vi.fn(okDeps.addMachineToGroup!);
    const removeMachineFromGroup = vi.fn(okDeps.removeMachineFromGroup!);
    const client = await connect({
      ...okDeps,
      renameMachine,
      setMachineRemark,
      listMachineGroups,
      addMachineToGroup,
      removeMachineFromGroup,
    });

    const renamed = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, displayName: '  Lab Node  ' },
    });
    expect(renamed.isError).toBeFalsy();
    expect(renamed.structuredContent).toEqual({
      status: 'ok',
      machine: CONTROLLED_NODE_ID_MIN,
      serverId: 'srv-1',
      displayName: 'Lab Node',
    });
    expect(renameMachine).toHaveBeenCalledWith(expect.objectContaining({ machine: CONTROLLED_NODE_ID_MIN, displayName: 'Lab Node' }));

    const badRename = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.RENAME_MACHINE,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, displayName: '   ' },
    });
    expect(badRename.isError).toBe(true);
    expect(mcpToolPayload(badRename)).toMatchObject({ status: 'error', reason: 'validation_failed' });

    const setRem = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, remark: '  GPU host  ' },
    });
    expect(setRem.isError).toBeFalsy();
    expect(setRem.structuredContent).toMatchObject({ status: 'ok', remark: 'GPU host' });

    const clearRem = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, remark: '' },
    });
    expect(clearRem.isError).toBeFalsy();
    expect(clearRem.structuredContent).toMatchObject({ status: 'ok', remark: null });

    const badRem = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.SET_MACHINE_REMARK,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, remark: 'a'.repeat(21) },
    });
    expect(badRem.isError).toBe(true);
    expect(mcpToolPayload(badRem)).toMatchObject({ status: 'error', reason: 'validation_failed' });

    const listed = await client.callTool({ name: MEMORY_MCP_TOOL_NAMES.LIST_MACHINE_GROUPS, arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect(listed.structuredContent).toEqual({ status: 'ok', groups: [{ id: 'team-1', name: 'Ops', role: 'owner' }] });

    const added = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.ADD_MACHINE_TO_GROUP,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, groupName: 'Ops' },
    });
    expect(added.isError).toBeFalsy();
    expect(added.structuredContent).toMatchObject({ status: 'ok', teamId: 'team-1', groupName: 'Ops', member: true });

    const missingGroupArg = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP,
      arguments: { machine: CONTROLLED_NODE_ID_MIN },
    });
    expect(missingGroupArg.isError).toBe(true);
    expect(mcpToolPayload(missingGroupArg)).toMatchObject({ status: 'error', reason: 'validation_failed' });

    const removed = await client.callTool({
      name: MEMORY_MCP_TOOL_NAMES.REMOVE_MACHINE_FROM_GROUP,
      arguments: { machine: CONTROLLED_NODE_ID_MIN, teamId: 'team-1' },
    });
    expect(removed.isError).toBeFalsy();
    expect(removed.structuredContent).toMatchObject({ status: 'ok', teamId: 'team-1', member: false });

    await client.close();
  });
});
