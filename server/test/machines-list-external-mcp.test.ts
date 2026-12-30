import { describe, expect, it } from 'vitest';
import {
  MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY,
  MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY,
  MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE,
  MACHINE_PRESENCE_STATUS,
  NODE_ROLE,
} from '../../shared/remote-exec.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { EXTERNAL_MCP_PROTOCOL_VERSION } from '../../shared/external-mcp.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { KVM_CAPABILITY } from '../../shared/kvm.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';

const validCatalog = {
  type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
  version: EXTERNAL_MCP_PROTOCOL_VERSION,
  sources: [
    {
      sourceId: 'src_alpha',
      group: { id: 'ext_alpha', summary: 'Alpha tools' },
      tools: [
        { name: 'alpha_ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } },
        { name: 'alpha_stat', description: 'Stat', inputSchema: { type: 'object', properties: {} } },
      ],
    },
  ],
};

describe('GET /api/machines externalMcpGroups opt-in', () => {
  it('omits externalMcpGroups without opt-in and enforces online + canExecute + owner + valid catalog', async () => {
    const token = 'daemon-secret-ext-mcp-test';
    const now = Date.now();
    const capturedSql: string[] = [];
    const queryOne = async (sql: string) => {
      const lower = sql.toLowerCase();
      if (lower.includes('from servers')) {
        return {
          owner_status: USER_STATUS.ACTIVE,
          id: 'srv-full-1',
          token_hash: sha256Hex(token),
          user_id: 'user-1',
          team_id: null,
          node_role: NODE_ROLE.FULL,
          revoked_at: null,
        };
      }
      if (lower.includes('from users')) {
        return { id: 'user-1', username: 'owner', status: USER_STATUS.ACTIVE, sessions_valid_after: 0 };
      }
      return null;
    };
    const query = async (sql: string) => {
      capturedSql.push(sql);
      const lower = sql.toLowerCase();
      if (lower.includes('node_role') && lower.includes('controlled')) {
        return [
          {
            id: 'srv-ok',
            node_id: '1111111111',
            ref_name: '',
            display_name: 'OK Node',
            os: 'linux',
            status: MACHINE_PRESENCE_STATUS.ONLINE,
            last_heartbeat_at: now,
            exec_enabled: true,
            exec_granted: true,
            access_role: 'owner',
            access_source: 'owner',
            controlled_capabilities: [KVM_CAPABILITY.AIKVM],
            external_mcp_catalog: validCatalog,
            external_mcp_catalog_owner: 'user-1',
            team_ids: [],
            team_names: [],
            created_at: now - 10_000,
          },
          {
            id: 'srv-offline',
            node_id: '2222222222',
            ref_name: '',
            display_name: 'Offline Node',
            os: 'linux',
            status: MACHINE_PRESENCE_STATUS.OFFLINE,
            last_heartbeat_at: now - 600_000,
            exec_enabled: true,
            exec_granted: true,
            access_role: 'owner',
            access_source: 'owner',
            external_mcp_catalog: validCatalog,
            external_mcp_catalog_owner: 'user-1',
            team_ids: [],
            team_names: [],
            created_at: now - 10_000,
          },
          {
            id: 'srv-no-exec',
            node_id: '3333333333',
            ref_name: '',
            display_name: 'No Exec Node',
            os: 'linux',
            status: MACHINE_PRESENCE_STATUS.ONLINE,
            last_heartbeat_at: now,
            exec_enabled: false,
            exec_granted: false,
            access_role: 'viewer',
            access_source: 'direct_share',
            external_mcp_catalog: validCatalog,
            external_mcp_catalog_owner: 'user-1',
            team_ids: [],
            team_names: [],
            created_at: now - 10_000,
          },
          {
            id: 'srv-no-owner',
            node_id: '4444444444',
            ref_name: '',
            display_name: 'No Owner Node',
            os: 'linux',
            status: MACHINE_PRESENCE_STATUS.ONLINE,
            last_heartbeat_at: now,
            exec_enabled: true,
            exec_granted: true,
            access_role: 'owner',
            access_source: 'owner',
            external_mcp_catalog: validCatalog,
            external_mcp_catalog_owner: null,
            team_ids: [],
            team_names: [],
            created_at: now - 10_000,
          },
          {
            id: 'srv-bad-catalog',
            node_id: '5555555555',
            ref_name: '',
            display_name: 'Bad Catalog Node',
            os: 'linux',
            status: MACHINE_PRESENCE_STATUS.ONLINE,
            last_heartbeat_at: now,
            exec_enabled: true,
            exec_granted: true,
            access_role: 'owner',
            access_source: 'owner',
            external_mcp_catalog: { bogus: true },
            external_mcp_catalog_owner: 'user-1',
            team_ids: [],
            team_names: [],
            created_at: now - 10_000,
          },
        ];
      }
      return [];
    };

    const env = {
      DB: { queryOne, query, execute: async () => ({ changes: 1 }), exec: async () => {}, close: async () => {} },
      JWT_SIGNING_KEY: 'fixture-jwt-signing-key-padding-32',
      BOT_ENCRYPTION_KEY: 'a'.repeat(32),
      TRUSTED_PROXIES: '',
      SERVER_URL: 'http://localhost',
    } as unknown as Env;
    const app = buildApp(env);
    const headers = { Authorization: `Bearer ${token}`, [SERVER_ID_HEADER]: 'srv-full-1' };

    // Legacy client: no params
    const legacy = await app.request('/api/machines?serverId=srv-full-1', { headers });
    expect(legacy.status).toBe(200);
    const legacyJson = await legacy.json() as { machines: Array<Record<string, unknown>> };
    expect(legacyJson.machines[0]).not.toHaveProperty('externalMcpGroups');

    // Older client: only includeCapabilities=1
    const capsOnly = await app.request(
      `/api/machines?serverId=srv-full-1&${MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY}=${MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE}`,
      { headers },
    );
    expect(capsOnly.status).toBe(200);
    const capsJson = await capsOnly.json() as { machines: Array<Record<string, unknown>> };
    expect(capsJson.machines[0]).toHaveProperty('capabilities');
    expect(capsJson.machines[0]).not.toHaveProperty('externalMcpGroups');

    // New client: includeExternalMcp=1
    const extRes = await app.request(
      `/api/machines?serverId=srv-full-1&${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY}=${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE}`,
      { headers },
    );
    expect(extRes.status).toBe(200);
    const extJson = await extRes.json() as { machines: Array<Record<string, unknown>> };
    const byId = new Map(extJson.machines.map((m) => [m.serverId, m]));
    expect(byId.get('srv-ok')?.externalMcpGroups).toEqual([
      { id: 'ext_alpha', summary: 'Alpha tools', toolCount: 2 },
    ]);
    expect(byId.get('srv-offline')).not.toHaveProperty('externalMcpGroups');
    expect(byId.get('srv-no-exec')).not.toHaveProperty('externalMcpGroups');
    expect(byId.get('srv-no-owner')).not.toHaveProperty('externalMcpGroups');
    expect(byId.get('srv-bad-catalog')).not.toHaveProperty('externalMcpGroups');

    expect(capturedSql.some((sql) => sql.includes('s.external_mcp_catalog, s.external_mcp_catalog_owner'))).toBe(true);

    // Non-daemon (JWT web user) callers must also opt in explicitly via includeExternalMcp=1
    const uiHeaders = { Authorization: `Bearer ${signJwt({ sub: 'user-1', type: 'web' }, 'fixture-jwt-signing-key-padding-32', 3600)}` };
    const uiLegacy = await app.request('/api/machines', { headers: uiHeaders });
    expect(uiLegacy.status).toBe(200);
    const uiLegacyJson = await uiLegacy.json() as { machines: Array<Record<string, unknown>> };
    expect(uiLegacyJson.machines.find((m) => m.serverId === 'srv-ok')).not.toHaveProperty('externalMcpGroups');

    const uiCapsOnly = await app.request(
      `/api/machines?${MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY}=${MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE}`,
      { headers: uiHeaders },
    );
    expect(uiCapsOnly.status).toBe(200);
    const uiCapsJson = await uiCapsOnly.json() as { machines: Array<Record<string, unknown>> };
    expect(uiCapsJson.machines.find((m) => m.serverId === 'srv-ok')).not.toHaveProperty('externalMcpGroups');

    const uiOptIn = await app.request(
      `/api/machines?${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY}=${MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE}`,
      { headers: uiHeaders },
    );
    expect(uiOptIn.status).toBe(200);
    const uiOptInJson = await uiOptIn.json() as { machines: Array<Record<string, unknown>> };
    expect(uiOptInJson.machines.find((m) => m.serverId === 'srv-ok')?.externalMcpGroups).toEqual([
      { id: 'ext_alpha', summary: 'Alpha tools', toolCount: 2 },
    ]);
    expect(uiOptInJson.machines.find((m) => m.serverId === 'srv-offline')).not.toHaveProperty('externalMcpGroups');
    expect(uiOptInJson.machines.find((m) => m.serverId === 'srv-no-exec')).not.toHaveProperty('externalMcpGroups');
  });
});
