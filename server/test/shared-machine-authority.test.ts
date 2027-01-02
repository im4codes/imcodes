import { activeUserAnswer } from './helpers/user-status.js';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  clearTurnAuthorityGrantsForTests,
  hasActiveParticipantGrantForServer,
  hasActiveParticipantGrantForTree,
  issueOwnerMachineAuthority,
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthority,
  issueSharedMachineAuthorityForSession,
  resolveMachineOperationalUser,
} from '../src/share/shared-machine-authority.js';
import { WsBridge } from '../src/ws/bridge.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { TURN_AUTHORITY_REVOKE_CAPABILITY_V1 } from '../../shared/shared-machine-authority.js';
import {
  OWNER_MACHINE_AUTHORITY_TYPE,
  SHARED_MACHINE_AUTHORITY_TYPE,
} from '../../shared/shared-machine-authority.js';

const KEY = 'shared-machine-authority-unit-key-at-least-32-bytes';

function fakeDb(role: 'participant' | 'viewer' | null = 'participant'): Database {
  return {
    queryOne: async (sql: string) => activeUserAnswer(sql) ?? (sql.includes('SELECT EXISTS')
      ? { exists: true }
      : sql.includes('FROM sessions')
        ? { project_name: 'project-a' }
        : null),
    query: async (sql: string) => {
      if (!role || !sql.includes('FROM session_shares')) return [];
      return [{
        target_kind: 'main', id: 'share-1', server_id: 'source-1', session_name: 'deck_a',
        sub_session_id: null, target_user_id: 'participant-1', role, created_by: 'owner-1',
        created_at: 1, updated_at: 1, expires_at: null, revoked_at: null,
      }];
    },
  } as unknown as Database;
}

function token(overrides: Record<string, unknown> = {}): string {
  return issueSharedMachineAuthority({
    type: SHARED_MACHINE_AUTHORITY_TYPE,
    sub: 'participant-1',
    sourceServerId: 'source-1',
    sessionName: 'deck_a',
    projectName: 'project-a',
    shareTarget: { kind: 'main', serverId: 'source-1', sessionName: 'deck_a' },
    actionId: 'action-1',
    ...overrides,
  } as never, KEY);
}

describe('shared-session machine authority', () => {
  it('maps a live participant to the authenticated source owner', async () => {
    await expect(resolveMachineOperationalUser(fakeDb(), {
      token: token(), signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: 10,
    })).resolves.toEqual({ userId: 'owner-1', delegatedActorUserId: 'participant-1', authorityKind: 'participant' });
  });

  it.each([
    ['viewer', fakeDb('viewer'), token()],
    ['revoked', fakeDb(null), token()],
    ['wrong project', fakeDb(), token({ projectName: 'project-b' })],
    ['foreign session', fakeDb(), token({ sessionName: 'deck_b' })],
    ['foreign source', fakeDb(), token({ sourceServerId: 'source-2' })],
    ['forged signature', fakeDb(), `${token()}x`],
  ])('rejects %s with no owner fallback', async (_name, db, authority) => {
    await expect(resolveMachineOperationalUser(db, {
      token: authority, signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: 10,
    })).resolves.toBeNull();
  });

  it('preserves ordinary owner calls when no delegated token is present', async () => {
    await expect(resolveMachineOperationalUser(fakeDb(), {
      token: undefined, signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: 10,
    })).resolves.toEqual({ userId: 'owner-1', authorityKind: 'absent' });
  });

  it('resolves verified server-signed owner-turn authority and rejects whole-server-share / foreign / forged claims', async () => {
    const ownerDb = (opts: { wholeServerShare?: boolean; active?: boolean } = {}): Database => ({
      queryOne: async (sql: string) => {
        if (sql.includes('FROM servers')) {
          return {
            user_id: 'owner-1',
            user_status: opts.active === false ? 'disabled' : 'active',
          };
        }
        if (sql.includes('FROM users')) return { status: opts.active === false ? 'disabled' : 'active' };
        if (sql.includes('FROM sessions')) return { project_name: 'project-a' };
        return null;
      },
      query: async (sql: string) => {
        if (sql.includes('FROM server_shares')) return [{ shared: opts.wholeServerShare === true }];
        return [];
      },
    } as unknown as Database);

    const ownerToken = (overrides: Record<string, unknown> = {}) => issueOwnerMachineAuthority({
      type: OWNER_MACHINE_AUTHORITY_TYPE,
      sub: 'owner-1',
      sourceServerId: 'source-1',
      sessionName: 'deck_a',
      projectName: 'project-a',
      actionId: 'owner-act-1',
      ...overrides,
    } as never, KEY);

    await expect(resolveMachineOperationalUser(ownerDb(), {
      token: ownerToken(), signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: 10,
    })).resolves.toEqual({ userId: 'owner-1', authorityKind: 'owner' });

    await expect(resolveMachineOperationalUser(ownerDb({ wholeServerShare: true }), {
      token: ownerToken(), signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: 10,
    })).resolves.toBeNull();

    await expect(resolveMachineOperationalUser(ownerDb({ active: false }), {
      token: ownerToken(), signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: 10,
    })).resolves.toBeNull();

    for (const badToken of [
      ownerToken({ sub: 'participant-1' }),
      ownerToken({ sourceServerId: 'source-2' }),
      ownerToken({ projectName: 'project-b' }),
      `${ownerToken()}tamper`,
    ]) {
      await expect(resolveMachineOperationalUser(ownerDb(), {
        token: badToken, signingKey: KEY, authenticatedSourceServerId: 'source-1',
        sourceOwnerUserId: 'owner-1', now: 10,
      })).resolves.toBeNull();
    }
  });

  it('rejects already-issued legacy long-TTL (24h) JWTs once older than the 300s cap', async () => {
    const { signJwt } = await import('../src/security/crypto.js');
    const nowSec = Math.floor(Date.now() / 1000);
    const staleLegacyOwner = signJwt({
      type: OWNER_MACHINE_AUTHORITY_TYPE,
      sub: 'owner-1',
      sourceServerId: 'source-1',
      sessionName: 'deck_a',
      projectName: 'project-a',
      actionId: 'legacy-24h',
      iat: nowSec - 301,
      exp: nowSec + 86_000,
    }, KEY, 86_400);
    const staleLegacyParticipant = signJwt({
      type: SHARED_MACHINE_AUTHORITY_TYPE,
      sub: 'participant-1',
      sourceServerId: 'source-1',
      sessionName: 'deck_a',
      projectName: 'project-a',
      shareTarget: { kind: 'main', serverId: 'source-1', sessionName: 'deck_a' },
      actionId: 'legacy-part-24h',
      iat: nowSec - 301,
      exp: nowSec + 86_000,
    }, KEY, 86_400);

    const ownerDb: Database = {
      queryOne: async (sql: string) => {
        if (sql.includes('FROM servers')) return { user_id: 'owner-1', user_status: 'active' };
        if (sql.includes('FROM users')) return { status: 'active' };
        if (sql.includes('FROM sessions')) return { project_name: 'project-a' };
        return null;
      },
      query: async (sql: string) => {
        if (sql.includes('FROM server_shares')) return [{ shared: false }];
        return [];
      },
    } as unknown as Database;

    await expect(resolveMachineOperationalUser(ownerDb, {
      token: staleLegacyOwner, signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: Date.now(),
    })).resolves.toBeNull();

    await expect(resolveMachineOperationalUser(fakeDb(), {
      token: staleLegacyParticipant, signingKey: KEY, authenticatedSourceServerId: 'source-1',
      sourceOwnerUserId: 'owner-1', now: Date.now(),
    })).resolves.toBeNull();
  });

  it('skips minting ephemeral owner trg_ tokens when Host CLI Control is enabled, revokes prior participant grants, and never caches null', async () => {
    clearTurnAuthorityGrantsForTests();
    let cliControlEnabled = true;
    const db: Database = {
      queryOne: async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ');
        if (normalized.includes('cli_control_enabled')) {
          return {
            id: 'source-cli',
            user_id: 'owner-1',
            node_role: NODE_ROLE.HOST,
            revoked_at: null,
            cli_control_enabled: cliControlEnabled,
            owner_status: 'active',
          };
        }
        if (normalized.includes('FROM servers')) {
          return { user_id: 'owner-1', user_status: 'active' };
        }
        if (normalized.includes('FROM users')) return { status: 'active' };
        if (normalized.includes('FROM sessions')) return { project_name: 'project-a' };
        if (normalized.includes('SELECT EXISTS')) return { exists: true };
        return null;
      },
      query: async (sql: string) => {
        if (sql.includes('FROM server_shares')) return [{ shared: false }];
        if (sql.includes('FROM session_shares')) {
          return [{
            target_kind: 'main', id: 'share-1', server_id: 'source-cli', session_name: 'deck_a',
            sub_session_id: null, target_user_id: 'participant-1', role: 'participant', created_by: 'owner-1',
            created_at: 1, updated_at: 1, expires_at: null, revoked_at: null,
          }];
        }
        return [];
      },
    } as unknown as Database;

    try {
      const now = Date.now();
      const partTok = await issueSharedMachineAuthorityForSession(db, {
        actorUserId: 'participant-1',
        sourceServerId: 'source-cli',
        sessionName: 'deck_a',
        shareTarget: { kind: 'main', serverId: 'source-cli', sessionName: 'deck_a' },
        actionId: 'part-1',
        signingKey: KEY,
        now,
      });
      expect(partTok).toMatch(/^trg_/);
      expect(hasActiveParticipantGrantForTree('source-cli', 'deck_a', now)).toBe(true);
      expect(hasActiveParticipantGrantForServer('source-cli', now)).toBe(true);

      // Owner turn on CLI-control-enabled host skips minting trg_, yet revokes prior participant grant.
      const skipped = await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: 'owner-1',
        sourceServerId: 'source-cli',
        sessionName: 'deck_a',
        actionId: 'owner-1',
        signingKey: KEY,
        now,
        skipMintWhenCliControlEnabled: true,
      });
      expect(skipped).toBeNull();
      expect(hasActiveParticipantGrantForTree('source-cli', 'deck_a', now)).toBe(false);
      expect(hasActiveParticipantGrantForServer('source-cli', now)).toBe(false);

      // WsBridge.ownerInputMachineAuthority and mintOwnerTurnAuthority skip minting and never cache null.
      const fakeWs = {} as WebSocket;
      const fakeBridge = Object.create(WsBridge.prototype) as Record<string, unknown>;
      fakeBridge.db = db;
      fakeBridge.serverId = 'source-cli';
      fakeBridge.directFileTransferTicketSigningKey = KEY;
      fakeBridge.daemonWs = fakeWs;
      fakeBridge.daemonGeneration = 1;
      fakeBridge.activeMainSessions = new Map([['deck_a', { project: 'project-a' }]]);
      fakeBridge.ownerInputAuthorityTokens = new WeakMap();
      fakeBridge.ownerInputAuthorityMints = new WeakMap();
      fakeBridge.isDaemonConnected = () => true;
      fakeBridge.hasDaemonCapability = (cap: string) => cap === TURN_AUTHORITY_REVOKE_CAPABILITY_V1;
      fakeBridge.daemonConnectionGeneration = () => 1;

      const mintOwner = (fakeBridge as { mintOwnerTurnAuthority: (u: string, s: string, a: string) => Promise<string | null> }).mintOwnerTurnAuthority.bind(fakeBridge);
      const inputOwner = (fakeBridge as { ownerInputMachineAuthority: (w: WebSocket, u: string, s: string) => Promise<string | null> }).ownerInputMachineAuthority.bind(fakeBridge);
      expect(await mintOwner('owner-1', 'deck_a', 'act-mint-1')).toBeNull();
      expect(await inputOwner(fakeWs, 'owner-1', 'deck_a')).toBeNull();

      // Toggling cli_control_enabled off resumes minting immediately (no stale cached null).
      cliControlEnabled = false;
      const mintedAfterDisable = await inputOwner(fakeWs, 'owner-1', 'deck_a');
      expect(mintedAfterDisable).toMatch(/^trg_/);

      // Introducing a participant grant on the same server invalidates reuse of cached owner token.
      await issueSharedMachineAuthorityForSession(db, {
        actorUserId: 'participant-1',
        sourceServerId: 'source-cli',
        sessionName: 'deck_a',
        shareTarget: { kind: 'main', serverId: 'source-cli', sessionName: 'deck_a' },
        actionId: 'part-2',
        signingKey: KEY,
        now: Date.now(),
      });
      expect(hasActiveParticipantGrantForServer('source-cli', Date.now())).toBe(true);
      const refreshedOwner = await inputOwner(fakeWs, 'owner-1', 'deck_a');
      expect(refreshedOwner).toMatch(/^trg_/);
      expect(refreshedOwner).not.toBe(mintedAfterDisable);
      expect(hasActiveParticipantGrantForTree('source-cli', 'deck_a', Date.now())).toBe(false);

      // Unknown opaque trg_ tokens remain rejected (fail closed).
      await expect(resolveMachineOperationalUser(db, {
        token: 'trg_unknown_opaque_token',
        signingKey: KEY,
        authenticatedSourceServerId: 'source-cli',
        sourceOwnerUserId: 'owner-1',
        now: Date.now(),
      })).resolves.toBeNull();
    } finally {
      clearTurnAuthorityGrantsForTests();
    }
  });
});
