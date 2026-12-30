import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMemoryMcpServer } from '../../src/daemon/memory-mcp-server.js';
import type { RemoteMcpExtensionsClient } from '../../src/daemon/mcp-extensions-client.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { __resetSharedMemoryAclStateForTests } from '../../src/daemon/shared-context-acl-state.js';
import { listMachines } from '../../src/daemon/machine-exec-client.js';
import { createDaemonMachineToolDeps } from '../../src/daemon/machine-mcp-deps.js';
import {
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE,
  NODE_ROLE,
} from '../../shared/remote-exec.js';
import { MCP_TOOL_DISCOVERY_NAME, MCP_TOOL_CATALOG_MODES } from '../../shared/mcp-tool-discovery.js';
import type { RemoteMcpToolDescriptor } from '../../shared/mcp-extensions.js';

const testCaller: McpRuntimeCaller = {
  userId: 'user-owner',
  namespace: {
    scope: 'personal',
    projectId: 'repo-1',
    userId: 'user-owner',
  },
};

function makeRemoteTool(overrides: Partial<RemoteMcpToolDescriptor> = {}): RemoteMcpToolDescriptor {
  return {
    name: 'ext_sensor_read',
    groupId: 'sensor_hub',
    groupSummary: 'Hardware telemetry and thermal probes',
    groupAliases: ['sensors'],
    description: 'Read thermal probe value',
    inputSchema: {
      type: 'object',
      properties: { channel: { type: 'string' } },
      required: ['channel'],
      additionalProperties: false,
    },
    targetMachines: [
      {
        serverId: 'srv-node-1',
        nodeId: '4455667788',
        name: 'lab-rack-01',
        sourceId: 'hw-probe-src',
      },
    ],
    ...overrides,
  };
}

async function connectWithExtensions(
  remoteMcpExtensions: RemoteMcpExtensionsClient,
  mode?: typeof MCP_TOOL_CATALOG_MODES.STATIC_FULL,
) {
  const notifications: string[] = [];
  const server = createMemoryMcpServer(
    testCaller,
    {
      memorySearchOptions: { loadCredentials: async () => null },
      aliasClientOptions: { loadCredential: async () => null },
    },
    {},
    {},
    {
      remoteMcpExtensions,
      ...(mode ? { toolCatalogMode: mode } : {}),
    },
  );
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  client.setNotificationHandler(
    ToolListChangedNotificationSchema,
    async () => {
      notifications.push('tools/list_changed');
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { server, client, notifications };
}

afterEach(() => {
  __resetSharedMemoryAclStateForTests();
  vi.restoreAllMocks();
});

describe('external MCP discovery matching, generic listing, and static_full refresh', () => {
  it('matches remote tools/groups by group.summary and targetMachines fields', async () => {
    const { client, server } = await connectWithExtensions({
      list: async () => ({
        groups: [{ id: 'sensor_hub', summary: 'Hardware telemetry and thermal probes', aliases: ['sensors'] }],
        tools: [makeRemoteTool()],
      }),
      invoke: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    });
    try {
      for (const query of ['telemetry', '4455667788', 'lab-rack-01', 'hw-probe-src', 'srv-node-1']) {
        const res = await client.callTool({
          name: MCP_TOOL_DISCOVERY_NAME,
          arguments: { query, activate: false },
        }) as { structuredContent?: { matches?: Array<{ name: string }>; groups?: Array<{ id: string }> } };
        expect(res.structuredContent?.matches?.some((m) => m.name === 'ext_sensor_read'), `match query=${query}`).toBe(true);
        expect(res.structuredContent?.groups?.some((g) => g.id === 'sensor_hub'), `group query=${query}`).toBe(true);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('supports preview-only generic extensions queries without replacing active dynamic tools and keeps wildcard * closed', async () => {
    const { client, server } = await connectWithExtensions({
      list: async () => ({
        groups: [{ id: 'sensor_hub', summary: 'Hardware telemetry and thermal probes', aliases: ['sensors'] }],
        tools: [makeRemoteTool()],
      }),
      invoke: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    });
    try {
      const wildcard = await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: '*' },
      }) as { isError?: boolean; structuredContent?: { reason?: string } };
      expect(wildcard.isError).toBe(true);
      expect(wildcard.structuredContent?.reason).toBe('validation_failed');

      // Activate a dynamic remote group first
      await client.callTool({
        name: MCP_TOOL_DISCOVERY_NAME,
        arguments: { query: 'group:sensor_hub' },
      });
      const before = (await client.listTools()).tools.map((t) => t.name);
      expect(before).toContain('ext_sensor_read');

      // Preview queries must list remote groups without disturbing active dynamic tools or dumping inputSchemas
      for (const query of ['extensions', 'external', 'remote', 'external mcp', 'mcp extensions']) {
        const listing = await client.callTool({
          name: MCP_TOOL_DISCOVERY_NAME,
          arguments: { query },
        }) as {
          structuredContent?: {
            groups?: Array<{ id: string; selector: string; toolCount: number; inputSchema?: unknown }>;
            published?: string[];
          };
        };
        expect(listing.structuredContent?.published).toEqual([]);
        const grp = listing.structuredContent?.groups?.find((g) => g.id === 'sensor_hub');
        expect(grp).toMatchObject({ id: 'sensor_hub', selector: 'group:sensor_hub', toolCount: 1 });
        expect(grp).not.toHaveProperty('inputSchema');
      }

      const after = (await client.listTools()).tools.map((t) => t.name);
      expect(after).toContain('ext_sensor_read');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('emits sendToolListChanged in static_full mode on add, update, and remove — and stays silent when unchanged', async () => {
    let currentTools: RemoteMcpToolDescriptor[] = [makeRemoteTool()];
    const { client, server, notifications } = await connectWithExtensions(
      {
        list: async () => ({
          groups: [{ id: 'sensor_hub', summary: 'Hardware telemetry and thermal probes' }],
          tools: currentTools,
        }),
        invoke: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      },
      MCP_TOOL_CATALOG_MODES.STATIC_FULL,
    );
    try {
      // 1. Add
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:sensor_hub' } });
      expect(notifications).toHaveLength(1);
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('ext_sensor_read');

      // 2. No-op (unchanged schema/fingerprint)
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:sensor_hub' } });
      expect(notifications).toHaveLength(1);

      // 3. Update (description changed)
      currentTools = [makeRemoteTool({ description: 'Read thermal probe value v2' })];
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'group:sensor_hub' } });
      expect(notifications).toHaveLength(2);

      // 4. Remove
      currentTools = [];
      await client.callTool({ name: MCP_TOOL_DISCOVERY_NAME, arguments: { query: 'extensions' } });
      expect(notifications).toHaveLength(3);
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('ext_sensor_read');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('listMachines externalMcpGroups opt-in client validation', () => {
  it('sends includeExternalMcp=1, accepts valid summaries and older servers omitting the field, and rejects malformed summaries', async () => {
    const requestedUrls: string[] = [];
    const fetchValid = vi.fn(async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response(JSON.stringify({
        machines: [
          {
            serverId: 'srv-1',
            nodeId: '1234567890',
            name: 'node-1',
            refName: '',
            displayName: 'Node 1',
            online: true,
            nodeRole: NODE_ROLE.CONTROLLED,
            execEnabled: true,
            externalMcpGroups: [{ id: 'sensor_hub', summary: 'Sensors', toolCount: 2 }],
          },
          {
            serverId: 'srv-2',
            nodeId: '1234567891',
            name: 'node-2',
            refName: '',
            displayName: 'Older Node',
            online: true,
            nodeRole: NODE_ROLE.CONTROLLED,
            execEnabled: true,
          },
        ],
      }), { status: 200 });
    });

    const items = await listMachines({
      serverUrl: 'https://example.test',
      sourceServerId: 'srv-full',
      sourceToken: 'tok',
      fetchImpl: fetchValid as unknown as typeof fetch,
    });
    expect(requestedUrls[0]).toContain(`${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY}=${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE}`);
    expect(items[0]?.externalMcpGroups).toEqual([{ id: 'sensor_hub', summary: 'Sensors', toolCount: 2 }]);
    expect(items[1]?.externalMcpGroups).toBeUndefined();

    const deps = createDaemonMachineToolDeps({
      loadCredential: async () => ({ serverUrl: 'https://example.test', serverId: 'srv-full', token: 'tok' }),
      listMachines: async () => items,
    });
    const summaries = await deps.listMachines({ includeOffline: false });
    expect(summaries[0]?.externalMcpGroups).toEqual([{ id: 'sensor_hub', summary: 'Sensors', toolCount: 2 }]);
    expect(summaries[1]).not.toHaveProperty('externalMcpGroups');

    await expect(listMachines({
      serverUrl: 'https://example.test',
      sourceServerId: 'srv-full',
      sourceToken: 'tok',
      fetchImpl: (async () => new Response(JSON.stringify({
        machines: [{
          serverId: 'srv-1',
          nodeId: '1234567890',
          name: 'node-1',
          refName: '',
          displayName: 'Bad Node',
          online: true,
          nodeRole: NODE_ROLE.CONTROLLED,
          execEnabled: true,
          externalMcpGroups: [{ id: 'bad', summary: 'Bad', toolCount: 0, extra: true }],
        }],
      }), { status: 200 })) as unknown as typeof fetch,
    })).rejects.toThrow(/strict validation/);
  });
});
