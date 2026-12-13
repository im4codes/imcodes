/**
 * Owner link authority and post-proof sticky bootstrap — real PostgreSQL.
 *
 * Tasks 4.5, 4.7–4.10 and 5.1–5.4. Step-up grants are minted through the real
 * challenge/finalize path rather than inserted directly, so "the mutation
 * consumed a genuine action-bound grant" is actually being tested and not
 * assumed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser, createServer, deleteUser } from '../src/db/queries.js';
import { __setLoadedEnterpriseServerPluginForTests } from '../src/enterprise-host.js';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import { signJwt } from '../src/security/crypto.js';
import { COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from '../../shared/cookie-names.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import { REMOTE_DESKTOP_CAPABILITY } from '../../shared/remote-desktop.js';
import {
  REMOTE_DESKTOP_ACTOR_SOURCE,
  REMOTE_DESKTOP_BROWSER_CLAIM,
  REMOTE_DESKTOP_LINK_KIND,
  REMOTE_DESKTOP_LINK_USE_POLICY,
  REMOTE_DESKTOP_LINK_MUTATION,
  REMOTE_DESKTOP_LINK_TOKEN,
  REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY,
  remoteDesktopBootstrapSignaturePreimage,
  remoteDesktopBrowserClaimSignaturePreimage,
} from '../../shared/remote-desktop-access.js';
import {
  digestStepUpAction,
  finalizeStepUpChallenge,
  loadStepUpChallenge,
  storeStepUpChallenge,
  type AccountSession,
} from '../src/services/remote-desktop-account-auth.js';
import {
  acknowledgeFreshFrame,
  beginPrivacyEnd,
  beginPrivacyEpoch,
} from '../src/services/remote-desktop-management-privacy.js';
import {
  LINK_REFUSAL,
  LinkAuthorityError,
  claimLinkBrowser,
  createGuestLink,
  hashLinkPolicy,
  listOwnerLinks,
  mutateGuestLink,
  openOrResumeLinkSession,
} from '../src/services/remote-desktop-guest-links.js';
import {
  hashLinkToken,
  hashBootstrapTicket,
  issueAttendedDirectBootstrap,
  issueClaimChallenge,
  issueNodePasswordBootstrap,
  redeemBootstrap,
  redeemBootstrapForRoute,
  resolveLinkProof,
  sweepExpiredBootstraps,
} from '../src/services/remote-desktop-guest-bootstrap.js';
import {
  listSavedRemoteDesktopDevices,
  removeSavedRemoteDesktopDevice,
  saveRemoteDesktopDevice,
} from '../src/services/remote-desktop-saved-devices.js';
import {
  PostgresUnattendedPasswordTargetRepository,
  UNATTENDED_PASSWORD_HOST_AVAILABILITY,
  UNATTENDED_PASSWORD_TARGET_STATE,
  applyUnattendedPasswordMutationTx,
  createServerUnattendedPasswordPepperRing,
  deriveUnattendedPasswordVerifier,
} from '../src/services/remote-desktop-unattended-password.js';
import { rotateOwnerPublicNodeId } from '../src/services/remote-desktop-owner-management.js';

let db: Database;
const NOW = 1_700_000_000_000;
const RETAIN = NOW + 3_600_000;
const DAY = 86_400_000;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});
afterAll(async () => { await db.close(); });

interface Fixture {
  ownerUserId: string;
  hostId: string;
  serverId: string;
  session: AccountSession;
  credentialId: string;
  privacy: { epochId: string; revision: number };
}

/** Frozen client-side bearer: 32 CSPRNG bytes, base64url, hashed for the wire. */
function newBearer(): { token: string; tokenHash: string } {
  const raw = randomBytes(REMOTE_DESKTOP_LINK_TOKEN.RAW_BYTES);
  const token = raw.toString('base64url');
  return { token, tokenHash: hashLinkToken(token) };
}

function newRequestId(): string {
  return randomBytes(REMOTE_DESKTOP_LINK_TOKEN.CREATION_REQUEST_ID_BYTES).toString('base64url');
}

async function seedFixture(options: { openPrivacy?: boolean; endpointRole?: 'controlled' | 'full' } = {}): Promise<Fixture> {
  const ownerUserId = `u_${randomUUID()}`;
  await createUser(db, ownerUserId);

  const credentialId = `cred_${randomUUID()}`;
  await db.execute(
    `INSERT INTO passkey_credentials (id, user_id, public_key, counter, created_at)
     VALUES ($1, $2, 'pk', 0, $3)`,
    [credentialId, ownerUserId, NOW],
  );

  const hostId = randomUUID();
  await db.execute(
    `INSERT INTO remote_desktop_hosts (id, owner_user_id, merge_state, created_at, updated_at)
     VALUES ($1, $2, 'resolved', $3, $3)`,
    [hostId, ownerUserId, NOW],
  );
  await db.execute(
    `INSERT INTO remote_desktop_public_ids
       (public_id, host_id, status, activated_at)
     VALUES ($1, $2, 'active', $3)`,
    [String(randomInt(5_000_000_000, 10_000_000_000)), hostId, NOW],
  );

  const serverId = `s_${randomUUID()}`;
  const endpointRole = options.endpointRole ?? 'controlled';
  await createServer(
    db,
    serverId,
    ownerUserId,
    'host',
    `hash-${serverId}`,
    undefined,
    endpointRole === 'controlled' ? NODE_ROLE.CONTROLLED : NODE_ROLE.FULL,
  );
  await db.execute(
    'UPDATE servers SET controlled_capabilities = $2::jsonb WHERE id = $1',
    [serverId, JSON.stringify([REMOTE_DESKTOP_CAPABILITY])],
  );
  await db.execute(
    `INSERT INTO remote_desktop_host_endpoints
       (server_id, host_id, owner_user_id, endpoint_role, linked_at)
     VALUES ($1, $2, $3, 'controlled', $4)`,
    [serverId, hostId, ownerUserId, NOW],
  );
  if (endpointRole === 'full') {
    await db.execute(
      `UPDATE remote_desktop_host_endpoints SET endpoint_role = 'full' WHERE server_id = $1`,
      [serverId],
    );
  }

  const session: AccountSession = { kind: 'web', id: `sess_${randomUUID()}`, userId: ownerUserId };

  // A management-Web epoch on a route-free host shields immediately.
  let privacy = { epochId: '', revision: 0 };
  if (options.openPrivacy !== false) {
    const epochId = randomUUID();
    const started = await beginPrivacyEpoch(db, {
      hostId, epochId, presentationSource: 'management_web',
      initiatingSessionHash: 'hash', executionServerId: serverId,
      daemonGeneration: 1, leaseExpiresAt: NOW + 300_000, deadline: NOW + 60_000, now: NOW,
    });
    privacy = { epochId, revision: started.revision };
  }

  return { ownerUserId, hostId, serverId, session, credentialId, privacy };
}

async function browserAuthHeaders(jwtKey: string): Promise<Record<string, string>> {
  const guestUserId = `u_guest_${randomUUID()}`;
  await createUser(db, guestUserId);
  const csrf = randomBytes(16).toString('hex');
  return {
    'content-type': 'application/json',
    Cookie: `${COOKIE_SESSION}=${signJwt({ sub: guestUserId, type: 'web' }, jwtKey, 3600)}; ${COOKIE_CSRF}=${csrf}`,
    [HEADER_CSRF]: csrf,
    Origin: 'http://localhost',
  };
}

/** Mint a real action-bound grant through challenge → finalize. */
async function mintGrant(fx: Fixture, action: Record<string, unknown>, requestId: string): Promise<string> {
  const actionDigest = digestStepUpAction(action);
  const { challengeId } = await storeStepUpChallenge(db, {
    accountSession: fx.session,
    canonicalHostId: fx.hostId,
    actionDigest,
    requestId,
    challenge: randomBytes(32).toString('base64url'),
    rpId: 'imcodes.test',
    origin: 'https://imcodes.test',
    deadline: NOW + 120_000,
  }, NOW);
  const challenge = await loadStepUpChallenge(db, challengeId, NOW);
  const counterRow = await db.queryOne<{ counter: number }>(
    'SELECT counter FROM passkey_credentials WHERE id = $1', [fx.credentialId],
  );
  const finalized = await finalizeStepUpChallenge(db, {
    challenge: challenge!,
    completingSession: fx.session,
    credentialId: fx.credentialId,
    expectedCounter: counterRow!.counter,
    newCounter: counterRow!.counter + 1,
    userVerified: true,
  }, NOW);
  return finalized!.grantToken;
}

function createAction(fx: Fixture, requestId: string, tokenHash: string, policyHash: string) {
  return {
    kind: 'remote_desktop.link.create',
    hostId: fx.hostId, creationRequestId: requestId, tokenHash, policyHash,
  };
}

async function createLink(fx: Fixture, overrides: Partial<{
  kind: 'attended' | 'unattended'; mode: 'view' | 'control'; label: string; durationMs: number;
  usePolicy: 'single_use' | 'reusable';
}> = {}) {
  const { token, tokenHash } = newBearer();
  const requestId = newRequestId();
  const kind = overrides.kind ?? REMOTE_DESKTOP_LINK_KIND.ATTENDED;
  const mode = overrides.mode ?? 'control';
  const label = overrides.label ?? 'desk';
  const usePolicy = overrides.usePolicy ?? REMOTE_DESKTOP_LINK_USE_POLICY.REUSABLE;
  const durationMs = kind === REMOTE_DESKTOP_LINK_KIND.UNATTENDED
    ? (overrides.durationMs ?? DAY) : undefined;
  const policyHash = hashLinkPolicy({ hostId: fx.hostId, kind, mode, usePolicy, durationMs, label });
  const grant = await mintGrant(fx, createAction(fx, requestId, tokenHash, policyHash), requestId);
  const result = await createGuestLink(db, {
    ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant,
    hostId: fx.hostId, creationRequestId: requestId,
    tokenHashVersion: REMOTE_DESKTOP_LINK_TOKEN.HASH_VERSION, tokenHash,
    kind, mode, usePolicy, label, durationMs, privacy: fx.privacy, now: NOW,
  });
  return { ...result, token, tokenHash, requestId, grant, policyHash, kind, mode, usePolicy, label, durationMs };
}

async function mutate(fx: Fixture, linkId: string, mutation: string, extra: Record<string, unknown> = {}) {
  const requestId = newRequestId();
  const action = {
    kind: 'remote_desktop.link.mutate',
    hostId: fx.hostId, linkId, mutation,
    label: (extra.label as string | undefined) ?? null,
    expiresAt: (extra.expiresAt as number | undefined) ?? null,
  };
  const grant = await mintGrant(fx, action, requestId);
  return mutateGuestLink(db, {
    ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant,
    requestId, hostId: fx.hostId, linkId,
    mutation: mutation as never,
    ...extra,
    privacy: fx.privacy, now: NOW, retainUntil: RETAIN,
  });
}

/**
 * Close the seeded epoch so admission reopens. Secret work happens behind the
 * barrier; guest proof only becomes possible once it ends.
 */
async function endPrivacy(fx: Fixture): Promise<void> {
  await beginPrivacyEnd(db, { hostId: fx.hostId, ...fx.privacy, now: NOW + 1 });
  await acknowledgeFreshFrame(db, {
    hostId: fx.hostId, ...fx.privacy, executionServerId: fx.serverId,
    daemonGeneration: 1, freshFrameGeneration: 99,
    acknowledgedRoutes: [], now: NOW + 2,
  });
}

/** Browser key hashes are globally unique, so each test needs its own. */
function newThumbprint(): string { return `tp-${randomUUID()}`; }

interface BrowserProofKey {
  privateKey: KeyObject;
  browserPublicKeySpki: string;
  browserKeyThumbprint: string;
}

function newBrowserProofKey(): BrowserProofKey {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privateKey: pair.privateKey,
    browserPublicKeySpki: spki.toString('base64url'),
    browserKeyThumbprint: createHash('sha256').update(spki).digest('base64url'),
  };
}

async function proveLink(
  token: string,
  key: BrowserProofKey,
  options: { now?: number; ttlMs?: number } = {},
) {
  const now = options.now ?? NOW;
  const challenge = await issueClaimChallenge(db, { token, now, ttlMs: options.ttlMs });
  const signature = sign(
    'sha256',
    remoteDesktopBrowserClaimSignaturePreimage(
      Buffer.from(challenge.challengeId, 'base64url'),
      Buffer.from(challenge.challenge, 'base64url'),
      Buffer.from(key.browserKeyThumbprint, 'base64url'),
    ),
    { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url');
  return resolveLinkProof(db, {
    proof: {
      keyAlgorithm: REMOTE_DESKTOP_BROWSER_CLAIM.KEY_ALGORITHM,
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      signature,
    },
    now,
    ttlMs: options.ttlMs,
  });
}

function makeBootstrapProof(ticket: string, key: BrowserProofKey) {
  return {
    ticket,
    browserKeyThumbprint: key.browserKeyThumbprint,
    signature: sign(
      'sha256',
      remoteDesktopBootstrapSignaturePreimage(
        Buffer.from(ticket, 'base64url'),
        Buffer.from(key.browserKeyThumbprint, 'base64url'),
      ),
      { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url'),
  };
}

async function expectRefusal(promise: Promise<unknown>, refusal: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(LinkAuthorityError);
  await promise.catch((err: LinkAuthorityError) => expect(err.refusal).toBe(refusal));
}

describe('Owner link creation (4.5)', () => {
  it('creates for a current Web Owner without a configured Passkey', async () => {
    const fx = await seedFixture();
    await db.execute('DELETE FROM passkey_credentials WHERE user_id = $1', [fx.ownerUserId]);
    const { tokenHash } = newBearer();
    const creationRequestId = newRequestId();

    const created = await createGuestLink(db, {
      ownerUserId: fx.ownerUserId,
      accountSession: fx.session,
      hostId: fx.hostId,
      creationRequestId,
      tokenHashVersion: REMOTE_DESKTOP_LINK_TOKEN.HASH_VERSION,
      tokenHash,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED,
      mode: 'view',
      label: 'no-passkey',
      privacy: fx.privacy,
      now: NOW,
    });

    expect(created.replayed).toBe(false);
    expect(created.link.hostId).toBe(fx.hostId);
    const replayed = await createGuestLink(db, {
      ownerUserId: fx.ownerUserId,
      accountSession: fx.session,
      hostId: fx.hostId,
      creationRequestId,
      tokenHashVersion: REMOTE_DESKTOP_LINK_TOKEN.HASH_VERSION,
      tokenHash,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED,
      mode: 'view',
      label: 'no-passkey',
      privacy: fx.privacy,
      now: NOW,
    });
    expect(replayed).toEqual({ link: created.link, replayed: true });
    expect(await db.query(
      'SELECT id FROM remote_desktop_guest_links WHERE owner_user_id = $1 AND creation_request_id = $2',
      [fx.ownerUserId, creationRequestId],
    )).toHaveLength(1);
  });

  it('stores hash only and returns non-secret metadata', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx);

    expect(created.link.mode).toBe('control');
    expect(created.link.authorityGeneration).toBe(1);
    // The response carries no bearer and no hash.
    expect(JSON.stringify(created.link)).not.toContain(created.token);
    expect(JSON.stringify(created.link)).not.toContain(created.tokenHash);

    const stored = await db.queryOne<{ token_hash: string }>(
      'SELECT token_hash FROM remote_desktop_guest_links WHERE id = $1', [created.link.id],
    );
    expect(stored?.token_hash).toBe(created.tokenHash);
    expect(stored?.token_hash).not.toBe(created.token);
  });

  it('creates the due row atomically for an unattended link', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx, { kind: REMOTE_DESKTOP_LINK_KIND.UNATTENDED, durationMs: DAY });

    expect(created.link.expiresAt).toBe(NOW + DAY);
    const due = await db.query(
      'SELECT link_id FROM remote_desktop_guest_expiry_due WHERE link_id = $1', [created.link.id],
    );
    expect(due).toHaveLength(1);
  });

  it('replays the identical result for an exact retry after a lost response', async () => {
    const fx = await seedFixture();
    const first = await createLink(fx);

    // The client never saw the first response and retries with the grant it
    // still holds. A request id gets exactly one grant, so re-minting is not a
    // legitimate retry — replaying the same token is.
    const second = await createGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: first.grant,
      hostId: fx.hostId, creationRequestId: first.requestId,
      tokenHashVersion: 'v1', tokenHash: first.tokenHash,
      kind: first.kind, mode: first.mode, usePolicy: first.usePolicy,
      label: first.label, privacy: fx.privacy, now: NOW,
    });

    expect(second.link.id).toBe(first.link.id);
    expect(second.replayed).toBe(true);
    const all = await db.query('SELECT id FROM remote_desktop_guest_links WHERE host_id = $1', [fx.hostId]);
    expect(all).toHaveLength(1);
  });

  it('refuses a retry that changes the policy, at the step-up binding', async () => {
    const fx = await seedFixture();
    const first = await createLink(fx);
    // Same grant, changed policy: the grant is bound to the original action
    // digest, so this cannot authorize a different link.
    await expectRefusal(createGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: first.grant,
      hostId: fx.hostId, creationRequestId: first.requestId,
      tokenHashVersion: 'v1', tokenHash: first.tokenHash,
      kind: first.kind, mode: 'view', usePolicy: first.usePolicy,
      label: first.label, privacy: fx.privacy, now: NOW,
      // The grant's action digest covers the policy hash, so a changed policy
      // fails the outer step-up fence before the idempotency check is reached.
      // The inner conflict path is covered by the hash-collision case below.
    }), LINK_REFUSAL.STEP_UP_REQUIRED);
  });

  it('conflicts on a forced hash collision under a different request', async () => {
    const fx = await seedFixture();
    const first = await createLink(fx);
    const requestId = newRequestId();
    const policyHash = hashLinkPolicy({
      hostId: fx.hostId, kind: first.kind, mode: first.mode, label: 'other',
    });
    const grant = await mintGrant(fx, createAction(fx, requestId, first.tokenHash, policyHash), requestId);

    // Same hash, different request: this must never alias two authorities.
    await expectRefusal(createGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant,
      hostId: fx.hostId, creationRequestId: requestId,
      tokenHashVersion: 'v1', tokenHash: first.tokenHash,
      kind: first.kind, mode: first.mode, label: 'other', privacy: fx.privacy, now: NOW,
    }), LINK_REFUSAL.CONFLICT);
  });

  it('rejects malformed request ids and hashes before touching authority', async () => {
    const fx = await seedFixture();
    const base = {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: 'irrelevant',
      hostId: fx.hostId, tokenHashVersion: 'v1' as const,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view' as const, label: 'x',
      privacy: fx.privacy, now: NOW,
    };
    await expectRefusal(createGuestLink(db, {
      ...base, creationRequestId: 'too-short', tokenHash: newBearer().tokenHash,
    }), LINK_REFUSAL.INVALID);
    await expectRefusal(createGuestLink(db, {
      ...base, creationRequestId: newRequestId(), tokenHash: 'NOTHEX',
    }), LINK_REFUSAL.INVALID);
    // Attended must not carry a duration; unattended must.
    await expectRefusal(createGuestLink(db, {
      ...base, creationRequestId: newRequestId(), tokenHash: newBearer().tokenHash, durationMs: DAY,
    }), LINK_REFUSAL.INVALID);
  });

  it('refuses another account acting on this host', async () => {
    const fx = await seedFixture();
    const intruder = await seedFixture();
    const { tokenHash } = newBearer();
    const requestId = newRequestId();
    const policyHash = hashLinkPolicy({
      hostId: fx.hostId, kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
    });
    // The intruder's own grant, aimed at someone else's host.
    const grant = await mintGrant(intruder, {
      kind: 'remote_desktop.link.create', hostId: fx.hostId,
      creationRequestId: requestId, tokenHash, policyHash,
    }, requestId);

    await expectRefusal(createGuestLink(db, {
      ownerUserId: intruder.ownerUserId, accountSession: intruder.session, stepUpToken: grant,
      hostId: fx.hostId, creationRequestId: requestId, tokenHashVersion: 'v1', tokenHash,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
      privacy: fx.privacy, now: NOW,
    }), LINK_REFUSAL.STEP_UP_REQUIRED);
  });

  it('refuses a grant minted for a different action', async () => {
    const fx = await seedFixture();
    const { tokenHash } = newBearer();
    const requestId = newRequestId();
    const wrongGrant = await mintGrant(fx, {
      kind: 'remote_desktop.link.create', hostId: fx.hostId,
      creationRequestId: requestId, tokenHash, policyHash: 'a'.repeat(64),
    }, requestId);

    await expectRefusal(createGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: wrongGrant,
      hostId: fx.hostId, creationRequestId: requestId, tokenHashVersion: 'v1', tokenHash,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
      privacy: fx.privacy, now: NOW,
    }), LINK_REFUSAL.STEP_UP_REQUIRED);
  });
});

describe('privacy prerequisite (4.4 / 4.5)', () => {
  it('refuses creation without a current shielded epoch', async () => {
    const fx = await seedFixture({ openPrivacy: false });
    const { tokenHash } = newBearer();
    const requestId = newRequestId();
    const policyHash = hashLinkPolicy({
      hostId: fx.hostId, kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
    });
    const grant = await mintGrant(fx, createAction(fx, requestId, tokenHash, policyHash), requestId);

    await expectRefusal(createGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant,
      hostId: fx.hostId, creationRequestId: requestId, tokenHashVersion: 'v1', tokenHash,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
      privacy: { epochId: randomUUID(), revision: 1 }, now: NOW,
    }), LINK_REFUSAL.PRIVACY_REQUIRED);
  });

  it('refuses a stale epoch revision', async () => {
    const fx = await seedFixture();
    const { tokenHash } = newBearer();
    const requestId = newRequestId();
    const policyHash = hashLinkPolicy({
      hostId: fx.hostId, kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
    });
    const grant = await mintGrant(fx, createAction(fx, requestId, tokenHash, policyHash), requestId);

    await expectRefusal(createGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant,
      hostId: fx.hostId, creationRequestId: requestId, tokenHashVersion: 'v1', tokenHash,
      kind: REMOTE_DESKTOP_LINK_KIND.ATTENDED, mode: 'view', label: 'x',
      privacy: { epochId: fx.privacy.epochId, revision: fx.privacy.revision + 1 }, now: NOW,
    }), LINK_REFUSAL.PRIVACY_REQUIRED);
  });

  it('refuses ordinary management Web to open an epoch while a route exists', async () => {
    const fx = await seedFixture({ openPrivacy: false });
    await db.execute(
      `INSERT INTO remote_desktop_host_routes (
         route_id, route_generation, host_id, actor_source, state, reserved_at, activated_at, updated_at)
       VALUES ($1, 1, $2, 'account', 'active', $3, $3, $3)`,
      [`live-${randomUUID()}`, fx.hostId, NOW],
    );

    await expect(beginPrivacyEpoch(db, {
      hostId: fx.hostId, epochId: randomUUID(), presentationSource: 'management_web',
      initiatingSessionHash: 'h', executionServerId: fx.serverId, daemonGeneration: 1,
      leaseExpiresAt: NOW + 300_000, deadline: NOW + 60_000, now: NOW,
    })).rejects.toThrow();
  });
});

describe('Owner list and mutation matrix (4.7 / 4.8)', () => {
  it('lists only the Owner\'s links and never a hash', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx);
    const intruder = await seedFixture();

    const mine = await listOwnerLinks(db, { ownerUserId: fx.ownerUserId, hostId: fx.hostId });
    expect(mine.map((l) => l.id)).toEqual([created.link.id]);
    expect(JSON.stringify(mine)).not.toContain(created.tokenHash);

    await expectRefusal(
      listOwnerLinks(db, { ownerUserId: intruder.ownerUserId, hostId: fx.hostId }),
      LINK_REFUSAL.UNAUTHORIZED,
    );
  });

  it('returns successful connection count, duration and bounded source-IP history for Owner audit', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx);
    await db.execute(
      `INSERT INTO remote_desktop_guest_sessions
         (id, link_id, host_id, browser_key_hash, actor_kind, authority_generation,
          expiry_revision, state, source_ip, connected_at, created_at, updated_at, closed_at)
       VALUES
         ($1,$2,$3,'key-1','attended_link',1,1,'closed',$4::inet,$5,$5,$6,$6),
         ($7,$2,$3,'key-2','attended_link',1,1,'active',$8::inet,$9,$9,$9,NULL)`,
      [randomUUID(), created.link.id, fx.hostId, '203.0.113.42', NOW - 120_000, NOW - 60_000,
        randomUUID(), '2001:db8::42', NOW - 30_000],
    );

    const [audited] = await listOwnerLinks(db, {
      ownerUserId: fx.ownerUserId,
      hostId: fx.hostId,
      now: NOW,
    });
    expect(audited?.connectionAudit).toEqual({
      connectionCount: 2,
      totalDurationMs: 90_000,
      lastConnectedAt: NOW - 30_000,
      recentConnections: [
        {
          ipAddress: '2001:db8::42',
          connectedAt: NOW - 30_000,
          disconnectedAt: null,
          durationMs: 30_000,
        },
        {
          ipAddress: '203.0.113.42',
          connectedAt: NOW - 120_000,
          disconnectedAt: NOW - 60_000,
          durationMs: 60_000,
        },
      ],
    });
    expect(JSON.stringify(audited)).not.toContain('key-1');
  });

  it('advances neither counter on a label edit', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx);
    const result = await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.SET_LABEL, { label: 'renamed' });

    expect(result.link.label).toBe('renamed');
    expect(result.link.authorityGeneration).toBe(created.link.authorityGeneration);
    expect(result.link.expiryRevision).toBe(created.link.expiryRevision);
    expect(result.effectsEmitted).toBe(0);
  });

  it('advances authorityGeneration on Control-to-View and records zero effects with no route', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx, { mode: 'control' });
    const result = await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.REDUCE_TO_VIEW);

    expect(result.link.mode).toBe('view');
    expect(result.link.authorityGeneration).toBe(created.link.authorityGeneration + 1);
    expect(result.link.expiryRevision).toBe(created.link.expiryRevision);
    // No live route means no legitimate delivery target. The shared contract has
    // no host-scoped downgrade, so nothing is emitted — and that is recorded
    // explicitly rather than left ambiguous.
    expect(result.effectsEmitted).toBe(0);
    const log = await db.queryOne<{ mutation: string; effects_emitted: number; authority_generation: number }>(
      'SELECT mutation, effects_emitted, authority_generation FROM remote_desktop_link_authority_log WHERE link_id = $1',
      [created.link.id],
    );
    expect(log).toMatchObject({ mutation: 'reduce_to_view', effects_emitted: 0 });
    expect(log?.authority_generation).toBe(created.link.authorityGeneration + 1);
    const effects = await db.query(
      "SELECT id FROM remote_desktop_guest_outbox WHERE host_id = $1 AND effect_type = 'downgrade'", [fx.hostId],
    );
    expect(effects).toHaveLength(0);
  });

  it('emits a route-scoped downgrade when a live route exists', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx, { mode: 'control' });
    await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: tp, now: NOW });
    const session = await openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: tp, now: NOW,
    });
    const routeId = `route-${randomUUID()}`;
    await db.execute(
      `INSERT INTO remote_desktop_host_routes (
         route_id, route_generation, host_id, actor_source, actor_audit_id,
         execution_server_id, state, guest_session_id, reserved_at, activated_at, updated_at)
       VALUES ($1, 4, $2, 'attended_link', 'audit-1', $3, 'active', $4, $5, $5, $5)`,
      [routeId, fx.hostId, fx.serverId, session.sessionId, NOW],
    );
    await db.execute(
      "UPDATE remote_desktop_guest_sessions SET state = 'active', route_id = $2, route_generation = 4 WHERE id = $1",
      [session.sessionId, routeId],
    );

    const result = await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.REDUCE_TO_VIEW);
    expect(result.effectsEmitted).toBe(1);

    const effect = await db.queryOne<{ payload: { scope: string; effect: string; routeGeneration: number } }>(
      "SELECT payload FROM remote_desktop_guest_outbox WHERE host_id = $1 AND effect_type = 'downgrade'", [fx.hostId],
    );
    expect(effect?.payload.scope).toBe('route');
    expect(effect?.payload.routeGeneration).toBe(4);
  });

  it('advances only expiryRevision on shortening and replaces the due row', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx, { kind: REMOTE_DESKTOP_LINK_KIND.UNATTENDED, durationMs: DAY });
    const earlier = NOW + DAY / 2;
    const result = await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.SHORTEN_EXPIRY, { expiresAt: earlier });

    expect(result.link.expiresAt).toBe(earlier);
    expect(result.link.expiryRevision).toBe(created.link.expiryRevision + 1);
    // Authority is untouched: a live route keeps running to the earlier deadline.
    expect(result.link.authorityGeneration).toBe(created.link.authorityGeneration);

    const due = await db.query<{ expiry_revision: number; state: string }>(
      'SELECT expiry_revision, state FROM remote_desktop_guest_expiry_due WHERE link_id = $1 ORDER BY expiry_revision',
      [created.link.id],
    );
    // The superseded row must not remain pending, or expiry fires twice.
    const pending = due.filter((d) => d.state === 'pending');
    expect(pending).toHaveLength(1);
    expect(pending[0].expiry_revision).toBe(created.link.expiryRevision + 1);
  });

  it('rejects extension, View-to-Control and host change', async () => {
    const fx = await seedFixture();
    const unattended = await createLink(fx, { kind: REMOTE_DESKTOP_LINK_KIND.UNATTENDED, durationMs: DAY });
    await expectRefusal(
      mutate(fx, unattended.link.id, REMOTE_DESKTOP_LINK_MUTATION.SHORTEN_EXPIRY, { expiresAt: NOW + DAY * 2 }),
      LINK_REFUSAL.INVALID,
    );

    const viewOnly = await createLink(fx, { mode: 'view' });
    // Already View: there is no widening path back to Control.
    await expectRefusal(
      mutate(fx, viewOnly.link.id, REMOTE_DESKTOP_LINK_MUTATION.REDUCE_TO_VIEW),
      LINK_REFUSAL.INVALID,
    );

    const other = await seedFixture();
    await expectRefusal(
      mutate(other, viewOnly.link.id, REMOTE_DESKTOP_LINK_MUTATION.SET_LABEL, { label: 'x' }),
      LINK_REFUSAL.NOT_FOUND,
    );
  });

  it('revokes with a terminal effect and closes live sessions', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx);
    await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: tp, now: NOW });
    const session = await openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: tp, now: NOW,
    });

    const result = await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.REVOKE);
    expect(result.link.state).toBe('revoked');
    expect(result.effectsEmitted).toBe(1);

    const closed = await db.queryOne<{ state: string }>(
      'SELECT state FROM remote_desktop_guest_sessions WHERE id = $1', [session.sessionId],
    );
    expect(closed?.state).toBe('closed');
    const terminal = await db.queryOne<{ payload: { scope: string } }>(
      "SELECT payload FROM remote_desktop_guest_outbox WHERE host_id = $1 AND effect_type = 'terminal'", [fx.hostId],
    );
    // No route existed, so host scope carries the ordered terminal fact.
    expect(terminal?.payload.scope).toBe('host');
  });

  it('isolates revoke to one link', async () => {
    const fx = await seedFixture();
    const a = await createLink(fx, { label: 'a' });
    const b = await createLink(fx, { label: 'b' });
    await mutate(fx, a.link.id, REMOTE_DESKTOP_LINK_MUTATION.REVOKE);

    const links = await listOwnerLinks(db, { ownerUserId: fx.ownerUserId, hostId: fx.hostId });
    expect(links.find((l) => l.id === a.link.id)?.state).toBe('revoked');
    expect(links.find((l) => l.id === b.link.id)?.state).toBe('active');
  });

  it('refuses a replayed grant for a second distinct mutation', async () => {
    const fx = await seedFixture();
    const created = await createLink(fx);
    const requestId = newRequestId();
    const action = {
      kind: 'remote_desktop.link.mutate', hostId: fx.hostId, linkId: created.link.id,
      mutation: REMOTE_DESKTOP_LINK_MUTATION.SET_LABEL, label: 'first', expiresAt: null,
    };
    const grant = await mintGrant(fx, action, requestId);
    await mutateGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant, requestId,
      hostId: fx.hostId, linkId: created.link.id,
      mutation: REMOTE_DESKTOP_LINK_MUTATION.SET_LABEL, label: 'first',
      privacy: fx.privacy, now: NOW, retainUntil: RETAIN,
    });

    // Same grant, different action: must not authorize the second change.
    await expectRefusal(mutateGuestLink(db, {
      ownerUserId: fx.ownerUserId, accountSession: fx.session, stepUpToken: grant, requestId,
      hostId: fx.hostId, linkId: created.link.id,
      mutation: REMOTE_DESKTOP_LINK_MUTATION.SET_LABEL, label: 'second',
      privacy: fx.privacy, now: NOW, retainUntil: RETAIN,
    }), LINK_REFUSAL.STEP_UP_REQUIRED);

    const links = await listOwnerLinks(db, { ownerUserId: fx.ownerUserId, hostId: fx.hostId });
    expect(links[0].label).toBe('first');
  });
});

describe('a link is its owner\'s authority (disabled owner)', () => {
  it('a disabled owner\'s link admits nobody (claim and session open are refused like an unknown link), and works again once the owner is active', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx, { mode: 'control' });
    await db.execute("UPDATE users SET status = 'disabled' WHERE id = $1", [fx.ownerUserId]);
    await expectRefusal(
      claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: tp, now: NOW }),
      LINK_REFUSAL.NOT_FOUND,
    );
    await db.execute("UPDATE users SET status = 'active' WHERE id = $1", [fx.ownerUserId]);
    expect(await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: tp, now: NOW })).toEqual({ claimed: true });
    await db.execute("UPDATE users SET status = 'disabled' WHERE id = $1", [fx.ownerUserId]);
    await expectRefusal(
      openOrResumeLinkSession(db, { linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: tp, now: NOW }),
      LINK_REFUSAL.NOT_FOUND,
    );
    await db.execute("UPDATE users SET status = 'active' WHERE id = $1", [fx.ownerUserId]);
    expect((await openOrResumeLinkSession(db, { linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: tp, now: NOW })).resumed).toBe(false);
  });
});

describe('browser claim and session binding (4.9 / 4.10)', () => {
  it('keeps a single-use link on one browser while allowing that browser to refresh', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx, { usePolicy: REMOTE_DESKTOP_LINK_USE_POLICY.SINGLE_USE });

    expect(await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: `${tp}-a`, now: NOW }))
      .toEqual({ claimed: true });
    // The competitor gets the same refusal an unknown link produces.
    await expectRefusal(
      claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: `${tp}-b`, now: NOW + 1 }),
      LINK_REFUSAL.NOT_FOUND,
    );
    // The original browser re-proving is not a second claim.
    expect(await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: `${tp}-a`, now: NOW + 2 }))
      .toEqual({ claimed: false });
  });

  it('resolves a concurrent single-use first claim to exactly one owner', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx, { usePolicy: REMOTE_DESKTOP_LINK_USE_POLICY.SINGLE_USE });
    const results = await Promise.allSettled([
      claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: `${tp}-a`, now: NOW }),
      claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: `${tp}-b`, now: NOW }),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled' && r.value.claimed);
    expect(won).toHaveLength(1);
  });

  it('refuses a lost-key browser without disclosing the claim', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx, { usePolicy: REMOTE_DESKTOP_LINK_USE_POLICY.SINGLE_USE });
    await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: `${tp}-orig`, now: NOW });

    // The user cleared storage and generated a new key.
    await expectRefusal(openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: `${tp}-new`, now: NOW + 1,
    }), LINK_REFUSAL.NOT_FOUND);
  });

  it('resumes the exact session rather than opening a duplicate', async () => {
    const tp = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx);
    await claimLinkBrowser(db, { linkId: created.link.id, browserKeyThumbprint: tp, now: NOW });

    const first = await openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: tp, now: NOW,
    });
    const second = await openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: tp, now: NOW + 5,
    });

    expect(second.sessionId).toBe(first.sessionId);
    expect(second.resumed).toBe(true);
    const live = await db.query(
      "SELECT id FROM remote_desktop_guest_sessions WHERE link_id = $1 AND state IN ('admitting','active')",
      [created.link.id],
    );
    expect(live).toHaveLength(1);
  });

  it('lets a reusable link admit different browsers while keeping one live session per browser', async () => {
    const first = newThumbprint();
    const second = newThumbprint();
    const fx = await seedFixture();
    const created = await createLink(fx, { usePolicy: REMOTE_DESKTOP_LINK_USE_POLICY.REUSABLE });

    expect(await claimLinkBrowser(db, {
      linkId: created.link.id, browserKeyThumbprint: first, now: NOW,
    })).toEqual({ claimed: true });
    expect(await claimLinkBrowser(db, {
      linkId: created.link.id, browserKeyThumbprint: second, now: NOW + 1,
    })).toEqual({ claimed: true });

    const firstSession = await openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: first, now: NOW + 2,
    });
    const secondSession = await openOrResumeLinkSession(db, {
      linkId: created.link.id, hostId: fx.hostId, browserKeyThumbprint: second, now: NOW + 3,
    });
    expect(secondSession.sessionId).not.toBe(firstSession.sessionId);
    expect(await db.query(
      "SELECT id FROM remote_desktop_guest_sessions WHERE link_id = $1 AND state IN ('admitting','active')",
      [created.link.id],
    )).toHaveLength(2);
  });
});

describe('public proof and sticky bootstrap (5.1–5.4)', () => {
  it('requires login without disclosing the invite, then resolves a valid invitation for an authenticated user', async () => {
    const fx = await seedFixture({ endpointRole: 'full' });
    await db.execute(
      `UPDATE servers
          SET status = 'online', last_heartbeat_at = $2
        WHERE id = $1`,
      [fx.serverId, Date.now()],
    );
    const created = await createLink(fx);
    await endPrivacy(fx);

    const jwtKey = 'authenticated-guest-test-jwt-signing-key-000000';
    const app = buildApp({
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'authenticated-guest-test-bot-key-00000000',
      DB: db,
      NODE_ENV: 'test',
      ALLOWED_ORIGINS: 'http://localhost',
    } as Env);
    const anonymousValid = await app.request('/api/remote-desktop/guest/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    const anonymousUnknown = await app.request('/api/remote-desktop/guest/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: newBearer().token }),
    });
    expect(anonymousValid.status).toBe(401);
    expect(anonymousUnknown.status).toBe(401);
    const anonymousBodies = await Promise.all([anonymousValid.text(), anonymousUnknown.text()]);
    expect(anonymousBodies[0]).toBe(anonymousBodies[1]);
    expect(anonymousBodies.join('')).not.toContain(fx.serverId);

    const authHeaders = await browserAuthHeaders(jwtKey);
    const challengeResponse = await app.request('/api/remote-desktop/guest/challenge', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ token: created.token }),
    });
    expect(challengeResponse.status).toBe(200);
    const challenge = await challengeResponse.json() as {
      keyAlgorithm: 'ECDSA-P256-SHA256'; challengeId: string; challenge: string;
    };
    const key = newBrowserProofKey();
    const signature = sign(
      'sha256',
      remoteDesktopBrowserClaimSignaturePreimage(
        Buffer.from(challenge.challengeId, 'base64url'),
        Buffer.from(challenge.challenge, 'base64url'),
        Buffer.from(key.browserKeyThumbprint, 'base64url'),
      ),
      { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    const resolved = await app.request('/api/remote-desktop/guest/resolve', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        keyAlgorithm: challenge.keyAlgorithm,
        challengeId: challenge.challengeId,
        challenge: challenge.challenge,
        browserPublicKeySpki: key.browserPublicKeySpki,
        browserKeyThumbprint: key.browserKeyThumbprint,
        signature,
      }),
    });

    expect(resolved.status).toBe(200);
    await expect(resolved.json()).resolves.toMatchObject({
      status: 'ready',
      serverId: fx.serverId,
      hostId: fx.hostId,
    });
  });

  it('gives authenticated users bounded invalid, expired and offline invitation hints without internal ids', async () => {
    const fx = await seedFixture({ endpointRole: 'full' });
    await db.execute(
      `UPDATE servers SET status = 'online', last_heartbeat_at = $2 WHERE id = $1`,
      [fx.serverId, Date.now()],
    );
    const expired = await createLink(fx, {
      kind: REMOTE_DESKTOP_LINK_KIND.UNATTENDED,
      durationMs: DAY,
    });
    const live = await createLink(fx);
    await endPrivacy(fx);
    const jwtKey = 'authenticated-refusal-test-jwt-signing-key-0000';
    const app = buildApp({
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'authenticated-refusal-test-bot-key-000000',
      DB: db,
      NODE_ENV: 'test',
      ALLOWED_ORIGINS: 'http://localhost',
    } as Env);
    const authHeaders = await browserAuthHeaders(jwtKey);

    const resolve = async (token: string) => {
      const challengeResponse = await app.request('/api/remote-desktop/guest/challenge', {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ token }),
      });
      const challenge = await challengeResponse.json() as {
        keyAlgorithm: 'ECDSA-P256-SHA256'; challengeId: string; challenge: string;
      };
      const key = newBrowserProofKey();
      const signature = sign(
        'sha256',
        remoteDesktopBrowserClaimSignaturePreimage(
          Buffer.from(challenge.challengeId, 'base64url'),
          Buffer.from(challenge.challenge, 'base64url'),
          Buffer.from(key.browserKeyThumbprint, 'base64url'),
        ),
        { key: key.privateKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
      return app.request('/api/remote-desktop/guest/resolve', {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({
          keyAlgorithm: challenge.keyAlgorithm,
          challengeId: challenge.challengeId,
          challenge: challenge.challenge,
          browserPublicKeySpki: key.browserPublicKeySpki,
          browserKeyThumbprint: key.browserKeyThumbprint,
          signature,
        }),
      });
    };

    const unknown = await resolve(newBearer().token);
    const expiredResponse = await resolve(expired.token);
    await db.execute(
      `UPDATE servers SET status = 'offline', last_heartbeat_at = $2 WHERE id = $1`,
      [fx.serverId, Date.now()],
    );
    const offline = await resolve(live.token);
    const bodies = await Promise.all([unknown.text(), expiredResponse.text(), offline.text()]);
    expect(bodies).toEqual([
      '{"status":"invitation_invalid"}',
      '{"status":"invitation_expired"}',
      '{"status":"device_offline"}',
    ]);
    expect(bodies.join('')).not.toContain(fx.serverId);
    expect(bodies.join('')).not.toContain(fx.hostId);
  });

  it('requires login before password proof and safely rejects a logged-in wrong password', async () => {
    const fx = await seedFixture({ endpointRole: 'full' });
    await db.execute(
      `UPDATE servers SET status = 'online', last_heartbeat_at = $2 WHERE id = $1`,
      [fx.serverId, Date.now()],
    );
    const serverSecret = 'authenticated-password-test-secret-000000000';
    const material = await deriveUnattendedPasswordVerifier({
      password: 'correct-horse-battery-42!',
      peppers: createServerUnattendedPasswordPepperRing(serverSecret),
    });
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: fx.session,
      privacyEpoch: fx.privacy,
      mutation: { hostId: fx.hostId, action: 'set', requestId: newRequestId() },
      material,
      now: NOW,
    }));
    await endPrivacy(fx);
    const app = buildApp({
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: serverSecret,
      BOT_ENCRYPTION_KEY: serverSecret,
      DB: db,
      NODE_ENV: 'test',
      ALLOWED_ORIGINS: 'http://localhost',
    } as Env);
    const key = newBrowserProofKey();
    const publicId = await db.queryOne<{ public_id: string }>(
      "SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'",
      [fx.hostId],
    );
    const body = JSON.stringify({
      publicNodeId: Number(publicId!.public_id),
      password: 'definitely-the-wrong-password!',
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
    });
    const anonymous = await app.request('/api/remote-desktop/unattended-password/proof', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(anonymous.status).toBe(401);
    const response = await app.request('/api/remote-desktop/unattended-password/proof', {
      method: 'POST',
      headers: await browserAuthHeaders(serverSecret),
      body,
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('{"status":"password_invalid"}');
  });

  it('returns one identical unavailable body for every pre-proof failure', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx);
    await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.REVOKE);

    const outcomes = await Promise.all([
      proveLink('not-canonical', key),
      proveLink(newBearer().token, key),
      proveLink(created.token, key),
    ]);

    for (const outcome of outcomes) {
      expect(outcome.ok).toBe(false);
      // Byte-identical: unknown, malformed and revoked are indistinguishable.
      expect(JSON.stringify(outcome)).toBe(JSON.stringify(outcomes[0]));
      expect(JSON.stringify(outcome)).not.toContain(fx.serverId);
      expect(JSON.stringify(outcome)).not.toContain(fx.hostId);
    }
  });

  it('discloses serverId and a bootstrap only after successful proof', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx);

    await endPrivacy(fx);
    const proof = await proveLink(created.token, key);
    expect(proof.ok).toBe(true);
    if (!proof.ok) return;
    expect(proof.serverId).toBe(fx.serverId);
    expect(proof.bootstrapTicket).toHaveLength(43);

    // Stored hash-only.
    const stored = await db.queryOne<{ ticket_hash: string }>(
      'SELECT ticket_hash FROM remote_desktop_guest_bootstraps WHERE host_id = $1', [fx.hostId],
    );
    expect(stored?.ticket_hash).not.toBe(proof.bootstrapTicket);
  });

  it('lets reusable links prove from different browsers and lets single-use links refresh only with their original key', async () => {
    const fx = await seedFixture();
    const reusable = await createLink(fx, { usePolicy: REMOTE_DESKTOP_LINK_USE_POLICY.REUSABLE });
    await endPrivacy(fx);
    expect((await proveLink(reusable.token, newBrowserProofKey())).ok).toBe(true);
    expect((await proveLink(reusable.token, newBrowserProofKey(), { now: NOW + 1 })).ok).toBe(true);

    const fxSingle = await seedFixture();
    const single = await createLink(fxSingle, { usePolicy: REMOTE_DESKTOP_LINK_USE_POLICY.SINGLE_USE });
    await endPrivacy(fxSingle);
    const original = newBrowserProofKey();
    expect((await proveLink(single.token, original)).ok).toBe(true);
    expect((await proveLink(single.token, original, { now: NOW + 1 })).ok).toBe(true);
    expect((await proveLink(single.token, newBrowserProofKey(), { now: NOW + 2 })).ok).toBe(false);
  });

  it('redeems once on the owning pod and refuses replay', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx);
    await endPrivacy(fx);
    const proof = await proveLink(created.token, key);
    if (!proof.ok) throw new Error('proof failed');

    const redeemed = await redeemBootstrap(db, {
      proof: makeBootstrapProof(proof.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      now: NOW + 10,
    });
    expect(redeemed?.hostId).toBe(fx.hostId);

    expect(await redeemBootstrap(db, {
      proof: makeBootstrapProof(proof.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      now: NOW + 11,
    })).toBeNull();
  });

  it('atomically binds redemption to one durable session and privacy-registry route', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx);
    await endPrivacy(fx);
    const proof = await proveLink(created.token, key);
    if (!proof.ok) throw new Error('proof failed');

    const admitted = await redeemBootstrapForRoute({
      db,
      proof: makeBootstrapProof(proof.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      routeGeneration: 17,
      clientIp: '203.0.113.77',
      now: NOW + 10,
    });
    expect(admitted).toMatchObject({
      sessionId: expect.any(String),
      routeGeneration: 17,
      actor: {
        source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
        hostId: fx.hostId,
      },
    });
    const durable = await db.queryOne<{
      state: string; route_id: string; route_generation: number; actor_source: string;
      guest_session_id: string;
      source_ip: string;
    }>(
      `SELECT s.state, s.route_id, s.route_generation, host(s.source_ip) AS source_ip,
              r.actor_source, r.guest_session_id
         FROM remote_desktop_guest_sessions s
         JOIN remote_desktop_host_routes r
           ON r.guest_session_id = s.id AND r.route_id = s.route_id
        WHERE s.id = $1`,
      [admitted!.sessionId],
    );
    expect(durable).toEqual({
      state: 'admitting',
      route_id: admitted!.sessionId,
      route_generation: 17,
      actor_source: REMOTE_DESKTOP_ACTOR_SOURCE.ATTENDED_LINK,
      guest_session_id: admitted!.sessionId,
      source_ip: '203.0.113.77',
    });
    const duplicate = await proveLink(created.token, key);
    if (!duplicate.ok) throw new Error('duplicate proof failed');
    expect(await redeemBootstrapForRoute({
      db,
      proof: makeBootstrapProof(duplicate.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      routeGeneration: 17,
      clientIp: '203.0.113.77',
      now: NOW + 11,
    })).toBeNull();
    expect(await db.queryOne<{ redeemed_at: number | null }>(
      'SELECT redeemed_at FROM remote_desktop_guest_bootstraps WHERE ticket_hash = $1',
      [hashBootstrapTicket(duplicate.bootstrapTicket)],
    )).toEqual({ redeemed_at: null });
    expect(await redeemBootstrapForRoute({
      db,
      proof: makeBootstrapProof(proof.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      routeGeneration: 17,
      clientIp: '203.0.113.77',
      now: NOW + 11,
    })).toBeNull();
  });

  it('refuses wrong pod, wrong browser, expiry and superseded generation', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx, { mode: 'control' });
    await endPrivacy(fx);

    const wrongPod = await proveLink(created.token, key);
    if (!wrongPod.ok) throw new Error('proof failed');
    expect(await redeemBootstrap(db, {
      proof: makeBootstrapProof(wrongPod.bootstrapTicket, key),
      redeemingServerId: 'srv-other-pod',
      now: NOW + 1,
    })).toBeNull();

    const wrongBrowser = await proveLink(created.token, key);
    if (!wrongBrowser.ok) throw new Error('proof failed');
    const otherKey = newBrowserProofKey();
    expect(await redeemBootstrap(db, {
      proof: makeBootstrapProof(wrongBrowser.bootstrapTicket, otherKey),
      redeemingServerId: fx.serverId,
      now: NOW + 1,
    })).toBeNull();

    const expired = await proveLink(created.token, key, { ttlMs: 1_000 });
    if (!expired.ok) throw new Error('proof failed');
    expect(await redeemBootstrap(db, {
      proof: makeBootstrapProof(expired.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      now: NOW + 5_000,
    })).toBeNull();

    // Issue, then narrow the authority underneath it.
    const stale = await proveLink(created.token, key);
    if (!stale.ok) throw new Error('proof failed');
    // Reopen a fresh epoch: the reduction is a secret-bearing mutation.
    const epochId = randomUUID();
    const reopened = await beginPrivacyEpoch(db, {
      hostId: fx.hostId, epochId, presentationSource: 'management_web',
      initiatingSessionHash: 'h', executionServerId: fx.serverId, daemonGeneration: 1,
      leaseExpiresAt: NOW + 300_000, deadline: NOW + 60_000, now: NOW,
    });
    fx.privacy = { epochId, revision: reopened.revision };
    await mutate(fx, created.link.id, REMOTE_DESKTOP_LINK_MUTATION.REDUCE_TO_VIEW);
    expect(await redeemBootstrap(db, {
      proof: makeBootstrapProof(stale.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      now: NOW + 1,
    })).toBeNull();
  });

  it('treats a fabricated ticket as unredeemable', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const ticket = randomBytes(32).toString('base64url');
    expect(await redeemBootstrap(db, {
      proof: makeBootstrapProof(ticket, key),
      redeemingServerId: fx.serverId,
      now: NOW,
    })).toBeNull();
  });

  it('refuses proof while the host privacy gate is closed without poisoning the browser claim', async () => {
    const firstKey = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx);
    // The epoch opened during seeding is still live, so admission is closed.
    const proof = await proveLink(created.token, firstKey);
    expect(proof.ok).toBe(false);

    // A transient refusal consumes its challenge but must not bind the link to
    // a key that never received a bootstrap ticket.
    expect(await db.queryOne(
      'SELECT link_id FROM remote_desktop_guest_browser_claims WHERE link_id = $1',
      [created.link.id],
    )).toBeNull();

    // Once privacy reopens, a freshly loaded page may prove with its newly
    // generated key and becomes the one durable browser owner.
    await endPrivacy(fx);
    const retried = await proveLink(created.token, newBrowserProofKey(), { now: NOW + 3 });
    expect(retried.ok).toBe(true);
    expect(await db.queryOne(
      'SELECT link_id FROM remote_desktop_guest_browser_claims WHERE link_id = $1',
      [created.link.id],
    )).not.toBeNull();
  });

  it('sweeps expired unredeemed tickets and keeps redeemed ones', async () => {
    const key = newBrowserProofKey();
    const fx = await seedFixture();
    const created = await createLink(fx);
    await endPrivacy(fx);
    const keep = await proveLink(created.token, key);
    if (!keep.ok) throw new Error('proof failed');
    await redeemBootstrap(db, {
      proof: makeBootstrapProof(keep.bootstrapTicket, key),
      redeemingServerId: fx.serverId,
      now: NOW + 1,
    });
    await proveLink(created.token, key, { ttlMs: 1_000 });

    // The sweep is fleet-wide, so assert on this host rather than a global count.
    await sweepExpiredBootstraps(db, { now: NOW + 10_000 });
    const rows = await db.query<{ redeemed_at: number | null }>(
      'SELECT redeemed_at FROM remote_desktop_guest_bootstraps WHERE host_id = $1', [fx.hostId],
    );
    expect(rows).toHaveLength(1);
    // The surviving row is the redeemed one; redeemed tickets are kept for audit.
    expect(rows[0].redeemed_at).not.toBeNull();
  });
});

describe('saved password devices (real PostgreSQL)', () => {
  async function seedSavedPassword() {
    const fx = await seedFixture({ endpointRole: 'full' });
    await db.execute('UPDATE servers SET status = $2, last_heartbeat_at = $3 WHERE id = $1', [fx.serverId, 'online', NOW]);
    const material = await deriveUnattendedPasswordVerifier({
      password: 'correct-horse-battery-42!',
      peppers: createServerUnattendedPasswordPepperRing('saved-device-test-secret-012345678901234567890123'),
    });
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: fx.session, privacyEpoch: fx.privacy,
      mutation: { hostId: fx.hostId, action: 'set', requestId: newRequestId() }, material, now: NOW,
    }));
    await endPrivacy(fx);
    const publicId = (await db.queryOne<{ public_id: string }>(
      'SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = \'active\'', [fx.hostId],
    ))!.public_id;
    const key = newBrowserProofKey();
    const issued = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId, publicNodeId: publicId, credentialGeneration: 1,
      browserPublicKeySpki: key.browserPublicKeySpki, browserKeyThumbprint: key.browserKeyThumbprint,
      now: NOW + 10, fullEndpointEligible: async () => true, endpointEligible: async () => true,
    });
    if (!issued?.ok) throw new Error('password bootstrap failed');
    const userId = `u_saved_${randomUUID()}`;
    await createUser(db, userId);
    return { fx, material, publicId, key, issued, userId };
  }

  async function reShield(fx: Fixture, now: number) {
    const epoch = await beginPrivacyEpoch(db, {
      hostId: fx.hostId, epochId: randomUUID(), presentationSource: 'management_web',
      initiatingSessionHash: `saved-device-${now}`, executionServerId: fx.serverId,
      daemonGeneration: 1, leaseExpiresAt: NOW + 300_000, deadline: NOW + 60_000, now,
    });
    fx.privacy = { epochId: epoch.epochId, revision: epoch.revision };
  }

  it('saves only after a password proof and revokes the locator on rotation/disable', async () => {
    const fx = await seedFixture({ endpointRole: 'full' });
    await db.execute('UPDATE servers SET status = $2, last_heartbeat_at = $3 WHERE id = $1', [fx.serverId, 'online', NOW]);
    const material = await deriveUnattendedPasswordVerifier({
      password: 'correct-horse-battery-42!',
      peppers: createServerUnattendedPasswordPepperRing('saved-device-test-secret-012345678901234567890123'),
    });
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: fx.session,
      privacyEpoch: fx.privacy,
      mutation: { hostId: fx.hostId, action: 'set', requestId: newRequestId() },
      material,
      now: NOW,
    }));
    await endPrivacy(fx);
    const publicId = (await db.queryOne<{ public_id: string }>(
      'SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = \'active\'', [fx.hostId],
    ))!.public_id;
    const key = newBrowserProofKey();
    const issued = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId,
      publicNodeId: publicId,
      credentialGeneration: 1,
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      now: NOW + 10,
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
    });
    expect(issued?.ok).toBe(true);
    if (!issued?.ok) throw new Error('password bootstrap failed');
    const guestUserId = `u_saved_${randomUUID()}`;
    await createUser(db, guestUserId);
    const saved = await saveRemoteDesktopDevice(db, {
      userId: guestUserId,
      publicNodeId: publicId,
      bootstrapTicket: issued!.bootstrapTicket,
      browserKeyThumbprint: key.browserKeyThumbprint,
      now: NOW + 11,
    });
    expect(saved?.publicNodeId).toBe(publicId);
    expect((await listSavedRemoteDesktopDevices(db, guestUserId, NOW + 12))).toHaveLength(1);
    expect(await removeSavedRemoteDesktopDevice(db, guestUserId, saved!.id)).toBe(true);
    expect(await listSavedRemoteDesktopDevices(db, guestUserId, NOW + 13)).toHaveLength(0);

    const key2 = newBrowserProofKey();
    const issued2 = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId,
      publicNodeId: publicId,
      credentialGeneration: 1,
      browserPublicKeySpki: key2.browserPublicKeySpki,
      browserKeyThumbprint: key2.browserKeyThumbprint,
      now: NOW + 20,
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
    });
    expect(issued2?.ok).toBe(true);
    if (!issued2?.ok) throw new Error('second password bootstrap failed');
    const saved2 = await saveRemoteDesktopDevice(db, {
      userId: guestUserId,
      publicNodeId: publicId,
      bootstrapTicket: issued2!.bootstrapTicket,
      browserKeyThumbprint: key2.browserKeyThumbprint,
      now: NOW + 21,
    });
    expect(saved2).not.toBeNull();
    await rotateOwnerPublicNodeId(db, {
      accountSession: fx.session,
      hostId: fx.hostId,
      requestId: newRequestId(),
      now: NOW + 22,
    });
    expect(await listSavedRemoteDesktopDevices(db, guestUserId, NOW + 23)).toHaveLength(0);
    const reShield = await beginPrivacyEpoch(db, {
      hostId: fx.hostId,
      epochId: randomUUID(),
      presentationSource: 'management_web',
      initiatingSessionHash: 'saved-device-reshield',
      executionServerId: fx.serverId,
      daemonGeneration: 1,
      leaseExpiresAt: NOW + 300_000,
      deadline: NOW + 60_000,
      now: NOW + 25,
    });
    fx.privacy = { epochId: reShield.epochId, revision: reShield.revision };
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: fx.session,
      privacyEpoch: fx.privacy,
      mutation: { hostId: fx.hostId, action: 'disable', requestId: newRequestId() },
      material: null,
      now: NOW + 30,
    }));
    expect(await listSavedRemoteDesktopDevices(db, guestUserId, NOW + 31)).toHaveLength(0);
  });

  it('authorizes a post-TTL live session, then fences closed/stale sessions and invalid proofs', async () => {
    const { fx, publicId, key, issued, userId } = await seedSavedPassword();
    const admitted = await redeemBootstrapForRoute({
      db, proof: makeBootstrapProof(issued.bootstrapTicket, key), redeemingServerId: fx.serverId,
      routeGeneration: 1, clientIp: '127.0.0.1', now: NOW + 20,
    });
    expect(admitted?.sessionId).toBeTruthy();
    const afterTtl = await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: issued.bootstrapTicket,
      browserKeyThumbprint: key.browserKeyThumbprint, now: NOW + 120_000,
    });
    expect(afterTtl).not.toBeNull();
    const staleKey = newBrowserProofKey();
    const staleIssued = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId, publicNodeId: publicId, credentialGeneration: 1,
      browserPublicKeySpki: staleKey.browserPublicKeySpki, browserKeyThumbprint: staleKey.browserKeyThumbprint,
      now: NOW + 30, fullEndpointEligible: async () => true, endpointEligible: async () => true,
    });
    if (!staleIssued?.ok) throw new Error('stale-session bootstrap failed');
    const staleAdmission = await redeemBootstrapForRoute({
      db, proof: makeBootstrapProof(staleIssued.bootstrapTicket, staleKey), redeemingServerId: fx.serverId,
      routeGeneration: 2, clientIp: '127.0.0.1', now: NOW + 31,
    });
    await db.execute('UPDATE remote_desktop_guest_sessions SET password_generation = $2 WHERE id = $1', [staleAdmission!.sessionId, 999]);
    expect(await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: staleIssued.bootstrapTicket,
      browserKeyThumbprint: staleKey.browserKeyThumbprint, now: NOW + 120_000,
    })).toBeNull();
    await db.execute("UPDATE remote_desktop_guest_sessions SET state = 'closed' WHERE id = $1", [admitted!.sessionId]);
    expect(await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: issued.bootstrapTicket,
      browserKeyThumbprint: key.browserKeyThumbprint, now: NOW + 120_001,
    })).toBeNull();

    const unknown = await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: randomBytes(32).toString('base64url'),
      browserKeyThumbprint: key.browserKeyThumbprint, now: NOW + 1,
    });
    expect(unknown).toBeNull();
    expect(await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: String(Number(publicId) + 1), bootstrapTicket: issued.bootstrapTicket,
      browserKeyThumbprint: key.browserKeyThumbprint, now: NOW + 1,
    })).toBeNull();
    expect(await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: issued.bootstrapTicket,
      browserKeyThumbprint: newBrowserProofKey().browserKeyThumbprint, now: NOW + 1,
    })).toBeNull();
    const expiredKey = newBrowserProofKey();
    const expired = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId, publicNodeId: publicId, credentialGeneration: 1,
      browserPublicKeySpki: expiredKey.browserPublicKeySpki, browserKeyThumbprint: expiredKey.browserKeyThumbprint,
      now: NOW + 2, ttlMs: 1, fullEndpointEligible: async () => true, endpointEligible: async () => true,
    });
    expect(expired?.ok).toBe(true);
    expect(await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: expired!.bootstrapTicket,
      browserKeyThumbprint: expiredKey.browserKeyThumbprint, now: NOW + 100,
    })).toBeNull();
    const linkTicket = randomBytes(32).toString('base64url');
    await db.execute(
      `INSERT INTO remote_desktop_guest_bootstraps
       (ticket_hash, ticket_hash_version, host_id, link_id, target_server_id, actor_source, mode,
        authority_generation, expiry_revision, credential_generation, browser_key_hash,
        browser_public_key_spki, expires_at, created_at)
       VALUES ($1,'v1',$2,NULL,$3,'attended_link','control',1,NULL,1,$4,$5,$6,$6)`,
      [hashBootstrapTicket(linkTicket), fx.hostId, fx.serverId, 'link-hash', key.browserPublicKeySpki, NOW + 100_000],
    );
    expect(await saveRemoteDesktopDevice(db, {
      userId, publicNodeId: publicId, bootstrapTicket: linkTicket,
      browserKeyThumbprint: key.browserKeyThumbprint, now: NOW + 1,
    })).toBeNull();
  });

  it('revokes on password change/disable and isolates users', async () => {
    const first = await seedSavedPassword();
    const saved = await saveRemoteDesktopDevice(db, {
      userId: first.userId, publicNodeId: first.publicId, bootstrapTicket: first.issued.bootstrapTicket,
      browserKeyThumbprint: first.key.browserKeyThumbprint, now: NOW + 11,
    });
    expect(saved).not.toBeNull();
    const otherUser = `u_other_${randomUUID()}`;
    await createUser(db, otherUser);
    expect(await listSavedRemoteDesktopDevices(db, otherUser, NOW + 12)).toHaveLength(0);
    expect(await removeSavedRemoteDesktopDevice(db, otherUser, saved!.id)).toBe(false);
    expect(await listSavedRemoteDesktopDevices(db, first.userId, NOW + 13)).toHaveLength(1);
    await reShield(first.fx, NOW + 20);
    const changed = await deriveUnattendedPasswordVerifier({
      password: 'changed-horse-battery-42!',
      peppers: createServerUnattendedPasswordPepperRing('saved-device-test-secret-012345678901234567890123'),
    });
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: first.fx.session, privacyEpoch: first.fx.privacy,
      mutation: { hostId: first.fx.hostId, action: 'change', requestId: newRequestId() }, material: changed, now: NOW + 21,
    }));
    expect(await listSavedRemoteDesktopDevices(db, first.userId, NOW + 22)).toHaveLength(0);

    const second = await seedSavedPassword();
    const savedSecond = await saveRemoteDesktopDevice(db, {
      userId: second.userId, publicNodeId: second.publicId, bootstrapTicket: second.issued.bootstrapTicket,
      browserKeyThumbprint: second.key.browserKeyThumbprint, now: NOW + 11,
    });
    expect(savedSecond).not.toBeNull();
    await reShield(second.fx, NOW + 20);
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: second.fx.session, privacyEpoch: second.fx.privacy,
      mutation: { hostId: second.fx.hostId, action: 'disable', requestId: newRequestId() }, material: null, now: NOW + 21,
    }));
    expect(await listSavedRemoteDesktopDevices(db, second.userId, NOW + 22)).toHaveLength(0);
  });
});

describe('hash discipline', () => {
  it('uses the frozen domain-separated preimage', async () => {
    const raw = randomBytes(32);
    const token = raw.toString('base64url');
    const expected = createHash('sha256')
      .update(REMOTE_DESKTOP_LINK_TOKEN.HASH_DOMAIN, 'utf8')
      .update(Buffer.from([0]))
      .update(raw)
      .digest('hex');
    expect(hashLinkToken(token)).toBe(expected);
    // A bare digest without domain separation must not match.
    expect(hashLinkToken(token)).not.toBe(createHash('sha256').update(raw).digest('hex'));
  });
});

describe('account-bound bootstrap invalidation on account deletion (PostgreSQL)', () => {
  it('deletes unredeemed bound tickets atomically in deleteUser, refuses deleted-bound rows even on raw DELETE FROM users, and keeps anonymous/pre-migration tickets working in OSS and legacy plugin modes', async () => {
    const fx = await seedFixture({ endpointRole: 'full' });
    await db.execute('UPDATE servers SET status = $2, last_heartbeat_at = $3 WHERE id = $1', [fx.serverId, 'online', NOW]);
    const verifier = await deriveUnattendedPasswordVerifier({
      password: 'bound-delete-horse-42!',
      peppers: createServerUnattendedPasswordPepperRing('test-secret-012345678901234567890123456789'),
    });
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: fx.session, privacyEpoch: fx.privacy,
      mutation: { hostId: fx.hostId, action: 'set', requestId: newRequestId() }, material: verifier, now: NOW + 1,
    }));
    await endPrivacy(fx);
    const publicId = (await db.queryOne<{ public_id: string }>(
      "SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'", [fx.hostId],
    ))!.public_id;

    // 1. User deleted cleanly via deleteUserAtomic -> unredeemed bound bootstrap is deleted atomically
    const userAtomicId = `u_del_atomic_${randomUUID()}`;
    await createUser(db, userAtomicId);
    const keyAtomic = newBrowserProofKey();
    const issuedAtomic = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId,
      publicNodeId: publicId,
      credentialGeneration: 1,
      browserPublicKeySpki: keyAtomic.browserPublicKeySpki,
      browserKeyThumbprint: keyAtomic.browserKeyThumbprint,
      actorUserId: userAtomicId,
      now: NOW + 3,
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
    });
    expect(issuedAtomic?.ok).toBe(true);
    await deleteUser(db, userAtomicId);
    const remainingAtomic = await db.queryOne<{ actor_user_id: string | null }>(
      'SELECT actor_user_id FROM remote_desktop_guest_bootstraps WHERE ticket_hash = $1',
      [hashBootstrapTicket(issuedAtomic!.bootstrapTicket)],
    );
    expect(remainingAtomic).toBeNull();
    expect(await redeemBootstrapForRoute({
      db,
      proof: makeBootstrapProof(issuedAtomic!.bootstrapTicket, keyAtomic),
      redeemingServerId: fx.serverId,
      routeGeneration: 701,
      clientIp: '127.0.0.1',
      now: NOW + 4,
    })).toBeNull();

    // 2. Even if deleted by raw SQL (ON DELETE SET NULL leaving actor_user_bound=TRUE, actor_user_id=NULL), redeem refuses even in anonymous-allowing plugin/OSS modes
    const userRawId = `u_del_raw_${randomUUID()}`;
    await createUser(db, userRawId);
    const keyRaw = newBrowserProofKey();
    const issuedRaw = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId,
      publicNodeId: publicId,
      credentialGeneration: 1,
      browserPublicKeySpki: keyRaw.browserPublicKeySpki,
      browserKeyThumbprint: keyRaw.browserKeyThumbprint,
      actorUserId: userRawId,
      now: NOW + 5,
      fullEndpointEligible: async () => true,
      endpointEligible: async () => true,
    });
    expect(issuedRaw?.ok).toBe(true);
    await db.execute('DELETE FROM users WHERE id = $1', [userRawId]);
    const orphanedRow = await db.queryOne<{ actor_user_id: string | null; actor_user_bound: boolean }>(
      'SELECT actor_user_id, actor_user_bound FROM remote_desktop_guest_bootstraps WHERE ticket_hash = $1',
      [hashBootstrapTicket(issuedRaw!.bootstrapTicket)],
    );
    expect(orphanedRow).toEqual({ actor_user_id: null, actor_user_bound: true });

    try {
      // Refused in OSS mode (no plugin)
      expect(await redeemBootstrapForRoute({
        db,
        proof: makeBootstrapProof(issuedRaw!.bootstrapTicket, keyRaw),
        redeemingServerId: fx.serverId,
        routeGeneration: 702,
        clientIp: '127.0.0.1',
        now: NOW + 6,
      })).toBeNull();

      // Refused even with an active plugin that would permit anonymous shares
      __setLoadedEnterpriseServerPluginForTests({
        pluginVersion: '1',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        resolveSharedContextAuthorization: async () => ({ allowed: false, status: 403, error: 'unused' }),
        authorizeSharedMemoryMutation: async () => ({ allowed: true }),
        handleTeamMutation: async () => ({ outcome: 'passthrough' }),
        enrichTeamList: async (teams) => teams,
        authorizeServerShareInTx: async () => ({ allowed: true }),
      } as never);
      expect(await redeemBootstrapForRoute({
        db,
        proof: makeBootstrapProof(issuedRaw!.bootstrapTicket, keyRaw),
        redeemingServerId: fx.serverId,
        routeGeneration: 703,
        clientIp: '127.0.0.1',
        now: NOW + 7,
      })).toBeNull();

      // 3. Anonymous / pre-migration row (actor_user_bound = FALSE, actor_user_id = NULL) succeeds in both OSS and legacy plugin modes
      const anonKeyOSS = newBrowserProofKey();
      const anonOSS = await issueNodePasswordBootstrap(db, {
        hostId: fx.hostId,
        publicNodeId: publicId,
        credentialGeneration: 1,
        browserPublicKeySpki: anonKeyOSS.browserPublicKeySpki,
        browserKeyThumbprint: anonKeyOSS.browserKeyThumbprint,
        now: NOW + 8,
        fullEndpointEligible: async () => true,
        endpointEligible: async () => true,
      });
      expect(anonOSS?.ok).toBe(true);
      __setLoadedEnterpriseServerPluginForTests(null);
      const admittedOSS = await redeemBootstrapForRoute({
        db,
        proof: makeBootstrapProof(anonOSS!.bootstrapTicket, anonKeyOSS),
        redeemingServerId: fx.serverId,
        routeGeneration: 704,
        clientIp: '127.0.0.1',
        now: NOW + 9,
      });
      expect(admittedOSS).not.toBeNull();

      // Legacy plugin lacking P3 authorizeServerShareInTx hook also admits anonymous / pre-migration rows
      const anonKeyLegacy = newBrowserProofKey();
      const anonLegacy = await issueNodePasswordBootstrap(db, {
        hostId: fx.hostId,
        publicNodeId: publicId,
        credentialGeneration: 1,
        browserPublicKeySpki: anonKeyLegacy.browserPublicKeySpki,
        browserKeyThumbprint: anonKeyLegacy.browserKeyThumbprint,
        now: NOW + 10,
        fullEndpointEligible: async () => true,
        endpointEligible: async () => true,
      });
      __setLoadedEnterpriseServerPluginForTests({
        pluginVersion: '1',
        schemaCompat: { minRequiredEeMigration: 0, maxSupportedEeMigration: 0 },
        resolveSharedContextAuthorization: async () => ({ allowed: false, status: 403, error: 'unused' }),
        authorizeSharedMemoryMutation: async () => ({ allowed: true }),
        handleTeamMutation: async () => ({ outcome: 'passthrough' }),
        enrichTeamList: async (teams) => teams,
      } as never);
      const admittedLegacy = await redeemBootstrapForRoute({
        db,
        proof: makeBootstrapProof(anonLegacy!.bootstrapTicket, anonKeyLegacy),
        redeemingServerId: fx.serverId,
        routeGeneration: 705,
        clientIp: '127.0.0.1',
        now: NOW + 11,
      });
      expect(admittedLegacy).not.toBeNull();
    } finally {
      __setLoadedEnterpriseServerPluginForTests(null);
    }
  });

  it('resolves 1-4 leading controlled node IDs (e.g. 4668926325) across password proof, attended direct, and saved devices while failing closed on conflict/retired/revoked', async () => {
    const fx = await seedFixture({ endpointRole: 'controlled' });
    await db.execute(
      'UPDATE servers SET node_id = $2, controlled_capabilities = $3::jsonb, status = $4, last_heartbeat_at = $5 WHERE id = $1',
      [fx.serverId, '4668926325', JSON.stringify([REMOTE_DESKTOP_CAPABILITY, REMOTE_DESKTOP_LOCAL_CONSENT_CAPABILITY]), 'online', NOW],
    );
    const activePublicId = (await db.queryOne<{ public_id: string }>(
      "SELECT public_id FROM remote_desktop_public_ids WHERE host_id = $1 AND status = 'active'",
      [fx.hostId],
    ))!.public_id;

    const material = await deriveUnattendedPasswordVerifier({
      password: 'correct-horse-battery-42!',
      peppers: createServerUnattendedPasswordPepperRing('saved-device-test-secret-012345678901234567890123'),
    });
    await db.transaction((tx) => applyUnattendedPasswordMutationTx(tx, {
      accountSession: fx.session,
      privacyEpoch: fx.privacy,
      mutation: { hostId: fx.hostId, action: 'set', requestId: newRequestId() },
      material,
      now: NOW,
    }));
    await endPrivacy(fx);

    const repo = new PostgresUnattendedPasswordTargetRepository(
      db,
      async () => UNATTENDED_PASSWORD_HOST_AVAILABILITY.ONLINE,
      () => NOW + 10,
    );
    const resolvedCtrl = await repo.resolve('4668926325');
    expect(resolvedCtrl.state).toBe(UNATTENDED_PASSWORD_TARGET_STATE.ENABLED);
    expect(resolvedCtrl.hostId).toBe(fx.hostId);

    const resolvedPub = await repo.resolve(activePublicId);
    expect(resolvedPub.state).toBe(UNATTENDED_PASSWORD_TARGET_STATE.ENABLED);
    expect(resolvedPub.hostId).toBe(fx.hostId);

    const key = newBrowserProofKey();
    const pwBootstrap = await issueNodePasswordBootstrap(db, {
      hostId: fx.hostId,
      publicNodeId: '4668926325',
      credentialGeneration: 1,
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      now: NOW + 11,
      endpointEligible: async () => true,
    });
    expect(pwBootstrap?.ok).toBe(true);
    if (!pwBootstrap?.ok) throw new Error('controlled nodeId password bootstrap failed');

    const saved = await saveRemoteDesktopDevice(db, {
      userId: fx.ownerUserId,
      publicNodeId: '4668926325',
      bootstrapTicket: pwBootstrap.bootstrapTicket,
      browserKeyThumbprint: key.browserKeyThumbprint,
      now: NOW + 12,
    });
    expect(saved?.publicNodeId).toBe('4668926325');
    const savedList = await listSavedRemoteDesktopDevices(db, fx.ownerUserId, NOW + 13);
    expect(savedList.some((d) => d.publicNodeId === '4668926325')).toBe(true);

    const attended = await issueAttendedDirectBootstrap(db, {
      publicNodeId: '4668926325',
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      actorUserId: fx.ownerUserId,
      now: NOW + 14,
      endpointEligible: async () => true,
      localConsentEligible: async () => true,
    });
    expect(attended?.ok).toBe(true);

    // Zero-leading and unknown stay rejected
    expect((await repo.resolve('0123456789')).state).toBe(UNATTENDED_PASSWORD_TARGET_STATE.UNKNOWN);
    expect(await issueAttendedDirectBootstrap(db, {
      publicNodeId: '0123456789',
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      actorUserId: fx.ownerUserId,
      now: NOW + 14,
    })).toBeNull();

    // Rotate active 5-9 ID -> retired 5-9 ID rejects
    await rotateOwnerPublicNodeId(db, {
      accountSession: fx.session,
      hostId: fx.hostId,
      requestId: newRequestId(),
      now: NOW + 15,
    });
    expect((await repo.resolve(activePublicId)).state).toBe(UNATTENDED_PASSWORD_TARGET_STATE.RETIRED);
    expect(await issueAttendedDirectBootstrap(db, {
      publicNodeId: activePublicId,
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      actorUserId: fx.ownerUserId,
      now: NOW + 16,
      endpointEligible: async () => true,
      localConsentEligible: async () => true,
    })).toBeNull();

    // Conflict-pending fails closed
    await db.execute("UPDATE remote_desktop_hosts SET merge_state = 'conflict_pending' WHERE id = $1", [fx.hostId]);
    expect((await repo.resolve('4668926325')).state).toBe(UNATTENDED_PASSWORD_TARGET_STATE.DISABLED);
    expect(await listSavedRemoteDesktopDevices(db, fx.ownerUserId, NOW + 17)).toHaveLength(0);
    expect(await issueAttendedDirectBootstrap(db, {
      publicNodeId: '4668926325',
      browserPublicKeySpki: key.browserPublicKeySpki,
      browserKeyThumbprint: key.browserKeyThumbprint,
      actorUserId: fx.ownerUserId,
      now: NOW + 17,
      endpointEligible: async () => true,
      localConsentEligible: async () => true,
    })).toBeNull();

    // Restoring resolved + revoking controlled server stops 4668926325 resolution
    await db.execute("UPDATE remote_desktop_hosts SET merge_state = 'resolved' WHERE id = $1", [fx.hostId]);
    await db.execute('UPDATE servers SET revoked_at = $2 WHERE id = $1', [fx.serverId, NOW + 18]);
    expect((await repo.resolve('4668926325')).state).toBe(UNATTENDED_PASSWORD_TARGET_STATE.UNKNOWN);
    expect(await listSavedRemoteDesktopDevices(db, fx.ownerUserId, NOW + 19)).toHaveLength(0);
  });
});
