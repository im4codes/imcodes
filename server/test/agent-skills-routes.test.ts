import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { signJwt } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import { COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { AGENT_SKILLS_ACTION, AGENT_SKILLS_ERROR, AGENT_SKILLS_MSG, AGENT_SKILL_OP_PHASE } from '../../shared/agent-skills.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const BOT_KEY = 'test-bot-encryption-key-32chars!!';

function makeDb(): Database {
  const db = {
    query: async <T = unknown>(sql: string): Promise<T[]> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return [activeUser as T];
      return [];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as T;
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('from servers where id') && s.includes('owner_status')) {
        if (params[0] === 'srv-1') {
          return {
            user_id: 'user-owner',
            owner_status: 'active',
            actor_status: 'active',
          } as T;
        }
        return null;
      }
      if (s.includes('select node_role from servers where id')) {
        return (params[0] === 'srv-1' ? { node_role: 'full' } : null) as T | null;
      }
      if (s.includes('from users where id')) {
        return { id: String(params[0]), is_admin: false, status: 'active' } as T;
      }
      return null;
    },
    execute: async (): Promise<void> => {},
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db),
  };
  return db as unknown as Database;
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    SERVER_URL: 'https://test.im.codes',
    ALLOWED_ORIGINS: 'https://test.im.codes',
    DATABASE_URL: 'postgres://localhost/test',
  } as Env;
}

function cookieHeaders(userId: string, write = false): Record<string, string> {
  const token = signJwt({ sub: userId, role: 'user', type: 'web' }, JWT_KEY, 3600);
  const cookie = `${COOKIE_SESSION}=${token}; ${COOKIE_CSRF}=csrf-tok-1`;
  return write
    ? { Cookie: cookie, Origin: 'https://test.im.codes', [HEADER_CSRF]: 'csrf-tok-1', 'Content-Type': 'application/json' }
    : { Cookie: cookie };
}

describe('agent-skills routes (activeOps & cancel)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards activeOps from LIST_RESPONSE when present and omits when absent', async () => {
    const env = makeEnv(makeDb());
    const app = buildApp(env);

    const sendMachineConfigRequest = vi.fn()
      .mockResolvedValueOnce({
        type: AGENT_SKILLS_MSG.LIST_RESPONSE,
        requestId: 'r1',
        skills: [{ name: 'docx', description: 'Docs', scope: 'global', targets: ['claude-code'] }],
        activeOps: [{
          opId: 'op-123',
          action: AGENT_SKILLS_ACTION.ADD,
          source: 'anthropics/skills',
          names: ['docx'],
          startedAt: 1700000000000,
          phase: AGENT_SKILL_OP_PHASE.DOWNLOADING,
          downloadedBytes: 50,
          totalBytes: 100,
          progressPct: 50,
        }],
      })
      .mockResolvedValueOnce({
        type: AGENT_SKILLS_MSG.LIST_RESPONSE,
        requestId: 'r2',
        skills: [{ name: 'pdf', description: 'PDF', scope: 'global', targets: ['claude-code'] }],
      });

    vi.spyOn(WsBridge, 'get').mockReturnValue({ sendMachineConfigRequest } as unknown as WsBridge);

    const res1 = await app.request(
      'https://test.im.codes/api/agent-skills?serverId=srv-1',
      { headers: cookieHeaders('user-owner') },
      env,
    );
    expect(res1.status).toBe(200);
    await expect(res1.json()).resolves.toEqual({
      skills: [{ name: 'docx', description: 'Docs', scope: 'global', targets: ['claude-code'] }],
      activeOps: [{
        opId: 'op-123',
        action: AGENT_SKILLS_ACTION.ADD,
        source: 'anthropics/skills',
        names: ['docx'],
        startedAt: 1700000000000,
        phase: AGENT_SKILL_OP_PHASE.DOWNLOADING,
        downloadedBytes: 50,
        totalBytes: 100,
        progressPct: 50,
      }],
    });

    const res2 = await app.request(
      'https://test.im.codes/api/agent-skills?serverId=srv-1',
      { headers: cookieHeaders('user-owner') },
      env,
    );
    expect(res2.status).toBe(200);
    await expect(res2.json()).resolves.toEqual({
      skills: [{ name: 'pdf', description: 'PDF', scope: 'global', targets: ['claude-code'] }],
    });
  });

  it('validates opId, enforces ownership/serverId, and forwards cancel via RUN_REQUEST', async () => {
    const env = makeEnv(makeDb());
    const app = buildApp(env);

    const sendMachineConfigRequest = vi.fn().mockResolvedValue({
      type: AGENT_SKILLS_MSG.RUN_RESPONSE,
      requestId: 'r-cancel',
      ok: true,
      opId: 'op-cancel-1',
    });
    vi.spyOn(WsBridge, 'get').mockReturnValue({ sendMachineConfigRequest } as unknown as WsBridge);

    const badReq = await app.request(
      'https://test.im.codes/api/agent-skills/cancel?serverId=srv-1',
      {
        method: 'POST',
        headers: cookieHeaders('user-owner', true),
        body: JSON.stringify({ opId: 'invalid space op' }),
      },
      env,
    );
    expect(badReq.status).toBe(400);
    await expect(badReq.json()).resolves.toEqual({ error: AGENT_SKILLS_ERROR.INVALID_REQUEST });

    const forbiddenReq = await app.request(
      'https://test.im.codes/api/agent-skills/cancel?serverId=srv-1',
      {
        method: 'POST',
        headers: cookieHeaders('user-other', true),
        body: JSON.stringify({ opId: 'op-cancel-1' }),
      },
      env,
    );
    expect(forbiddenReq.status).toBe(403);

    const okReq = await app.request(
      'https://test.im.codes/api/agent-skills/cancel?serverId=srv-1',
      {
        method: 'POST',
        headers: cookieHeaders('user-owner', true),
        body: JSON.stringify({ opId: 'op-cancel-1' }),
      },
      env,
    );
    expect(okReq.status).toBe(200);
    await expect(okReq.json()).resolves.toMatchObject({ ok: true, opId: 'op-cancel-1' });
    expect(sendMachineConfigRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        type: AGENT_SKILLS_MSG.RUN_REQUEST,
        action: AGENT_SKILLS_ACTION.CANCEL,
        opId: 'op-cancel-1',
      }),
      10_000,
    );
  });
});
