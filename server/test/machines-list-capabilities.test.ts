import { describe, expect, it } from 'vitest';
import { NODE_ROLE, MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY, MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE } from '../../shared/remote-exec.js';
import { USER_STATUS } from '../../shared/user-status.js';
import { SERVER_ID_HEADER } from '../../shared/http-header-names.js';
import { KVM_CAPABILITY } from '../../shared/kvm.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { sha256Hex } from '../src/security/crypto.js';

describe('GET /api/machines daemon capabilities opt-in', () => {
  it('omits capabilities for legacy daemons and includes them only when includeCapabilities=1', async () => {
    const token = 'daemon-secret-caps-test';
    const now = Date.now();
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
      const lower = sql.toLowerCase();
      if (lower.includes('node_role') && lower.includes('controlled')) {
        return [{
          id: 'srv-kvm-1',
          node_id: '9789066679',
          ref_name: 'onecloud',
          display_name: 'onecloud (linux)',
          os: 'linux',
          last_heartbeat_at: now,
          exec_enabled: true,
          exec_granted: true,
          access_role: 'owner',
          access_source: 'owner',
          controlled_capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.ATX],
          team_ids: ['team-1'],
          team_names: ['Lab'],
          created_at: now - 10_000,
        }];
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

    const legacyRes = await app.request('/api/machines?serverId=srv-full-1', { headers });
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json() as { machines: Array<Record<string, unknown>> };
    expect(legacyBody.machines).toHaveLength(1);
    expect(legacyBody.machines[0]).not.toHaveProperty('capabilities');
    expect(legacyBody.machines[0]).not.toHaveProperty('teamIds');

    const optInRes = await app.request(
      `/api/machines?serverId=srv-full-1&${MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY}=${MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE}`,
      { headers },
    );
    expect(optInRes.status).toBe(200);
    const optInBody = await optInRes.json() as { machines: Array<Record<string, unknown>> };
    expect(optInBody.machines).toHaveLength(1);
    expect(optInBody.machines[0]).toMatchObject({
      serverId: 'srv-kvm-1',
      nodeId: '9789066679',
      capabilities: [KVM_CAPABILITY.AIKVM, KVM_CAPABILITY.VIDEO_H264, KVM_CAPABILITY.ATX],
    });
    expect(optInBody.machines[0]).not.toHaveProperty('teamIds');
  });
});
