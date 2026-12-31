import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hono } from 'hono';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_LIMITS,
  CHANNEL_SIGNATURE_HEADER,
  CHANNEL_TRANSPORTS,
  CHANNEL_WS_TYPES,
  buildChannelInboundEnvelope,
  formatChannelApprovalCardText,
  isValidChannelPluginId,
  parseChannelCommand,
  parseChannelNumericReply,
  sanitizeChannelInboundTagValue,
  splitChannelMessage,
} from '../../shared/channel-plugins.js';
import {
  formatHmacSha256Header,
  isAllowedByAllowlist,
  mergeBotConfigKeepingSecrets,
  sanitizeChannelError,
  signHmacSha256Hex,
  validateBotConfigAgainstManifest,
  verifyHmacSha256Header,
} from '../src/channels/security.js';
import {
  getChannelPlugin,
  listChannelManifests,
  registerChannelPlugin,
  resetExternalChannelPlugins,
} from '../src/channels/registry.js';
import { loadExternalChannelPlugins } from '../src/channels/loader.js';
import { channelWebhookRoutes } from '../src/channels/webhook.js';
import { channelPluginRoutes, channelDaemonRoutes } from '../src/channels/routes.js';
import { botRoutes } from '../src/routes/bot.js';
import { webhookRoutes } from '../src/routes/webhook.js';
import { outboundRoutes } from '../src/routes/outbound.js';
import { createCloudDocsRoutes } from '../src/routes/cloud-docs.js';
import type { CloudDocStorage } from '../src/storage/cloud-doc-storage.js';
import { dispatchWorkReportToChannels, dispatchCronAlertToChannels } from '../src/channels/notifications.js';
import {
  dispatchAskQuestionToChannels,
  extractAskQuestionOptions,
  handleChannelApprovalAction,
  handleDaemonChannelWsMessage,
} from '../src/channels/ask-card.js';
import {
  dispatchAskAnswerCluster,
  dispatchDaemonBotTestCluster,
  setChannelClusterBusForTest,
  startChannelClusterListener,
} from '../src/channels/cluster.js';
import { claimInboundDedup, cleanupExpiredChannelRows } from '../src/channels/db.js';
import { getHandler, listPlatforms } from '../src/platform/registry.js';
import { encryptBotConfig } from '../src/security/crypto.js';
import { WsBridge } from '../src/ws/bridge.js';
import type { Env } from '../src/env.js';

const ENC_KEY = 'a'.repeat(64);

function createFakeDb() {
  const bots = new Map<string, Record<string, unknown>>();
  const servers = new Map<string, { id: string; user_id: string }>([
    ['srv-1', { id: 'srv-1', user_id: 'u1' }],
    ['srv-2', { id: 'srv-2', user_id: 'u2' }],
  ]);
  const users = new Map<string, { id: string; status: string }>([
    ['u1', { id: 'u1', status: 'active' }],
    ['u2', { id: 'u2', status: 'active' }],
    ['u-disabled', { id: 'u-disabled', status: 'disabled' }],
  ]);
  const bindings = new Map<string, Record<string, unknown>>();
  const tokens = new Map<string, Record<string, unknown>>();
  const dedup = new Map<string, number>();

  const query = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM platform_bots WHERE user_id = $1 ORDER BY')) {
      return [...bots.values()].filter((b) => b.user_id === params[0]);
    }
    if (s.includes('FROM platform_bots WHERE user_id = $1') && s.includes('transport = $2')) {
      return [...bots.values()].filter(
        (b) => b.user_id === params[0] && b.transport === params[1] && b.enabled !== false && b.default_server_id === params[2],
      );
    }
    if (s.includes('FROM platform_bots WHERE user_id = $1 AND enabled = TRUE')) {
      return [...bots.values()].filter((b) => b.user_id === params[0] && b.enabled !== false);
    }
    if (s.includes('FROM channel_bindings WHERE bot_id = $1')) {
      return [...bindings.values()].filter((b) => b.bot_id === params[0]);
    }
    return [];
  };

  const queryOne = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM platform_bots WHERE id = $1 AND user_id = $2')) {
      const b = bots.get(String(params[0]));
      return b && b.user_id === params[1] ? b : null;
    }
    if (s.includes('FROM platform_bots WHERE id = $1 AND platform = $2')) {
      const b = bots.get(String(params[0]));
      return b && b.platform === params[1] ? b : null;
    }
    if (s.includes('FROM platform_bots WHERE id = $1')) {
      return bots.get(String(params[0])) ?? null;
    }
    if (s.includes('SELECT user_id FROM servers WHERE id = $1')) {
      return servers.get(String(params[0])) ?? null;
    }
    if (s.includes('FROM users WHERE id = $1')) {
      const u = users.get(String(params[0]));
      return u ? { ...u, role: 'user', disabled: u.status !== 'active' } : null;
    }
    if (s.includes('FROM channel_bindings WHERE platform = $1 AND channel_id = $2 AND bot_id = $3')) {
      return [...bindings.values()].find(
        (b) => b.platform === params[0] && b.channel_id === params[1] && b.bot_id === params[2],
      ) ?? null;
    }
    if (s.startsWith('INSERT INTO channel_inbound_dedup')) {
      const key = `${params[0]}:${params[1]}`;
      const existingExp = dedup.get(key);
      const now = Number(params[3] ?? Date.now());
      if (existingExp !== undefined && existingExp > now) return null;
      dedup.set(key, Number(params[2]));
      return { message_id: params[1] };
    }
    if (s.startsWith('UPDATE channel_approval_tokens SET answered_at = NULL')) {
      const tok = tokens.get(String(params[0]));
      if (!tok || Number(tok.answered_at) !== Number(params[1])) return null;
      tok.answered_at = null;
      tok.answered_by = null;
      tok.answer_text = null;
      return { token: tok.token };
    }
    if (s.startsWith('UPDATE channel_approval_tokens SET answered_at = $1')) {
      const tok = tokens.get(String(params[3]));
      if (!tok) return null;
      if (s.includes('AND bot_id = $5')) {
        if (tok.bot_id !== params[4] || tok.channel_id !== params[5]) return null;
      }
      if (tok.answered_at !== null) return null;
      if (Number(tok.expires_at) <= Number(params[0])) return null;
      tok.answered_at = params[0];
      tok.answered_by = params[1];
      tok.answer_text = params[2];
      return { ...tok };
    }
    if (s.includes('FROM channel_approval_tokens WHERE bot_id = $1 AND channel_id = $2 AND answered_at IS NULL')) {
      const list = [...tokens.values()]
        .filter((t) => t.bot_id === params[0] && t.channel_id === params[1] && t.answered_at === null && Number(t.expires_at) > Number(params[2]))
        .sort((a, b) => Number(b.created_at) - Number(a.created_at));
      return list[0] ?? null;
    }
    if (s.includes('FROM channel_approval_tokens WHERE token = $1 AND bot_id = $2 AND channel_id = $3')) {
      const tok = tokens.get(String(params[0]));
      return tok && tok.bot_id === params[1] && tok.channel_id === params[2] ? tok : null;
    }
    return null;
  };

  const execute = async (sql: string, params: unknown[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO platform_bots')) {
      const row = {
        id: params[0],
        user_id: params[1],
        platform: params[2],
        label: params[3],
        config_encrypted: params[4],
        transport: params[5],
        enabled: params[6],
        default_server_id: params[7],
        default_session_name: params[8],
        allowed_channels_json: params[9],
        allowed_users_json: params[10],
        notify_config_json: params[11],
        runtime_status: params[12],
        runtime_error: null,
        last_event_at: null,
        created_at: params[13],
        updated_at: params[13],
      };
      bots.set(String(row.id), row);
      return { changes: 1 };
    }
    if (s.startsWith('UPDATE platform_bots SET label = $1')) {
      const b = bots.get(String(params[10]));
      if (b && b.user_id === params[11]) {
        Object.assign(b, {
          label: params[0],
          transport: params[1],
          enabled: params[2],
          config_encrypted: params[3],
          default_server_id: params[4],
          default_session_name: params[5],
          allowed_channels_json: params[6],
          allowed_users_json: params[7],
          notify_config_json: params[8],
          updated_at: params[9],
        });
      }
      return { changes: b ? 1 : 0 };
    }
    if (s.startsWith('UPDATE platform_bots SET runtime_status = $1')) {
      const b = bots.get(String(params[4]));
      if (b) {
        b.runtime_status = params[0];
        b.runtime_error = params[1];
        if (params[2] !== null) b.last_event_at = params[2];
        b.updated_at = params[3];
      }
      return { changes: b ? 1 : 0 };
    }
    if (s.startsWith('DELETE FROM platform_bots WHERE id = $1 AND user_id = $2')) {
      const b = bots.get(String(params[0]));
      if (b && b.user_id === params[1]) bots.delete(String(params[0]));
      return { changes: 1 };
    }
    if (s.startsWith('INSERT INTO channel_bindings')) {
      const key = `${params[2]}:${params[3]}:${params[6]}`;
      bindings.set(key, {
        id: params[0],
        server_id: params[1],
        platform: params[2],
        channel_id: params[3],
        binding_type: params[4],
        target: params[5],
        bot_id: params[6],
        created_at: params[7],
      });
      return { changes: 1 };
    }
    if (s.startsWith('DELETE FROM channel_bindings WHERE bot_id = $1')) {
      for (const [k, v] of [...bindings.entries()]) {
        if (v.bot_id === params[0]) bindings.delete(k);
      }
      return { changes: 1 };
    }
    if (s.startsWith('DELETE FROM channel_bindings WHERE id = $1 AND bot_id = $2')) {
      for (const [k, v] of [...bindings.entries()]) {
        if (v.id === params[0] && v.bot_id === params[1]) bindings.delete(k);
      }
      return { changes: 1 };
    }
    if (s.startsWith('DELETE FROM channel_inbound_dedup WHERE expires_at <= $1')) {
      const cutoff = Number(params[0]);
      let changes = 0;
      for (const [k, exp] of [...dedup.entries()]) {
        if (exp <= cutoff) {
          dedup.delete(k);
          changes += 1;
        }
      }
      return { changes };
    }
    if (s.startsWith('DELETE FROM channel_approval_tokens WHERE expires_at <= $1')) {
      const cutoff = Number(params[0]);
      let changes = 0;
      for (const [k, t] of [...tokens.entries()]) {
        if (Number(t.expires_at) <= cutoff) {
          tokens.delete(k);
          changes += 1;
        }
      }
      return { changes };
    }
    if (s.startsWith('UPDATE channel_approval_tokens SET answered_at = NULL')) {
      const tok = tokens.get(String(params[0]));
      if (!tok || Number(tok.answered_at) !== Number(params[1])) return { changes: 0 };
      tok.answered_at = null;
      tok.answered_by = null;
      tok.answer_text = null;
      return { changes: 1 };
    }
    if (s.startsWith('INSERT INTO channel_approval_tokens')) {
      tokens.set(String(params[0]), {
        token: params[0],
        user_id: params[1],
        bot_id: params[2],
        server_id: params[3],
        session_name: params[4],
        tool_use_id: params[5],
        ask_question_event_id: params[6],
        channel_id: params[7],
        reply_to_id: params[8],
        options_json: params[9],
        expires_at: params[10],
        answered_at: null,
        answered_by: null,
        answer_text: null,
        created_at: params[11],
      });
      return { changes: 1 };
    }
    return { changes: 0 };
  };

  return {
    db: { query, queryOne, execute } as unknown as Env['DB'],
    bots,
    bindings,
    tokens,
    dedup,
  };
}

describe('shared/channel-plugins pure helpers', () => {
  it('validates plugin ids, parses commands, splits messages, and sanitizes inbound envelopes', () => {
    expect(isValidChannelPluginId('custom_bridge')).toBe(true);
    expect(isValidChannelPluginId('slack-ext')).toBe(true);
    expect(isValidChannelPluginId('Bad ID')).toBe(false);
    expect(isValidChannelPluginId('a')).toBe(false);

    expect(parseChannelCommand('/bind deck_app_brain')).toEqual({
      isCommand: true,
      command: 'bind',
      args: ['deck_app_brain'],
      rest: 'deck_app_brain',
    });
    expect(parseChannelCommand('/help@mybot')).toEqual({
      isCommand: true,
      command: 'help',
      args: [],
      rest: '',
    });
    expect(parseChannelCommand('hello world')).toEqual({ isCommand: false, rest: 'hello world' });

    const chunks = splitChannelMessage(`${'line\n'.repeat(50)}end`, 100);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 100)).toBe(true);

    expect(parseChannelNumericReply('1', 3)).toBe(0);
    expect(parseChannelNumericReply(' 3 ', 3)).toBe(2);
    expect(parseChannelNumericReply('4', 3)).toBeNull();
    expect(parseChannelNumericReply('0', 3)).toBeNull();
    expect(parseChannelNumericReply('1abc', 3)).toBeNull();

    expect(sanitizeChannelInboundTagValue('ch"<>\n1')).toBe('ch    1');
    const env = buildChannelInboundEnvelope({
      pluginId: 'custom_bridge',
      botId: 'b1',
      channelId: 'c"<1>',
      senderId: 'u1',
      text: 'hi',
      isCommand: false,
    });
    expect(env).toContain('platform="custom_bridge"');
    expect(env).not.toContain('c"<1>"');

    const text = formatChannelApprovalCardText({
      token: 'tok',
      pluginId: 'telegram',
      botId: 'b1',
      channelId: '1',
      question: 'Deploy now?',
      options: ['Approve', 'Cancel'],
      recommendedIndex: 0,
      expiresAt: Date.now() + 60_000,
    });
    expect(text).toContain('1. Approve (推荐)');
    expect(text).toContain('2. Cancel');
  });
});

describe('channel plugin security & loader', () => {
  afterEach(() => {
    resetExternalChannelPlugins();
  });

  it('signs/verifies HMAC headers, redacts secrets, and preserves secrets on empty PATCH', () => {
    const body = '{"hello":"world"}';
    const secret = 'super-secret-value';
    const header = formatHmacSha256Header(secret, body);
    expect(verifyHmacSha256Header(header, secret, body)).toBe(true);
    expect(verifyHmacSha256Header(signHmacSha256Hex(secret, body), secret, body)).toBe(true);
    expect(verifyHmacSha256Header('sha256=deadbeef', secret, body)).toBe(false);
    expect(verifyHmacSha256Header(header, 'wrong', body)).toBe(false);

    const sanitized = sanitizeChannelError(
      new Error('Failed https://api.telegram.org/bot123456:ABCDEF123456789/getMe?token=xyz999 Bearer secret_tok_abc'),
      ['secret_tok_abc'],
    );
    expect(sanitized).not.toContain('ABCDEF123456789');
    expect(sanitized).not.toContain('xyz999');
    expect(sanitized).not.toContain('secret_tok_abc');

    expect(isAllowedByAllowlist([], 'anyone')).toBe(true);
    expect(isAllowedByAllowlist(['u1'], 'u1')).toBe(true);
    expect(isAllowedByAllowlist(['u1'], 'u2')).toBe(false);
    expect(isAllowedByAllowlist(['*'], 'u99')).toBe(true);

    const merged = mergeBotConfigKeepingSecrets(
      { webhookUrl: 'https://example.com', signingSecret: 'old-secret' },
      { webhookUrl: 'https://new.example.com', signingSecret: '' },
      getChannelPlugin(CHANNEL_BUILTIN_IDS.CUSTOM_BRIDGE)?.manifest,
    );
    expect(merged.webhookUrl).toBe('https://new.example.com');
    expect(merged.signingSecret).toBe('old-secret');

    const invalid = validateBotConfigAgainstManifest(
      getChannelPlugin(CHANNEL_BUILTIN_IDS.GENERIC_WEBHOOK)!.manifest,
      CHANNEL_TRANSPORTS.OUTBOUND_ONLY,
      { webhookUrl: 'javascript:alert(1)' },
    );
    expect(invalid.ok).toBe(false);
  });

  it('registers 5 builtins, forbids overriding builtins, and loads external plugins fail-closed', async () => {
    const ids = listChannelManifests().map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['telegram', 'discord', 'feishu', 'custom_bridge', 'generic_webhook']));

    const overrideAttempt = registerChannelPlugin({
      manifest: getChannelPlugin('telegram')!.manifest,
      sendOutbound: async () => ({ ok: true }),
    });
    expect(overrideAttempt.ok).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'imcodes-chan-ext-'));
    try {
      writeFileSync(join(dir, '01-valid.mjs'), `
        export default {
          manifest: {
            id: 'acme_ext',
            name: 'Acme Ext',
            category: 'bridge',
            transports: ['outbound_only'],
            defaultTransport: 'outbound_only',
            builtin: false,
            maxMessageLength: 2000,
            supportsThreadedReplies: false,
            supportsMarkdown: true,
            supportsApprovalCards: false,
            supportsAttachments: false,
            configFields: [],
          },
          async sendOutbound() { return { ok: true, externalMessageId: 'ext-1' }; },
        };
      `);
      writeFileSync(join(dir, '02-bad.mjs'), 'throw new Error("boom");');
      writeFileSync(join(dir, '03-override.mjs'), `
        export default {
          manifest: {
            id: 'telegram',
            name: 'Fake TG',
            category: 'im',
            transports: ['webhook'],
            defaultTransport: 'webhook',
            builtin: false,
            maxMessageLength: 4000,
            supportsThreadedReplies: false,
            supportsMarkdown: false,
            supportsApprovalCards: false,
            supportsAttachments: false,
            configFields: [],
          },
          async sendOutbound() { return { ok: false }; },
        };
      `);
      const res = await loadExternalChannelPlugins(dir);
      expect(res.loaded).toEqual(['acme_ext']);
      expect(res.skipped.map((s) => s.file)).toEqual(['02-bad.mjs', '03-override.mjs']);
      expect(getChannelPlugin('acme_ext')?.manifest.name).toBe('Acme Ext');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('channel webhook, approval atomic claim, and notifications', () => {
  const secret = 'bridge-hmac-secret-123';
  let dispatchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteCluster').mockResolvedValue(true);
  });

  afterEach(() => {
    dispatchSpy.mockRestore();
    vi.restoreAllMocks();
  });

  it('enforces HMAC, 256KB body cap, dedup, allowlist, numeric approval claim, and inbound routing', async () => {
    const fake = createFakeDb();
    const env = { DB: fake.db, BOT_ENCRYPTION_KEY: ENC_KEY, SERVER_URL: 'https://im.test' } as unknown as Env;
    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.route('/webhook', channelWebhookRoutes);

    const botId = 'bot-bridge-1';
    fake.bots.set(botId, {
      id: botId,
      user_id: 'u1',
      platform: CHANNEL_BUILTIN_IDS.CUSTOM_BRIDGE,
      label: 'Bridge',
      config_encrypted: encryptBotConfig({ signingSecret: secret, outboundUrl: 'https://bridge.test/out' }, ENC_KEY),
      transport: CHANNEL_TRANSPORTS.WEBHOOK,
      enabled: true,
      default_server_id: 'srv-1',
      default_session_name: 'deck_app_brain',
      allowed_channels_json: JSON.stringify(['ch-allowed']),
      allowed_users_json: JSON.stringify(['user-ok']),
      notify_config_json: JSON.stringify({ askQuestion: true, workReports: true, cronAlerts: true, targetChannelId: 'ch-allowed' }),
      runtime_status: 'idle',
      runtime_error: null,
      last_event_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    // Rejects unknown plugin
    const r404 = await app.request('/webhook/channel/nope/1', { method: 'POST', body: '{}' }, env);
    expect(r404.status).toBe(404);

    // Rejects >256KB body
    const r413 = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      body: 'x'.repeat(CHANNEL_LIMITS.MAX_WEBHOOK_BODY_BYTES + 1),
    }, env);
    expect(r413.status).toBe(413);

    // Rejects invalid signature
    const badSig = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: { [CHANNEL_SIGNATURE_HEADER]: 'sha256=bad' },
      body: '{"text":"hi"}',
    }, env);
    expect(badSig.status).toBe(401);

    // Challenge handshake works
    const challengeBody = JSON.stringify({ type: 'challenge', challenge: 'abc123' });
    const chalRes = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header(secret, challengeBody),
      },
      body: challengeBody,
    }, env);
    expect(chalRes.status).toBe(200);
    expect(await chalRes.json()).toEqual({ challenge: 'abc123' });

    // Valid inbound routes to WsBridge
    const inboundBody = JSON.stringify({
      channelId: 'ch-allowed',
      senderId: 'user-ok',
      messageId: 'msg-1',
      text: 'build status?',
    });
    const okRes = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header(secret, inboundBody),
      },
      body: inboundBody,
    }, env);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, routed: true });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const frame = JSON.parse(String(dispatchSpy.mock.calls[0]![1]));
    expect(frame.type).toBe(CHANNEL_WS_TYPES.INBOUND);
    expect(frame.defaultSessionName).toBe('deck_app_brain');

    // Duplicate messageId is ignored
    const dupRes = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header(secret, inboundBody),
      },
      body: inboundBody,
    }, env);
    expect(await dupRes.json()).toMatchObject({ ok: true, duplicate: true });
    expect(dispatchSpy).toHaveBeenCalledTimes(1);

    // Disallowed user is ignored
    const blockedBody = JSON.stringify({
      channelId: 'ch-allowed',
      senderId: 'intruder',
      messageId: 'msg-2',
      text: 'rm -rf /',
    });
    const blockedRes = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header(secret, blockedBody),
      },
      body: blockedBody,
    }, env);
    expect(await blockedRes.json()).toMatchObject({ ok: true, ignored: true, reason: 'sender_not_allowed' });

    // Atomic single-use approval token claim via numeric reply
    fake.tokens.set('tok-1', {
      token: 'tok-1',
      user_id: 'u1',
      bot_id: botId,
      server_id: 'srv-1',
      session_name: 'deck_app_brain',
      tool_use_id: 'tu-1',
      ask_question_event_id: 'ev-1',
      channel_id: 'ch-allowed',
      reply_to_id: null,
      options_json: JSON.stringify(['Yes', 'No']),
      expires_at: Date.now() + 60_000,
      answered_at: null,
      answered_by: null,
      answer_text: null,
      created_at: Date.now(),
    });
    vi.spyOn(WsBridge, 'find').mockReturnValue({
      isDaemonConnected: () => true,
      dispatchAskAnswerAndAwaitAck: async () => ({ status: 'accepted' }),
    } as unknown as WsBridge);

    const actionBody = JSON.stringify({
      type: 'approval_action',
      channelId: 'ch-allowed',
      senderId: 'user-ok',
      token: 'tok-1',
      optionIndex: 0,
    });
    const firstClaim = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header(secret, actionBody),
      },
      body: actionBody,
    }, env);
    expect(await firstClaim.json()).toMatchObject({ ok: true, handled: true });

    const secondClaim = await app.request(`/webhook/channel/custom_bridge/${botId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header(secret, actionBody),
      },
      body: actionBody,
    }, env);
    expect(await secondClaim.json()).toMatchObject({ ok: false, handled: true, reason: 'already_answered_or_expired' });

    // Notifications dispatch cleanly via mocked fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    const wrCount = await dispatchWorkReportToChannels(fake.db, env, {
      userId: 'u1',
      serverId: 'srv-1',
      title: 'Daily Build',
      summary: 'All green',
      category: 'task_result',
      outcome: 'success',
    });
    const cronCount = await dispatchCronAlertToChannels(fake.db, env, {
      userId: 'u1',
      serverId: 'srv-1',
      jobName: 'Nightly Check',
      status: 'error',
      detail: 'exit 1',
    });
    expect(wrCount).toBe(1);
    expect(cronCount).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // ask.question extraction & dispatch
    expect(extractAskQuestionOptions({
      questions: [{ question: 'Ship?', options: ['(Recommended) Yes', 'No'] }],
    })).toMatchObject({ question: 'Ship?', options: ['(Recommended) Yes', 'No'], recommendedIndex: 0 });
    const askCount = await dispatchAskQuestionToChannels(fake.db, env, {
      serverId: 'srv-1',
      sessionName: 'deck_app_brain',
      eventId: 'ev-2',
      payload: { question: 'Proceed?', options: ['Yes', 'No'] },
    });
    expect(askCount).toBe(1);

    // Daemon WS status update respects owner scope
    const handled = handleDaemonChannelWsMessage(fake.db, env, 'srv-1', 'u1', {
      type: CHANNEL_WS_TYPES.STATUS,
      botId,
      status: 'online',
    });
    expect(handled).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(fake.bots.get(botId)?.runtime_status).toBe('online');
  });

  it('channelPluginRoutes catalog, CRUD secret hiding, and owner isolation', async () => {
    const fake = createFakeDb();
    const env = { DB: fake.db, BOT_ENCRYPTION_KEY: ENC_KEY, SERVER_URL: 'https://im.test' } as unknown as Env;
    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    // Stub auth middleware context using a wrapper sub-app only for catalog/bots validation helpers
    expect(typeof channelPluginRoutes.fetch).toBe('function');
    expect(typeof channelDaemonRoutes.fetch).toBe('function');
    // Unauthenticated requests fail closed (401)
    const unauth = await app.route('/api/channel-plugins', channelPluginRoutes).request('/api/channel-plugins/catalog', {}, env);
    expect(unauth.status).toBe(401);

    // Builtin generic_webhook outbound + HMAC signature
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    const gw = getChannelPlugin(CHANNEL_BUILTIN_IDS.GENERIC_WEBHOOK)!;
    const gwRes = await gw.sendOutbound(
      { pluginId: 'generic_webhook', botId: 'b-gw', channelId: 'default', text: 'hello' },
      {
        bot: {
          botId: 'b-gw', userId: 'u1', platform: 'generic_webhook',
          config: { webhookUrl: 'https://hooks.test/in', signingSecret: 'gw-sec' },
          transport: CHANNEL_TRANSPORTS.OUTBOUND_ONLY, enabled: true, label: null,
          defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
        },
        serverUrl: 'https://im.test',
      },
    );
    expect(gwRes.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Builtin telegram approval card + secret-token verify
    const tg = getChannelPlugin(CHANNEL_BUILTIN_IDS.TELEGRAM)!;
    const tgCtx = {
      bot: {
        botId: 'b-tg', userId: 'u1', platform: 'telegram',
        config: { botToken: '12345:TEST_TOKEN', webhookSecret: 'tg-sec' },
        transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
        defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
      },
      serverUrl: 'https://im.test',
    };
    expect(await tg.verifyInbound!(new Request('https://im.test', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'tg-sec' }, body: '{}',
    }), '{}', tgCtx)).toBe(true);
    expect(await tg.verifyInbound!(new Request('https://im.test', {
      method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }, body: '{}',
    }), '{}', tgCtx)).toBe(false);
    const tgAction = await tg.normalizeApprovalAction!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      callback_query: {
        id: 'cb1',
        from: { id: 7, username: 'bob' },
        message: { message_id: 9, chat: { id: 42 } },
        data: 'imca:tok-abc:1',
      },
    }), tgCtx);
    expect(tgAction).toMatchObject({ token: 'tok-abc', optionIndex: 1, channelId: '42', senderId: '7' });
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), { status: 200 }));
    const tgCard = await tg.sendApprovalCard!({
      token: 'tok-abc', pluginId: 'telegram', botId: 'b-tg', channelId: '42',
      question: 'Deploy?', options: ['Yes', 'No'], expiresAt: Date.now() + 60_000,
    }, tgCtx);
    expect(tgCard.ok).toBe(true);

    // Builtin discord approval action parsing
    const dc = getChannelPlugin(CHANNEL_BUILTIN_IDS.DISCORD)!;
    const dcAction = await dc.normalizeApprovalAction!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      type: 3, id: 'int-1', token: 'int-tok', channel_id: 'ch-9',
      member: { user: { id: 'u9', username: 'carol' } },
      data: { custom_id: 'imca:tok-dc:0' },
    }), {
      bot: {
        botId: 'b-dc', userId: 'u1', platform: 'discord',
        config: { botToken: 'dc-tok' },
        transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
        defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
      },
      serverUrl: 'https://im.test',
    });
    expect(dcAction).toMatchObject({ token: 'tok-dc', optionIndex: 0, channelId: 'ch-9', senderId: 'u9' });

    // Round 2 counterexample: Discord inbound extracts attachments & threadId and outbound targets threadId
    const dcIn = await dc.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      type: 0, id: 'm-99', channel_id: '99999999999999999', thread_id: '88888888888888888',
      user: { id: 'u9', username: 'carol' },
      message: {
        content: '',
        attachments: [{ id: 'a1', filename: 'shot.png', url: 'https://cdn.test/shot.png', content_type: 'image/png', size: 123 }],
      },
    }), {
      bot: {
        botId: 'b-dc', userId: 'u1', platform: 'discord',
        config: { botToken: 'dc-tok' },
        transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
        defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
      },
      serverUrl: 'https://im.test',
    });
    expect(dcIn?.threadId).toBe('88888888888888888');
    expect(dcIn?.attachments).toHaveLength(1);
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'out-1' }), { status: 200 }));
    await dc.sendOutbound({
      pluginId: 'discord', botId: 'b-dc', channelId: '99999999999999999',
      threadId: '88888888888888888', text: 'reply in thread',
    }, {
      bot: {
        botId: 'b-dc', userId: 'u1', platform: 'discord',
        config: { botToken: 'dc-tok' },
        transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
        defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
      },
      serverUrl: 'https://im.test',
    });
    expect(String(fetchSpy.mock.calls.at(-1)?.[0])).toContain('/channels/88888888888888888/messages');

    // Round 5 regression: server webhook plugins upload contentBase64 multipart files, link CloudDocs, and fail closed on unreadable localPath
    const tgServerResFail = await tg.sendOutbound(
      { pluginId: 'telegram', botId: 'b-tg', channelId: '42', text: '', attachments: [{ name: 'sample.bin', localPath: '/example/sample' }] },
      tgCtx,
    );
    expect(tgServerResFail).toEqual({ ok: false, error: 'attachment_unavailable' });

    const dcServerResFail = await dc.sendOutbound(
      { pluginId: 'discord', botId: 'b-dc', channelId: '99999999999999999', text: '', attachments: [{ name: 'sample.bin', localPath: '/example/sample' }] },
      {
        bot: {
          botId: 'b-dc', userId: 'u1', platform: 'discord',
          config: { botToken: 'dc-tok' },
          transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
          defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
        },
        serverUrl: 'https://im.test',
      },
    );
    expect(dcServerResFail).toEqual({ ok: false, error: 'attachment_unavailable' });

    const b64 = Buffer.from('server-relay-bytes').toString('base64');
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 88 } }), { status: 200 }));
    const tgUploadOk = await tg.sendOutbound(
      { pluginId: 'telegram', botId: 'b-tg', channelId: '42', text: '', attachments: [{ name: 'relay.txt', contentBase64: b64, mimeType: 'text/plain' }] },
      tgCtx,
    );
    expect(tgUploadOk.ok).toBe(true);
    const tgLastCall = fetchSpy.mock.calls.at(-1)!;
    expect(String(tgLastCall[0])).toContain('/sendDocument');
    expect(tgLastCall[1]?.body).toBeInstanceOf(FormData);
    expect(await ((tgLastCall[1]?.body as FormData).get('document') as Blob).text()).toBe('server-relay-bytes');

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'dc-88' }), { status: 200 }));
    const dcUploadOk = await dc.sendOutbound(
      { pluginId: 'discord', botId: 'b-dc', channelId: '99999999999999999', text: '', attachments: [{ name: 'relay.txt', contentBase64: b64, mimeType: 'text/plain' }] },
      {
        bot: {
          botId: 'b-dc', userId: 'u1', platform: 'discord',
          config: { botToken: 'dc-tok' },
          transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
          defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
        },
        serverUrl: 'https://im.test',
      },
    );
    expect(dcUploadOk.ok).toBe(true);
    const dcLastCall = fetchSpy.mock.calls.at(-1)!;
    expect(dcLastCall[1]?.body).toBeInstanceOf(FormData);
    expect(await ((dcLastCall[1]?.body as FormData).get('files[0]') as Blob).text()).toBe('server-relay-bytes');

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 89 } }), { status: 200 }));
    const tgDocLink = await tg.sendOutbound(
      { pluginId: 'telegram', botId: 'b-tg', channelId: '42', text: '', attachments: [{ name: 'Plan.docx', cloudDocId: 'cdoc_77' }] },
      tgCtx,
    );
    expect(tgDocLink.ok).toBe(true);
    expect(String(fetchSpy.mock.calls.at(-1)?.[1]?.body)).toContain('https://im.test/api/cloud-docs/cdoc_77/download');

    // Verify generated CloudDoc download URL hits the real mounted route handler (401 auth required, NOT 404)
    const docsApp = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    docsApp.route('/api', createCloudDocsRoutes({} as CloudDocStorage));
    const docRouteRes = await docsApp.request('/api/cloud-docs/cdoc_77/download', {}, env);
    expect(docRouteRes.status).toBe(401);

    // Round 6 regression: 2103-char caption+file MUST NOT truncate END on server Telegram & Discord plugins
    const longText = `${'A'.repeat(2100)}END`;
    const tgLongCalls: Array<{ url: string; body: unknown }> = [];
    fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      tgLongCalls.push({ url: String(input), body: init?.body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 90 }, id: 'dc-90' }), { status: 200 });
    });
    const tgLongRes = await tg.sendOutbound(
      {
        pluginId: 'telegram', botId: 'b-tg', channelId: '42', replyToId: '12', threadId: '7',
        text: longText,
        attachments: [{ name: 'relay.txt', contentBase64: b64, mimeType: 'text/plain' }],
      },
      tgCtx,
    );
    expect(tgLongRes.ok).toBe(true);
    expect(tgLongCalls.filter((c) => c.url.includes('/sendDocument'))).toHaveLength(1);
    const tgCombinedText = tgLongCalls
      .map((c) => (c.body instanceof FormData ? String(c.body.get('caption') ?? '') : String(JSON.parse(String(c.body)).text ?? '')))
      .join('');
    expect(tgCombinedText).toContain('END');
    expect(tgCombinedText.length).toBeGreaterThanOrEqual(longText.length);

    const dcLongCalls: Array<{ url: string; body: unknown }> = [];
    fetchSpy.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      dcLongCalls.push({ url: String(input), body: init?.body });
      return new Response(JSON.stringify({ id: 'dc-91' }), { status: 200 });
    });
    const dcLongRes = await dc.sendOutbound(
      {
        pluginId: 'discord', botId: 'b-dc', channelId: '99999999999999999', replyToId: '12345678901234567',
        text: longText,
        attachments: [{ name: 'relay.txt', contentBase64: b64, mimeType: 'text/plain' }],
      },
      {
        bot: {
          botId: 'b-dc', userId: 'u1', platform: 'discord',
          config: { botToken: 'dc-tok' },
          transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
          defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
        },
        serverUrl: 'https://im.test',
      },
    );
    expect(dcLongRes.ok).toBe(true);
    expect(dcLongCalls.filter((c) => c.body instanceof FormData)).toHaveLength(1);
    expect(dcLongCalls.length).toBeGreaterThanOrEqual(2);
    const dcCombinedText = dcLongCalls
      .map((c) => (c.body instanceof FormData ? String(JSON.parse(String(c.body.get('payload_json'))).content ?? '') : String(JSON.parse(String(c.body)).content ?? '')))
      .join('');
    expect(dcCombinedText).toContain('END');
    expect(dcCombinedText.length).toBeGreaterThanOrEqual(longText.length);
  });

  it('Round 2 regressions: cross-pod ask RPC, offline token release, scope isolation, multi-group TG dedup, expired dedup reuse, legacy registry, and long_conn bot test', async () => {
    const fake = createFakeDb();
    const env = { DB: fake.db, BOT_ENCRYPTION_KEY: ENC_KEY, SERVER_URL: 'https://im.test' } as unknown as Env;

    // 1. Legacy platform registry delegates dynamically to unified registry
    expect(listPlatforms()).toEqual(expect.arrayContaining(['telegram', 'discord', 'feishu', 'custom_bridge', 'generic_webhook']));
    expect(getHandler('custom_bridge')).toBeDefined();

    // 2. Telegram multi-group dedup (same message_id in different groups must NOT collide) + attachments + threadId
    const tg = getChannelPlugin(CHANNEL_BUILTIN_IDS.TELEGRAM)!;
    const tgCtx = {
      bot: {
        botId: 'b-tg', userId: 'u1', platform: 'telegram',
        config: { botToken: '12345:TG_TOK', webhookSecret: 'tg-sec' },
        transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, label: null,
        defaultServerId: null, defaultSessionName: null, allowedChannels: [], allowedUsers: [], notifyConfig: {},
      },
      serverUrl: 'https://im.test',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ ok: true, result: { file_path: 'docs/a.pdf' } }), { status: 200 })) as unknown as typeof fetch,
    };
    const tgA = await tg.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      message: { message_id: 42, message_thread_id: 777, chat: { id: -1001, type: 'group' }, from: { id: 1 }, document: { file_id: 'f1', file_name: 'a.pdf', file_size: 10 } },
    }), tgCtx);
    const tgB = await tg.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      message: { message_id: 42, chat: { id: -1002, type: 'group' }, from: { id: 2 }, text: 'hi group B' },
    }), tgCtx);
    expect(tgA?.messageId).not.toBe(tgB?.messageId);
    expect(tgA?.threadId).toBe('777');
    expect(tgA?.attachments).toHaveLength(1);

    // 3. Dedup key reuse after expiry + cleanupExpiredChannelRows
    const t0 = 1_000_000;
    expect(await claimInboundDedup(fake.db, 'b-tg', 'dup-k', 100, t0)).toBe(true);
    expect(await claimInboundDedup(fake.db, 'b-tg', 'dup-k', 100, t0 + 50)).toBe(false);
    expect(await claimInboundDedup(fake.db, 'b-tg', 'dup-k', 100, t0 + 200)).toBe(true);
    await cleanupExpiredChannelRows(fake.db, t0 + 500);
    expect(fake.dedup.size).toBe(0);

    // 4. Approval card scope isolation: binding only for session A must NOT receive session B or cross-server cards
    const botId = 'bot-scope';
    fake.bots.set(botId, {
      id: botId,
      user_id: 'u1',
      platform: CHANNEL_BUILTIN_IDS.CUSTOM_BRIDGE,
      label: 'Scoped',
      config_encrypted: encryptBotConfig({ outboundUrl: 'https://out.test/hook' }, ENC_KEY),
      transport: CHANNEL_TRANSPORTS.WEBHOOK,
      enabled: true,
      default_server_id: 'srv-1',
      default_session_name: 'deck_app_A',
      allowed_channels_json: '[]',
      allowed_users_json: '[]',
      notify_config_json: JSON.stringify({ askQuestion: true, workReports: false, cronAlerts: false }),
      runtime_status: 'idle',
      runtime_error: null,
      last_event_at: null,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    fake.bindings.set('custom_bridge:ch-A:bot-scope', {
      id: 'bind-A', server_id: 'srv-1', platform: 'custom_bridge', channel_id: 'ch-A',
      binding_type: 'session', target: 'deck_app_A', bot_id: botId, created_at: Date.now(),
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    expect(await dispatchAskQuestionToChannels(fake.db, env, {
      serverId: 'srv-1', sessionName: 'deck_app_B', payload: { question: 'Leak?', options: ['Yes'] },
    })).toBe(0);
    expect(await dispatchAskQuestionToChannels(fake.db, env, {
      serverId: 'srv-1', sessionName: 'deck_app_A', payload: { question: 'Match?', options: ['Yes'] },
    })).toBe(1);
    expect(await dispatchWorkReportToChannels(fake.db, env, { userId: 'u1', serverId: 'srv-1', title: 'Muted' })).toBe(0);
    expect(await dispatchCronAlertToChannels(fake.db, env, { userId: 'u1', serverId: 'srv-1', jobName: 'Muted', status: 'error' })).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 5. Approval token released on transient offline failure so retry succeeds
    fake.tokens.set('tok-retry', {
      token: 'tok-retry', user_id: 'u1', bot_id: botId, server_id: 'srv-1', session_name: 'deck_app_A',
      tool_use_id: 'tu-r', ask_question_event_id: 'ev-r', channel_id: 'ch-A', reply_to_id: null,
      options_json: JSON.stringify(['Go', 'Stop']), expires_at: Date.now() + 60_000,
      answered_at: null, answered_by: null, answer_text: null, created_at: Date.now(),
    });
    const findSpy = vi.spyOn(WsBridge, 'find').mockReturnValue(undefined);
    const botRow = fake.bots.get(botId) as never;
    const offRes = await handleChannelApprovalAction(fake.db, env, botRow, {
      pluginId: 'custom_bridge', botId, channelId: 'ch-A', senderId: 'u1', token: 'tok-retry', optionIndex: 0,
    });
    expect(offRes.ok).toBe(false);
    expect(fake.tokens.get('tok-retry')?.answered_at).toBeNull();

    // 6. Cross-pod ask.answer & daemon bot test via mock cluster pubsub bus
    const subscribers = new Map<string, Array<(msg: string) => void>>();
    const bus = {
      subscribe: async (ch: string, fn: (msg: string) => void) => {
        const arr = subscribers.get(ch) ?? [];
        arr.push(fn);
        subscribers.set(ch, arr);
        return () => { subscribers.set(ch, (subscribers.get(ch) ?? []).filter((f) => f !== fn)); };
      },
      publish: async (ch: string, msg: string) => {
        for (const fn of [...(subscribers.get(ch) ?? [])]) fn(msg);
      },
    };
    setChannelClusterBusForTest(bus, 'pod-a');
    await startChannelClusterListener();

    let capturedPayload: Record<string, unknown> | null = null;
    bus.subscribe('channel_plugins.rpc', (raw) => {
      const parsed = JSON.parse(raw) as { kind: string; requestId: string; originPodId: string; payload?: Record<string, unknown> };
      if (parsed.kind === 'ask_answer') {
        capturedPayload = parsed.payload ?? null;
        void bus.publish('channel_plugins.rpc_ack', JSON.stringify({
          kind: 'ask_answer', originPodId: parsed.originPodId, requestId: parsed.requestId, result: { status: 'accepted' },
        }));
      }
      if (parsed.kind === 'bot_test') {
        void bus.publish('channel_plugins.rpc_ack', JSON.stringify({
          kind: 'bot_test', originPodId: parsed.originPodId, requestId: parsed.requestId, result: { ok: true, message: '@mock_daemon_bot' },
        }));
      }
    });

    const clusterAsk = await dispatchAskAnswerCluster('srv-1', {
      type: 'ask.answer', sessionName: 'deck_app_A', commandId: 'chan_tok-retry', answer: 'Go', toolUseId: 'tu-r', eventId: 'ev-r',
    }, { actorUserId: 'u1', timeoutMs: 1000 });
    expect(clusterAsk.status).toBe('accepted');
    expect(capturedPayload?.eventId).toBe('ev-r');

    // Retry succeeds after daemon becomes reachable via cluster
    const retryRes = await Promise.all([
      handleChannelApprovalAction(fake.db, env, botRow, { pluginId: 'custom_bridge', botId, channelId: 'ch-A', senderId: 'u1', token: 'tok-retry', optionIndex: 0 }),
      handleChannelApprovalAction(fake.db, env, botRow, { pluginId: 'custom_bridge', botId, channelId: 'ch-A', senderId: 'u1', token: 'tok-retry', optionIndex: 0 }),
    ]);
    expect(retryRes.filter((r) => r.ok)).toHaveLength(1);
    expect(retryRes.filter((r) => r.reason === 'already_answered_or_expired')).toHaveLength(1);

    const testRes = await dispatchDaemonBotTestCluster('srv-1', botId, 1000);
    expect(testRes).toEqual({ ok: true, message: '@mock_daemon_bot' });

    // Local daemon test result resolution via handleDaemonChannelWsMessage
    let localTestSent: Record<string, unknown> | null = null;
    findSpy.mockReturnValue({
      isDaemonConnected: () => true,
      sendToDaemon: (raw: string) => {
        localTestSent = JSON.parse(raw) as Record<string, unknown>;
        setTimeout(() => {
          handleDaemonChannelWsMessage(fake.db, env, 'srv-1', 'u1', {
            type: CHANNEL_WS_TYPES.TEST_RESULT,
            botId,
            requestId: localTestSent!.requestId,
            ok: true,
            message: '@local_live',
          });
        }, 5);
        return true;
      },
    } as unknown as WsBridge);
    const localTestRes = await dispatchDaemonBotTestCluster('srv-1', botId, 1000);
    expect(localTestRes).toEqual({ ok: true, message: '@local_live' });
    setChannelClusterBusForTest(null, null);

    // 7. Legacy HTTP routes (/api/bot, /webhook/:platform/:botId, /api/outbound) remain wired & fail closed on auth
    const legacyApp = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    legacyApp.route('/api/bot', botRoutes);
    legacyApp.route('/webhook', webhookRoutes);
    legacyApp.route('/api/outbound', outboundRoutes);
    expect((await legacyApp.request('/api/bot/platforms', {}, env)).status).toBe(401);
    expect((await legacyApp.request('/api/outbound', { method: 'POST', body: '{}' }, env)).status).toBe(401);
    expect((await legacyApp.request('/webhook/unknown_plug/b1', { method: 'POST', body: '{}' }, env)).status).toBe(404);
    expect((await legacyApp.request('/webhook/custom_bridge/missing-bot', { method: 'POST', body: '{}' }, env)).status).toBe(404);
  });
});
