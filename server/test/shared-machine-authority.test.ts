import { activeUserAnswer } from './helpers/user-status.js';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  clearTurnAuthorityGrantsForTests,
  hasActiveParticipantGrantForServer,
  hasActiveParticipantGrantForTree,
  isTurnAuthorityGrantActive,
  issueOwnerMachineAuthority,
  issueOwnerMachineAuthorityForSession,
  issueSharedMachineAuthority,
  issueSharedMachineAuthorityForSession,
  resolveMachineOperationalUser,
  revokeOwnerTurnAuthorityGrantsForServer,
} from '../src/share/shared-machine-authority.js';
import { invalidateMachineAdmissionCache } from '../src/share/machine-admission-cache.js';
import { deliverCliControlPolicyPushLocally, publishLatestCliControlPolicy } from '../src/routes/server.js';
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

  it('invalidates cached owner input tokens and revokes owner grants on disabled -> enabled -> disabled on the same WS without dropping participant grants', async () => {
    clearTurnAuthorityGrantsForTests();
    let cliControlEnabled = false;
    const db: Database = {
      queryOne: async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ');
        if (normalized.includes('cli_control_enabled')) {
          return {
            id: 'source-toggle',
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
            target_kind: 'main', id: 'share-other', server_id: 'source-toggle', session_name: 'deck_other',
            sub_session_id: null, target_user_id: 'participant-2', role: 'participant', created_by: 'owner-1',
            created_at: 1, updated_at: 1, expires_at: null, revoked_at: null,
          }];
        }
        return [];
      },
    } as unknown as Database;

    try {
      const fakeWs = {} as WebSocket;
      const fakeBridge = Object.create(WsBridge.prototype) as Record<string, unknown>;
      fakeBridge.db = db;
      fakeBridge.serverId = 'source-toggle';
      fakeBridge.directFileTransferTicketSigningKey = KEY;
      fakeBridge.daemonWs = fakeWs;
      fakeBridge.daemonGeneration = 1;
      fakeBridge.activeMainSessions = new Map([['deck_a', { project: 'project-a' }]]);
      fakeBridge.ownerInputAuthorityTokens = new WeakMap();
      fakeBridge.ownerInputAuthorityMints = new WeakMap();
      fakeBridge.isDaemonConnected = () => true;
      fakeBridge.hasDaemonCapability = (cap: string) => cap === TURN_AUTHORITY_REVOKE_CAPABILITY_V1;
      fakeBridge.daemonConnectionGeneration = () => 1;
      const inputOwner = (fakeBridge as { ownerInputMachineAuthority: (w: WebSocket, u: string, s: string) => Promise<string | null> }).ownerInputMachineAuthority.bind(fakeBridge);

      // Step 1: CLI control disabled -> mints and caches non-null owner token.
      const tokDisabled1 = await inputOwner(fakeWs, 'owner-1', 'deck_a');
      expect(tokDisabled1).toMatch(/^trg_/);
      expect(isTurnAuthorityGrantActive(tokDisabled1, Date.now())).toBe(true);

      // Separate tree participant grant must survive owner grant revocation.
      const partOther = await issueSharedMachineAuthorityForSession(db, {
        actorUserId: 'participant-2',
        sourceServerId: 'source-toggle',
        sessionName: 'deck_other',
        shareTarget: { kind: 'main', serverId: 'source-toggle', sessionName: 'deck_other' },
        actionId: 'part-other-1',
        signingKey: KEY,
        now: Date.now(),
      });
      expect(partOther).toMatch(/^trg_/);

      // Step 2: Enable CLI control via publishLatestCliControlPolicy on the same WS (within reuse window).
      cliControlEnabled = true;
      await publishLatestCliControlPolicy(db, 'source-toggle', 'owner-1', true, {
        findBridge: () => undefined,
        rebalancer: { isPgListening: () => false, publishCliControlPolicyPush: async () => undefined },
      });
      expect(isTurnAuthorityGrantActive(tokDisabled1, Date.now())).toBe(false);
      expect(isTurnAuthorityGrantActive(partOther, Date.now())).toBe(true);
      expect(await inputOwner(fakeWs, 'owner-1', 'deck_a')).toBeNull();

      // Step 3: Disable CLI control again -> same WS immediately resumes minting a fresh token.
      cliControlEnabled = false;
      invalidateMachineAdmissionCache(db, { serverId: 'source-toggle', userId: 'owner-1', reason: 'cli_control' });
      const tokDisabled2 = await inputOwner(fakeWs, 'owner-1', 'deck_a');
      expect(tokDisabled2).toMatch(/^trg_/);
      expect(tokDisabled2).not.toBe(tokDisabled1);

      // Remote-pod policy push when enabling also revokes owner grants without touching participant grants.
      cliControlEnabled = true;
      await deliverCliControlPolicyPushLocally(
        db,
        { serverId: 'source-toggle', userId: 'owner-1' },
        () => ({ sendCommand: async () => true } as never),
      );
      expect(isTurnAuthorityGrantActive(tokDisabled2, Date.now())).toBe(false);
      expect(isTurnAuthorityGrantActive(partOther, Date.now())).toBe(true);
      expect(revokeOwnerTurnAuthorityGrantsForServer('source-toggle')).toBe(0);
    } finally {
      clearTurnAuthorityGrantsForTests();
    }
  });

  it('re-checks shouldCommit after async CLI policy lookup so a stale connection cannot revoke a newer connection grant', async () => {
    clearTurnAuthorityGrantsForTests();
    let releaseCliCheck!: (enabled: boolean) => void;
    let firstCliCheck = true;
    const db: Database = {
      queryOne: async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ');
        if (normalized.includes('cli_control_enabled')) {
          const enabled = firstCliCheck
            ? await new Promise<boolean>((resolve) => { firstCliCheck = false; releaseCliCheck = resolve; })
            : false;
          return {
            id: 'source-race',
            user_id: 'owner-1',
            node_role: NODE_ROLE.HOST,
            revoked_at: null,
            cli_control_enabled: enabled,
            owner_status: 'active',
          };
        }
        if (normalized.includes('FROM servers')) {
          return { user_id: 'owner-1', user_status: 'active' };
        }
        if (normalized.includes('FROM users')) return { status: 'active' };
        if (normalized.includes('FROM sessions')) return { project_name: 'project-a' };
        return null;
      },
      query: async (sql: string) => {
        if (sql.includes('FROM server_shares')) return [{ shared: false }];
        return [];
      },
    } as unknown as Database;

    try {
      let currentConnGen = 1;
      const stalePromise = issueOwnerMachineAuthorityForSession(db, {
        actorUserId: 'owner-1',
        sourceServerId: 'source-race',
        sessionName: 'deck_a',
        projectName: 'project-a',
        actionId: 'stale-gen-1',
        signingKey: KEY,
        now: Date.now(),
        skipMintWhenCliControlEnabled: true,
        shouldCommit: () => currentConnGen === 1,
      });

      while (!releaseCliCheck) await new Promise((r) => setTimeout(r, 5));

      // Connection reconnects on generation 2 and mints a live owner grant for the same tree.
      currentConnGen = 2;
      const freshConnToken = await issueOwnerMachineAuthorityForSession(db, {
        actorUserId: 'owner-1',
        sourceServerId: 'source-race',
        sessionName: 'deck_a',
        projectName: 'project-a',
        actionId: 'fresh-gen-2',
        signingKey: KEY,
        now: Date.now(),
        skipMintWhenCliControlEnabled: true,
        shouldCommit: () => currentConnGen === 2,
      });
      expect(freshConnToken).toMatch(/^trg_/);
      expect(isTurnAuthorityGrantActive(freshConnToken, Date.now())).toBe(true);

      // Delayed CLI policy lookup resolves to false; stale call MUST abort before mint/revoke.
      releaseCliCheck(false);
      await expect(stalePromise).resolves.toBeNull();
      expect(isTurnAuthorityGrantActive(freshConnToken, Date.now())).toBe(true);
    } finally {
      clearTurnAuthorityGrantsForTests();
    }
  });
});
