import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/db/client.js';
import { insertChannelBot } from '../src/channels/db.js';
import { CHANNEL_BUILTIN_IDS, CHANNEL_TRANSPORTS } from '../../shared/channel-plugins.js';
import type { ServerChannelPluginContext } from '../src/channels/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_174_PATH = resolve(__dirname, '../src/db/migrations/174_channel_plugins.sql');
const MIGRATION_176_PATH = resolve(__dirname, '../src/db/migrations/176_channel_conversation_routes.sql');
const ENC_KEY = 'c'.repeat(64);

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

describe('Teams cross-replica conversation routes on real PostgreSQL', () => {
  it.skipIf(!pgBinDir || process.getuid?.() === 0)(
    'shares validated serviceUrl across isolated plugin instances (Pod A receive -> Pod B send/approval), handles updates, corrupted rows, and cascade delete',
    async () => {
      const binDir = pgBinDir!;
      const pgRoot = mkdtempSync(join(tmpdir(), 'imcodes-teams-routes-pg-'));
      tempDirs.push(pgRoot);
      const dataDir = join(pgRoot, 'data');
      const sockDir = join(pgRoot, 'pgsock');
      mkdirSync(sockDir, { recursive: true });

      execFileSync(join(binDir, 'initdb'), ['-D', dataDir, '-U', 'postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'], { stdio: 'ignore' });
      execFileSync(join(binDir, 'pg_ctl'), ['-D', dataDir, '-o', `-k ${sockDir} -h ''`, '-l', join(pgRoot, 'pg.log'), 'start'], { stdio: 'ignore' });

      const dbUrl = `postgresql://postgres@/test_routes?host=${sockDir}`;
      let db: ReturnType<typeof createDatabase> | null = null;
      try {
        execFileSync(join(binDir, 'psql'), ['-h', sockDir, '-U', 'postgres', '-c', 'CREATE DATABASE test_routes;'], { stdio: 'ignore' });
        db = createDatabase(dbUrl);
        await db.execute(`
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
          INSERT INTO users(id) VALUES ('u_owner');
          INSERT INTO servers(id, user_id) VALUES ('srv_1', 'u_owner');
        `);
        // Apply 174 via psql -f (non-transactional autocommit, matching -- imcodes:no-transaction).
        execFileSync(join(binDir, 'psql'), ['-h', sockDir, '-U', 'postgres', '-d', 'test_routes', '-v', 'ON_ERROR_STOP=1', '-f', MIGRATION_174_PATH], { stdio: 'pipe' });
        // Apply 176 twice to prove idempotency.
        await db.execute(readFileSync(MIGRATION_176_PATH, 'utf8'));
        await db.execute(readFileSync(MIGRATION_176_PATH, 'utf8'));

        const botRow = await insertChannelBot(db, {
          userId: 'u_owner',
          pluginId: CHANNEL_BUILTIN_IDS.TEAMS,
          label: 'Teams Cluster Bot',
          transport: CHANNEL_TRANSPORTS.WEBHOOK,
          enabled: true,
          defaultServerId: 'srv_1',
          defaultSessionName: 'deck_app_brain',
          allowedChannels: [],
          allowedUsers: [],
          notifyConfig: {},
          config: { webhookSecret: 'sec_cluster', appPassword: 'app_tok_cluster' },
          encryptionKey: ENC_KEY,
        });
        const botId = botRow.id;

        const makeTeamsCtx = (fetchImpl?: typeof fetch): ServerChannelPluginContext => ({
          bot: {
            botId,
            userId: 'u_owner',
            platform: CHANNEL_BUILTIN_IDS.TEAMS,
            transport: CHANNEL_TRANSPORTS.WEBHOOK,
            enabled: true,
            label: 'Teams Cluster Bot',
            defaultServerId: 'srv_1',
            defaultSessionName: 'deck_app_brain',
            allowedChannels: [],
            allowedUsers: [],
            notifyConfig: {},
            // Deliberately NO defaultServiceUrl configured!
            config: { webhookSecret: 'sec_cluster', appPassword: 'app_tok_cluster' },
          },
          serverUrl: 'https://imcodes.example.com',
          db: db!,
          fetchImpl,
        });

        // Simulate Pod A module instance receiving webhooks for conv_a and conv_b
        vi.resetModules();
        const { teamsChannelPlugin: podAPlugin } = await import('../src/channels/plugins/teams.js');
        await podAPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), JSON.stringify({
          type: 'message',
          id: 'm_a1',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          conversation: { id: 'conv_a' },
          from: { id: 'u1', name: 'Alice' },
          text: 'hello from amer',
        }), makeTeamsCtx());
        await podAPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), JSON.stringify({
          type: 'message',
          id: 'm_b1',
          serviceUrl: 'https://smba.trafficmanager.net/emea/',
          conversation: { id: 'conv_b' },
          from: { id: 'u2', name: 'Bob' },
          text: 'hello from emea',
        }), makeTeamsCtx());

        // Simulate Pod B: completely fresh module instance (zero shared in-memory state!)
        vi.resetModules();
        const { teamsChannelPlugin: podBPlugin } = await import('../src/channels/plugins/teams.js');
        const podBFetch = vi.fn(async () => new Response(JSON.stringify({ id: 'out_1' }), { status: 200 }));
        const podBCtx = makeTeamsCtx(podBFetch as unknown as typeof fetch);

        expect((await podBPlugin.sendOutbound({
          pluginId: 'teams',
          botId,
          channelId: 'conv_a',
          text: 'Reply from Pod B to A',
        }, podBCtx)).ok).toBe(true);
        expect((await podBPlugin.sendApprovalCard!({
          token: 'tok_b',
          pluginId: 'teams',
          botId,
          channelId: 'conv_b',
          question: 'Approve B?',
          options: ['Yes', 'No'],
          recommendedIndex: 0,
          expiresAt: Date.now() + 60_000,
        }, podBCtx)).ok).toBe(true);

        expect((podBFetch.mock.calls[0] as unknown as [string])[0]).toBe('https://smba.trafficmanager.net/amer/v3/conversations/conv_a/activities');
        expect((podBFetch.mock.calls[1] as unknown as [string])[0]).toBe('https://smba.trafficmanager.net/emea/v3/conversations/conv_b/activities');

        // Pod A receives updated valid serviceUrl for conv_a (e.g. tenant region move)
        await podAPlugin.normalizeApprovalAction!(new Request('https://x', { method: 'POST' }), JSON.stringify({
          type: 'message',
          serviceUrl: 'https://smba.trafficmanager.net/apac/',
          conversation: { id: 'conv_a' },
          from: { id: 'u1' },
          value: { imcodesApprovalToken: 'tok_move', optionIndex: 0 },
        }), makeTeamsCtx());

        // Pod A rejects malicious URL without overwriting apac
        await expect(podAPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), JSON.stringify({
          type: 'message',
          serviceUrl: 'https://169.254.169.254/',
          conversation: { id: 'conv_a' },
          from: { id: 'u1' },
          text: 'evil',
        }), makeTeamsCtx())).rejects.toThrow('invalid_teams_service_url');

        // Pod B immediately picks up the updated apac URL
        expect((await podBPlugin.sendOutbound({
          pluginId: 'teams',
          botId,
          channelId: 'conv_a',
          text: 'Reply after region move',
        }, podBCtx)).ok).toBe(true);
        expect((podBFetch.mock.calls[2] as unknown as [string])[0]).toBe('https://smba.trafficmanager.net/apac/v3/conversations/conv_a/activities');

        // Corrupted/disallowed service_url in DB is refused at send time (re-validation guard)
        await db.execute(
          'UPDATE channel_conversation_routes SET service_url = $1 WHERE bot_id = $2 AND channel_id = $3',
          ['https://evil.example.com/', botId, 'conv_a'],
        );
        const badSend = await podBPlugin.sendOutbound({
          pluginId: 'teams',
          botId,
          channelId: 'conv_a',
          text: 'must refuse',
        }, podBCtx);
        expect(badSend).toEqual({ ok: false, error: 'invalid_teams_service_url' });

        // Deleting bot cascades conversation routes
        await db.execute('DELETE FROM platform_bots WHERE id = $1', [botId]);
        const remaining = await db.queryOne<{ cnt: number }>('SELECT COUNT(*)::int AS cnt FROM channel_conversation_routes');
        expect(remaining?.cnt).toBe(0);
      } finally {
        await db?.close().catch(() => {});
        try { execFileSync(join(binDir, 'pg_ctl'), ['-D', dataDir, '-m', 'fast', 'stop'], { stdio: 'ignore' }); } catch { /* ignore */ }
      }
    },
  );
});
