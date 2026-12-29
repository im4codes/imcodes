import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/client.js';
import { isRemoteControlActiveForUser } from '../src/security/remote-control-lock.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_072 = resolve(__dirname, '../src/db/migrations/072_remote_desktop_host_identity.sql');
const MIGRATION_073 = resolve(__dirname, '../src/db/migrations/073_remote_desktop_guest_authority.sql');
const MIGRATION_078 = resolve(__dirname, '../src/db/migrations/078_remote_desktop_attended_consent.sql');

const pgBinDir = [
  '/usr/lib/postgresql/18/bin',
  '/usr/lib/postgresql/17/bin',
  '/usr/lib/postgresql/16/bin',
  '/opt/homebrew/bin',
  '/opt/homebrew/opt/postgresql@16/bin',
  '/usr/local/bin',
].find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')) && existsSync(join(d, 'psql')));

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('remote-control-lock SQL predicates on real PostgreSQL', () => {
  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'enforces expiry/closed/ownership boundaries for paired guest routes, independent account routes, and attended consents',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-rc-lock-pg-'));
      tempDirs.push(pgRoot);
      const pgDataDir = join(pgRoot, 'pgdata');
      const pgSockDir = join(pgRoot, 'pgsock');
      const pgLog = join(pgRoot, 'pg.log');
      mkdirSync(pgSockDir, { recursive: true });
      const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };

      execFileSync(join(binDir, 'initdb'), ['-D', pgDataDir, '-U', 'postgres', '--auth=trust', '--encoding=UTF8', '--locale=C'], {
        stdio: 'pipe',
        env: pgEnv,
      });
      execFileSync(
        join(binDir, 'pg_ctl'),
        ['-D', pgDataDir, '-l', pgLog, '-w', '-o', `-k ${pgSockDir} -h ''`, 'start'],
        { stdio: 'pipe', env: pgEnv },
      );

      const psqlExec = (dbName: string, args: string[]) =>
        execFileSync(join(binDir, 'psql'), ['-h', pgSockDir, '-U', 'postgres', '-d', dbName, '-XqAt', '-v', 'ON_ERROR_STOP=1', ...args], {
          encoding: 'utf8',
          stdio: 'pipe',
          env: pgEnv,
        });

      const dbUrl = `postgres://postgres@localhost/test_rc_lock?host=${encodeURIComponent(pgSockDir)}`;
      let db: ReturnType<typeof createDatabase> | null = null;
      try {
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_rc_lock;']);
        psqlExec('test_rc_lock', ['-c', `
          CREATE TABLE users (id TEXT PRIMARY KEY);
          CREATE TABLE servers (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id),
            revoked_at BIGINT
          );
          INSERT INTO users (id) VALUES ('u_owner'), ('u_other');
          INSERT INTO servers (id, user_id, revoked_at) VALUES
            ('srv_owner', 'u_owner', NULL),
            ('srv_owner_revoked', 'u_owner', 500),
            ('srv_other', 'u_other', NULL);
        `]);
        for (const mig of [MIGRATION_072, MIGRATION_073, MIGRATION_078]) {
          psqlExec('test_rc_lock', ['-v', 'ON_ERROR_STOP=1', '-f', mig]);
        }
        // Sanity check migrations loaded.
        expect(readFileSync(MIGRATION_073, 'utf8')).toContain('remote_desktop_host_routes');

        db = createDatabase(dbUrl);
        await db.execute(`
          INSERT INTO remote_desktop_hosts (id, owner_user_id, created_at, updated_at) VALUES
            ('host_owner', 'u_owner', 1, 1),
            ('host_other', 'u_other', 1, 1);
          INSERT INTO remote_desktop_host_endpoints (server_id, host_id, owner_user_id, endpoint_role, linked_at) VALUES
            ('srv_owner', 'host_owner', 'u_owner', 'full', 1),
            ('srv_other', 'host_other', 'u_other', 'full', 1);
        `);

        // 1. Clean baseline: idle.
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1000 }))).toBe(false);

        // 2. Expiring guest session + paired active unattended_link host route (exact counterexample).
        await db.execute(`
          INSERT INTO remote_desktop_guest_sessions
            (id, host_id, actor_kind, authority_generation, absolute_expires_at, state, created_at, updated_at)
          VALUES
            ('gs_exp', 'host_owner', 'node_password', 1, 1000, 'active', 1, 1);
          INSERT INTO remote_desktop_host_routes
            (route_id, route_generation, host_id, actor_source, execution_server_id, state, guest_session_id, reserved_at, activated_at, updated_at)
          VALUES
            ('rt_guest', 1, 'host_owner', 'unattended_link', 'srv_owner', 'active', 'gs_exp', 1, 1, 1);
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 999 }))).toBe(true);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1000 }))).toBe(false);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1001 }))).toBe(false);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_other', { inTransaction: true, now: 999 }))).toBe(false);

        // 3. Closed guest session paired with still-open route MUST NOT lock.
        await db.execute(`UPDATE remote_desktop_guest_sessions SET state = 'closed', closed_at = 50, absolute_expires_at = 9999 WHERE id = 'gs_exp'`);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 100 }))).toBe(false);

        // 4. Guest session on a DIFFERENT host than the route MUST NOT lock owner.
        await db.execute(`
          INSERT INTO remote_desktop_guest_sessions
            (id, host_id, actor_kind, authority_generation, absolute_expires_at, state, created_at, updated_at)
          VALUES
            ('gs_other_host', 'host_other', 'node_password', 1, NULL, 'active', 1, 1);
          UPDATE remote_desktop_host_routes SET guest_session_id = 'gs_other_host' WHERE route_id = 'rt_guest';
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 100 }))).toBe(false);
        await db.execute(`DELETE FROM remote_desktop_host_routes WHERE route_id = 'rt_guest'`);

        // 5. Unexpired guest session with NO absolute expiry (NULL) locks owner, not other.
        await db.execute(`
          INSERT INTO remote_desktop_guest_sessions
            (id, host_id, actor_kind, authority_generation, absolute_expires_at, state, created_at, updated_at)
          VALUES
            ('gs_null_exp', 'host_owner', 'node_password', 1, NULL, 'active', 1, 1);
          INSERT INTO remote_desktop_host_routes
            (route_id, route_generation, host_id, actor_source, execution_server_id, state, guest_session_id, reserved_at, activated_at, updated_at)
          VALUES
            ('rt_null_exp', 1, 'host_owner', 'unattended_link', 'srv_owner', 'active', 'gs_null_exp', 1, 1, 1);
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 9_999_999 }))).toBe(true);
        await db.execute(`DELETE FROM remote_desktop_host_routes WHERE route_id = 'rt_null_exp'`);
        await db.execute(`DELETE FROM remote_desktop_guest_sessions WHERE id IN ('gs_null_exp', 'gs_exp', 'gs_other_host')`);

        // 6. Independent account route locks owner until closed; revoked execution_server_id does not lock.
        await db.execute(`
          INSERT INTO remote_desktop_host_routes
            (route_id, route_generation, host_id, actor_source, execution_server_id, state, guest_session_id, reserved_at, activated_at, updated_at)
          VALUES
            ('rt_acct', 1, 'host_owner', 'account', 'srv_owner', 'active', NULL, 1, 1, 1);
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1000 }))).toBe(true);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_other', { inTransaction: true, now: 1000 }))).toBe(false);
        await db.execute(`UPDATE remote_desktop_host_routes SET execution_server_id = 'srv_owner_revoked' WHERE route_id = 'rt_acct'`);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1000 }))).toBe(false);
        await db.execute(`UPDATE remote_desktop_host_routes SET execution_server_id = 'srv_owner', state = 'closed', closed_at = 2000 WHERE route_id = 'rt_acct'`);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1000 }))).toBe(false);

        // 7. Attended consent boundaries: pending/approved unconsumed vs expired vs consumed.
        const hash = 'a'.repeat(64);
        await db.execute(`
          INSERT INTO remote_desktop_attended_consents
            (approval_id, host_id, actor_source, actor_audit_id, browser_key_hash, execution_server_id,
             endpoint_generation, daemon_generation, access_mode, requester_label, state,
             created_at, deadline_at, updated_at)
          VALUES
            ('ac_1', 'host_owner', 'attended_link', 'aud', '${hash}', 'srv_owner',
             1, 1, 'control', 'Guest', 'pending', 100, 1000, 100);
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 999 }))).toBe(true);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1000 }))).toBe(false);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 1001 }))).toBe(false);
        await db.execute(`
          UPDATE remote_desktop_attended_consents
             SET state = 'approved', node_decision = 'approved', node_resolved_at = 200, resolved_at = 200,
                 consumed_at = 300, consumed_session_id = 'sess_1'
           WHERE approval_id = 'ac_1';
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 500 }))).toBe(false);
        await db.execute(`
          UPDATE remote_desktop_attended_consents
             SET consumed_at = NULL, consumed_session_id = NULL
           WHERE approval_id = 'ac_1';
        `);
        expect(await db.transaction((tx) => isRemoteControlActiveForUser(tx, 'u_owner', { inTransaction: true, now: 500 }))).toBe(true);
      } finally {
        if (db) await db.close().catch(() => {});
        try {
          execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe', env: pgEnv });
        } catch {
          // ignore if already stopped
        }
      }
    },
    30_000,
  );
});
