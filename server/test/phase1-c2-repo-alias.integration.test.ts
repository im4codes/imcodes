/**
 * Real PostgreSQL (PG18) integration tests for Unit C2:
 * Unified Git repository identity (multi-level subgroups, non-standard ports) and
 * production buildApp SSH alias endpoint + port verification on /repository-aliases.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/index.js';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { createUser } from '../src/db/queries.js';
import { randomHex, signJwt } from '../src/security/crypto.js';
import type { Env } from '../src/env.js';
import { GitOriginRepositoryIdentityService } from '../../src/agent/repository-identity-service.js';

const JWT_KEY = 'unit-c2-real-pg-jwt-signing-key-32b!';
const tag = randomHex(4);
const OWNER_ID = `c2-owner-${tag}`;
const ENT_ID = `c2-ent-${tag}`;

let db: Database;
let ownerJwt: string;

beforeAll(async () => {
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
  await createUser(db, OWNER_ID);
  const now = Date.now();
  await db.execute(
    "INSERT INTO teams (id, name, owner_id, plan, created_at) VALUES ($1, $2, $3, 'free', $4)",
    [ENT_ID, `C2 Enterprise ${tag}`, OWNER_ID, now],
  );
  await db.execute(
    "INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', $3)",
    [ENT_ID, OWNER_ID, now],
  );
  ownerJwt = signJwt({ sub: OWNER_ID, type: 'web' }, JWT_KEY, 3600);
});

afterAll(async () => {
  await db?.close().catch(() => {});
});

describe('Unit C2 repository-aliases PG18 verification', () => {
  it('wires production SSH_ALIAS_ENDPOINTS_JSON through buildApp and fails closed without proof', async () => {
    const idSvc = new GitOriginRepositoryIdentityService({
      resolveSshEndpointAsync: async (alias, ctx) => {
        if (alias === 'gitlab-c2-alias') return { hostname: '10.20.30.211', port: '2222', verified: true };
        if (alias === 'shared-c2') {
          return ctx?.username === 'alice'
            ? { hostname: '10.20.30.211', port: '2222', verified: true }
            : { hostname: '10.20.30.211', port: '22', verified: true };
        }
        return null;
      },
    });
    const builtAlias = await idSvc.buildAliasAsync!('git@gitlab-c2-alias:group/sub/repo.git');
    expect(builtAlias?.canonicalKey).toBe('10.20.30.211:2222/group/sub/repo');

    const baseEnv = {
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      JWT_SIGNING_KEY: JWT_KEY,
      BOT_ENCRYPTION_KEY: randomHex(32),
      DB: db,
      NODE_ENV: 'test',
      ALLOWED_ORIGINS: 'http://localhost',
    };

    // 1. Unconfigured production buildApp: ignores spoofed resolvedAliasHost AND rejects same-name ambiguous SSH aliases.
    const unconfiguredApp = buildApp(baseEnv as Env);
    const spoofedRes = await unconfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: builtAlias!.canonicalKey,
        aliasRepoId: builtAlias!.aliasKey,
        resolvedAliasHost: '10.20.30.211:2222',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(spoofedRes.status).toBe(400);
    expect(await spoofedRes.json()).toEqual({ error: 'explicit_migration_required' });

    const sameNameUnproven = await unconfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'corp-same-name/group/sub/repo',
        aliasRepoId: 'git@corp-same-name:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(sameNameUnproven.status).toBe(400);
    expect(await sameNameUnproven.json()).toEqual({ error: 'explicit_migration_required' });

    // Public domain & explicit-port IP MUST also fail closed when unverified, and malformed SSH URI returns 400.
    const unprovenPublic = await unconfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'github.com/acme/repo',
        aliasRepoId: 'git@github.com:acme/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(unprovenPublic.status).toBe(400);
    expect(await unprovenPublic.json()).toEqual({ error: 'explicit_migration_required' });

    const unprovenIpPort = await unconfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: '10.20.30.211:2222/group/sub/repo',
        aliasRepoId: 'ssh://git@10.20.30.211:2222/group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(unprovenIpPort.status).toBe(400);
    expect(await unprovenIpPort.json()).toEqual({ error: 'explicit_migration_required' });

    const malformedSsh = await unconfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'github.com/acme/repo',
        aliasRepoId: 'ssh://%ZZ@github.com/acme/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(malformedSsh.status).toBe(400);
    expect(await malformedSsh.json()).toEqual({ error: 'invalid_alias' });

    // 2. Production buildApp configured via SSH_ALIAS_ENDPOINTS_JSON (no test-only hook injection).
    const prodConfiguredApp = buildApp({
      ...baseEnv,
      SSH_ALIAS_ENDPOINTS_JSON: JSON.stringify({
        'gitlab-c2-alias': { hostname: '10.20.30.211', port: 2222 },
        'alice@shared-c2': { hostname: '10.20.30.211', port: 2222 },
        'shared-c2': { hostname: '10.20.30.211', port: 22 },
        'corp-same-name': { hostname: 'corp-same-name', port: 2222 },
        'github.com': { hostname: 'ssh.github.com', port: 443 },
        '10.20.30.211': { hostname: '10.99.99.99', port: 22 },
        'example.test': { hostname: 'example.test', port: 22 },
      }),
    } as Env);

    const zeroPortAliasReject = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'example.test/acme/repo',
        aliasRepoId: 'ssh://git@example.test:0/acme/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(zeroPortAliasReject.status).toBe(400);
    expect(await zeroPortAliasReject.json()).toEqual({ error: 'invalid_alias' });

    const zeroPortCanonReject = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'example.test:0/acme/repo',
        aliasRepoId: 'ssh://git@example.test:0/acme/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(zeroPortCanonReject.status).toBe(400);
    expect(await zeroPortCanonReject.json()).toEqual({ error: 'invalid_canonical_repo_id' });

    const rewrittenPublicReject = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'github.com/acme/repo',
        aliasRepoId: 'git@github.com:acme/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(rewrittenPublicReject.status).toBe(400);
    expect(await rewrittenPublicReject.json()).toEqual({ error: 'explicit_migration_required' });

    const rewrittenIpReject = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: '10.20.30.211:2222/group/sub/repo',
        aliasRepoId: 'ssh://git@10.20.30.211:2222/group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(rewrittenIpReject.status).toBe(400);
    expect(await rewrittenIpReject.json()).toEqual({ error: 'explicit_migration_required' });

    const aliasCreateOk = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: builtAlias!.canonicalKey,
        aliasRepoId: builtAlias!.aliasKey,
        reason: builtAlias!.reason,
      }),
    });
    expect(aliasCreateOk.status).toBe(201);

    // Same-name SSH alias actually running on port 2222 cannot claim equivalence with port-22/443 canonical host.
    const sameNamePortMismatch = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'corp-same-name/group/sub/repo',
        aliasRepoId: 'git@corp-same-name:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(sameNamePortMismatch.status).toBe(400);
    expect(await sameNamePortMismatch.json()).toEqual({ error: 'explicit_migration_required' });

    // User-scoped SSH alias: alice@shared-c2 matches :2222 while bob@shared-c2 stays on :22 and cannot merge to :2222.
    const aliceOk = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: '10.20.30.211:2222/group/sub/repo',
        aliasRepoId: 'alice@shared-c2:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(aliceOk.status).toBe(201);

    const bobReject = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: '10.20.30.211:2222/group/sub/repo',
        aliasRepoId: 'bob@shared-c2:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(bobReject.status).toBe(400);
    expect(await bobReject.json()).toEqual({ error: 'explicit_migration_required' });

    // Adjacent explicit port 2223 rejected for equivalence, accepted via explicit-migration.
    const aliasAdjPortFail = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: '10.20.30.211:2222/group/sub/repo',
        aliasRepoId: 'ssh://git@gitlab-c2-alias:2223/group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(aliasAdjPortFail.status).toBe(400);
    expect(await aliasAdjPortFail.json()).toEqual({ error: 'explicit_migration_required' });

    const explicitMigOk = await prodConfiguredApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: '10.20.30.211:2222/group/sub/repo',
        aliasRepoId: 'ssh://git@gitlab-c2-alias:2223/group/sub/repo.git',
        reason: 'explicit-migration',
      }),
    });
    expect(explicitMigOk.status).toBe(201);

    // 3. Failing/throwing resolver degrades safely without trusting raw alias hostname strings.
    const brokenApp = buildApp({
      ...baseEnv,
      resolveSshAliasEndpoint: async () => {
        throw new Error('resolver outage');
      },
    } as Env);
    const brokenRes = await brokenApp.request(`/api/shared-context/enterprises/${ENT_ID}/repository-aliases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        canonicalRepoId: 'corp-same-name/group/sub/repo',
        aliasRepoId: 'git@corp-same-name:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      }),
    });
    expect(brokenRes.status).toBe(400);
    expect(await brokenRes.json()).toEqual({ error: 'explicit_migration_required' });

    const stored = await db.query<{ canonical_repo_id: string; alias_repo_id: string; reason: string }>(
      `SELECT canonical_repo_id, alias_repo_id, reason
       FROM shared_context_repository_aliases
       WHERE enterprise_id = $1
       ORDER BY created_at ASC`,
      [ENT_ID],
    );
    expect(stored).toEqual([
      {
        canonical_repo_id: '10.20.30.211:2222/group/sub/repo',
        alias_repo_id: 'git@gitlab-c2-alias:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      },
      {
        canonical_repo_id: '10.20.30.211:2222/group/sub/repo',
        alias_repo_id: 'alice@shared-c2:group/sub/repo.git',
        reason: 'ssh-https-equivalent',
      },
      {
        canonical_repo_id: '10.20.30.211:2222/group/sub/repo',
        alias_repo_id: 'ssh://git@gitlab-c2-alias:2223/group/sub/repo.git',
        reason: 'explicit-migration',
      },
    ]);
  });
});
