import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/client.js';
import {
  claimApprovalToken,
  claimInboundDedup,
  cleanupExpiredChannelRows,
  createApprovalToken,
  insertChannelBot,
  listDaemonLongConnBots,
  releaseApprovalTokenClaim,
  rowToChannelBotDto,
} from '../src/channels/db.js';
import { CHANNEL_BUILTIN_IDS, CHANNEL_TRANSPORTS } from '../../shared/channel-plugins.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_174_PATH = resolve(__dirname, '../src/db/migrations/174_channel_plugins.sql');
const ENC_KEY = 'b'.repeat(64);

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

describe('channel plugins migration 174 & SQL atomicity on real PostgreSQL', () => {
  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'applies 174_channel_plugins.sql idempotently over legacy rows, verifies encrypted CRUD, concurrent approval claim/release, and expired dedup reuse',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-channel-plugins-pg-'));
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

      const dbUrl = `postgres://postgres@localhost/test_channels?host=${encodeURIComponent(pgSockDir)}`;
      let db: ReturnType<typeof createDatabase> | null = null;
      try {
        psqlExec('postgres', ['-c', 'CREATE DATABASE test_channels;']);
        psqlExec('test_channels', ['-c', `
          CREATE TABLE users (id TEXT PRIMARY KEY);
          CREATE TABLE servers (id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id));
          CREATE TABLE platform_bots (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            platform TEXT NOT NULL,
            label TEXT,
            config_encrypted TEXT NOT NULL,
            created_at BIGINT NOT NULL,
            updated_at BIGINT NOT NULL
          );
          CREATE TABLE channel_bindings (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
            platform TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            binding_type TEXT NOT NULL,
            target TEXT NOT NULL,
            bot_id TEXT REFERENCES platform_bots(id) ON DELETE CASCADE,
            created_at BIGINT NOT NULL,
            UNIQUE (platform, channel_id, bot_id)
          );
          INSERT INTO users (id) VALUES ('u1');
          INSERT INTO servers (id, user_id) VALUES ('srv-1', 'u1');
          INSERT INTO platform_bots (id, user_id, platform, label, config_encrypted, created_at, updated_at)
          VALUES ('legacy-bot', 'u1', 'telegram', 'Old TG', 'cipher', 100, 100);
        `]);

        // Apply migration 174 TWICE via -f (non-transactional autocommit, matching -- imcodes:no-transaction)
        // to prove idempotency over legacy data.
        psqlExec('test_channels', ['-f', MIGRATION_174_PATH]);
        psqlExec('test_channels', ['-f', MIGRATION_174_PATH]);

        db = createDatabase(dbUrl);

        // Legacy row preserved with expected safe defaults
        const legacy = await db.queryOne<{ transport: string; enabled: boolean; runtime_status: string }>(
          'SELECT transport, enabled, runtime_status FROM platform_bots WHERE id = $1',
          ['legacy-bot'],
        );
        expect(legacy).toEqual({ transport: 'webhook', enabled: true, runtime_status: 'idle' });

        // Encrypted CRUD & zero plaintext secret leakage in DTO
        const created = await insertChannelBot(db, {
          userId: 'u1',
          pluginId: CHANNEL_BUILTIN_IDS.TELEGRAM,
          label: 'LC TG',
          transport: CHANNEL_TRANSPORTS.LONG_CONN,
          enabled: true,
          config: { botToken: '12345:SUPER_SECRET_PG_TEST' },
          encryptionKey: ENC_KEY,
          defaultServerId: 'srv-1',
          defaultSessionName: 'deck_app_brain',
          allowedChannels: ['100'],
          allowedUsers: ['200'],
          notifyConfig: { askQuestion: true },
        });
        const dto = rowToChannelBotDto(created, ENC_KEY, 'https://im.test');
        expect(JSON.stringify(dto)).not.toContain('SUPER_SECRET_PG_TEST');
        expect(dto.configuredKeys).toEqual(['botToken']);

        const daemonBots = await listDaemonLongConnBots(db, ENC_KEY, 'srv-1', 'u1');
        expect(daemonBots).toHaveLength(1);
        expect(daemonBots[0]?.config.botToken).toBe('12345:SUPER_SECRET_PG_TEST');

        // Atomic concurrent approval claim + release on transient failure + retry
        const tok = await createApprovalToken(db, {
          userId: 'u1',
          botId: created.id,
          serverId: 'srv-1',
          sessionName: 'deck_app_brain',
          toolUseId: 'tu-1',
          askQuestionEventId: 'ev-1',
          channelId: '100',
          options: ['Yes', 'No'],
          ttlMs: 60_000,
        });
        const claimTs = Date.now();
        const race = await Promise.all([
          claimApprovalToken(db, { token: tok.token, botId: created.id, channelId: '100', answeredBy: 'a', answerText: 'Yes', now: claimTs }),
          claimApprovalToken(db, { token: tok.token, botId: created.id, channelId: '100', answeredBy: 'b', answerText: 'No', now: claimTs }),
        ]);
        expect(race.filter(Boolean)).toHaveLength(1);

        // Release claim and verify retry succeeds
        expect(await releaseApprovalTokenClaim(db, tok.token, claimTs)).toBe(true);
        const retried = await claimApprovalToken(db, { token: tok.token, botId: created.id, channelId: '100', answeredBy: 'a', answerText: 'Yes', now: claimTs + 10 });
        expect(retried?.answer_text).toBe('Yes');

        // Expired dedup reuse & cleanup on real PostgreSQL
        const t0 = 1_000_000;
        expect(await claimInboundDedup(db, created.id, 'tg:1:42', 100, t0)).toBe(true);
        expect(await claimInboundDedup(db, created.id, 'tg:1:42', 100, t0 + 50)).toBe(false);
        expect(await claimInboundDedup(db, created.id, 'tg:1:42', 100, t0 + 200)).toBe(true);
        await cleanupExpiredChannelRows(db, t0 + 500);
        const left = await db.queryOne<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM channel_inbound_dedup');
        expect(left?.cnt).toBe('0');
      } finally {
        await db?.end?.();
        execFileSync(join(binDir, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], { stdio: 'pipe', env: pgEnv });
      }
    },
    30_000,
  );
});
