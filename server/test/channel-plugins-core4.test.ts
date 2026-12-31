import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_TRANSPORTS,
  CHANNEL_WS_TYPES,
  type ChannelBotDto,
} from '../../shared/channel-plugins.js';
import { getChannelPlugin, listChannelManifests } from '../src/channels/registry.js';
import { validateBotConfigAgainstManifest } from '../src/channels/security.js';
import { encryptBotConfig } from '../src/security/crypto.js';
import { channelWebhookRoutes } from '../src/channels/webhook.js';
import {
  decryptFeishuPayload,
  resetFeishuTokenCacheForTests,
  resolveFeishuBaseUrl,
  signFeishuCustomWebhook,
  verifyFeishuSignature,
} from '../src/channels/plugins/feishu.js';
import {
  appendDingTalkWebhookSign,
  resetDingTalkTokenCacheForTests,
  signDingTalkTimestamp,
  verifyDingTalkSignature,
} from '../src/channels/plugins/dingtalk.js';
import {
  computeWeComSignature,
  decryptWeComMessage,
  encryptWeComMessage,
  pkcs7Pad32,
  pkcs7Unpad32,
} from '../src/channels/plugins/wecom-crypt.js';
import { resetWeComTokenCacheForTests } from '../src/channels/plugins/wecom.js';
import { computeSlackSignature, verifySlackSignature } from '../src/channels/plugins/slack.js';
import { WsBridge } from '../src/ws/bridge.js';
import type { ServerChannelPluginContext } from '../src/channels/types.js';
import type { Env } from '../src/env.js';

const ENC_KEY = 'core4-test-master-key-0123456789abcdef';

function makeCtx(
  pluginId: string,
  transport: (typeof CHANNEL_TRANSPORTS)[keyof typeof CHANNEL_TRANSPORTS],
  config: Record<string, string>,
  botId = `bot-${pluginId}`,
  fetchImpl?: typeof fetch,
): ServerChannelPluginContext {
  return {
    bot: {
      botId,
      userId: 'u1',
      platform: pluginId,
      config,
      transport,
      enabled: true,
      label: null,
      defaultServerId: 'srv-1',
      defaultSessionName: 'deck_app_brain',
      allowedChannels: [],
      allowedUsers: [],
      notifyConfig: {},
    },
    serverUrl: 'https://im.test',
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

function encryptFeishuBody(plainJson: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const enc = Buffer.concat([iv, cipher.update(plainJson, 'utf8'), cipher.final()]);
  return JSON.stringify({ encrypt: enc.toString('base64') });
}

function signFeishuV2(timestamp: string, nonce: string, encryptKey: string, rawBody: string): string {
  return createHash('sha256').update(timestamp + nonce + encryptKey + rawBody, 'utf8').digest('hex');
}

function makeFakeWebhookDb() {
  const bots = new Map<string, Record<string, unknown>>();
  const dedup = new Set<string>();
  const tokens = new Map<string, Record<string, unknown>>();
  const db = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM platform_bots') && sql.includes('WHERE id = $1')) {
        const row = bots.get(String(params[0]));
        return row ? [row] : [];
      }
      if (sql.includes('FROM platform_bots')) {
        return [...bots.values()];
      }
      if (sql.includes('FROM channel_bindings')) return [];
      if (sql.includes('INSERT INTO channel_inbound_dedup')) {
        const key = `${params[0]}:${params[1]}`;
        if (dedup.has(key)) return [];
        dedup.add(key);
        return [{ bot_id: params[0] }];
      }
      if (sql.includes('FROM channel_approval_tokens') && sql.includes('WHERE token = $1')) {
        const row = tokens.get(String(params[0]));
        return row ? [row] : [];
      }
      return [];
    }),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM platform_bots') && sql.includes('WHERE id = $1')) {
        const row = bots.get(String(params[0]));
        if (!row) return null;
        if (params.length >= 2 && sql.includes('AND platform = $2') && row.platform !== String(params[1])) return null;
        return row;
      }
      if (sql.includes('FROM users')) {
        return { id: String(params[0]), status: 'active' };
      }
      if (sql.includes('INSERT INTO channel_inbound_dedup')) {
        const key = `${params[0]}:${params[1]}`;
        if (dedup.has(key)) return null;
        dedup.add(key);
        return { bot_id: params[0] };
      }
      if (sql.includes('FROM channel_approval_tokens') && sql.includes('WHERE token = $1')) {
        const row = tokens.get(String(params[0]));
        if (!row) return null;
        if (params.length >= 3 && (row.bot_id !== params[1] || row.channel_id !== params[2])) return null;
        return row;
      }
      if (sql.includes('UPDATE channel_approval_tokens') && sql.includes('answered_at IS NULL')) {
        const [now, answeredBy, answerText, token, botId, channelId] = params;
        const row = tokens.get(String(token));
        if (!row || row.answered_at !== null || Number(row.expires_at) <= Number(now)) return null;
        if (botId && row.bot_id !== botId) return null;
        if (channelId && row.channel_id !== channelId) return null;
        row.answered_at = now;
        row.answered_by = answeredBy;
        row.answer_text = answerText;
        return row;
      }
      return null;
    }),
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE channel_approval_tokens') && sql.includes('SET answered_at = NULL')) {
        const row = tokens.get(String(params[0]));
        if (row && row.answered_at === params[1]) {
          row.answered_at = null;
          row.answered_by = null;
          row.answer_text = null;
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      return { changes: 1 };
    }),
  };
  return { db, bots, dedup, tokens };
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

async function startMockHttp(
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const rec: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Core 4 office IM channel plugins — manifests & registration', () => {
  it('registers feishu, dingtalk, wecom, and slack with transport-aware configFields', () => {
    const manifests = listChannelManifests();
    const byId = new Map(manifests.map((m) => [m.id, m]));
    for (const id of [
      CHANNEL_BUILTIN_IDS.FEISHU,
      CHANNEL_BUILTIN_IDS.DINGTALK,
      CHANNEL_BUILTIN_IDS.WECOM,
      CHANNEL_BUILTIN_IDS.SLACK,
    ]) {
      const manifest = byId.get(id);
      expect(manifest).toBeDefined();
      expect(manifest!.builtin).toBe(true);
      expect(manifest!.supportsApprovalCards).toBe(true);
      expect(manifest!.configFields.some((f) => (f.requiredForTransports?.length ?? 0) > 0)).toBe(true);
    }

    // Feishu transport-specific validation
    const feishu = byId.get(CHANNEL_BUILTIN_IDS.FEISHU)!;
    expect(validateBotConfigAgainstManifest(feishu, CHANNEL_TRANSPORTS.LONG_CONN, {
      appId: 'cli_1', appSecret: 'sec_1',
    }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(feishu, CHANNEL_TRANSPORTS.WEBHOOK, {
      appId: 'cli_1', appSecret: 'sec_1',
    }).ok).toBe(false);
    expect(validateBotConfigAgainstManifest(feishu, CHANNEL_TRANSPORTS.WEBHOOK, {
      appId: 'cli_1', appSecret: 'sec_1', encryptKey: 'enc_1',
    }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(feishu, CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
    }).ok).toBe(true);

    // DingTalk
    const dt = byId.get(CHANNEL_BUILTIN_IDS.DINGTALK)!;
    expect(dt.transports).toEqual([CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY]);
    expect(validateBotConfigAgainstManifest(dt, CHANNEL_TRANSPORTS.LONG_CONN, { clientId: 'id', clientSecret: 'sec' }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(dt, CHANNEL_TRANSPORTS.LONG_CONN, { clientSecret: 'sec' }).ok).toBe(false);
    expect(validateBotConfigAgainstManifest(dt, CHANNEL_TRANSPORTS.WEBHOOK, { clientId: 'id', clientSecret: 'sec' }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(dt, CHANNEL_TRANSPORTS.WEBHOOK, { clientSecret: 'sec' }).ok).toBe(false);
    expect(validateBotConfigAgainstManifest(dt, CHANNEL_TRANSPORTS.OUTBOUND_ONLY, { webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc' }).ok).toBe(true);

    // WeCom (official webhook + outbound_only only)
    const wc = byId.get(CHANNEL_BUILTIN_IDS.WECOM)!;
    expect(wc.transports).toEqual([CHANNEL_TRANSPORTS.WEBHOOK, CHANNEL_TRANSPORTS.OUTBOUND_ONLY]);
    expect(validateBotConfigAgainstManifest(wc, CHANNEL_TRANSPORTS.WEBHOOK, {
      corpId: 'ww1', agentId: '100', corpSecret: 'cs', token: 'tk', encodingAesKey: 'a'.repeat(43),
    }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(wc, CHANNEL_TRANSPORTS.WEBHOOK, { corpId: 'ww1' }).ok).toBe(false);
    expect(validateBotConfigAgainstManifest(wc, CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {
      webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k1',
    }).ok).toBe(true);

    // Slack
    const sl = byId.get(CHANNEL_BUILTIN_IDS.SLACK)!;
    expect(validateBotConfigAgainstManifest(sl, CHANNEL_TRANSPORTS.LONG_CONN, {
      botToken: 'xoxb-test', appToken: 'xapp-test',
    }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(sl, CHANNEL_TRANSPORTS.WEBHOOK, {
      botToken: 'xoxb-test', signingSecret: 'ss',
    }).ok).toBe(true);
    expect(validateBotConfigAgainstManifest(sl, CHANNEL_TRANSPORTS.WEBHOOK, {
      botToken: 'xoxb-test',
    }).ok).toBe(false);
    expect(validateBotConfigAgainstManifest(sl, CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {
      webhookUrl: 'https://hooks.slack.com/services/T/B/X',
    }).ok).toBe(true);

    // Sanity check unused DTO type import
    const _check: ChannelBotDto | null = null;
    expect(_check).toBeNull();
  });
});

describe('Feishu / Lark server plugin', () => {
  beforeEach(() => resetFeishuTokenCacheForTests());
  afterEach(() => vi.restoreAllMocks());

  it('supports CN/Lark domain switch, AES-256-CBC decrypt, v2 SHA-256 verify, and 5m anti-replay', async () => {
    expect(resolveFeishuBaseUrl({ domain: 'feishu' })).toBe('https://open.feishu.cn');
    expect(resolveFeishuBaseUrl({ domain: 'lark' })).toBe('https://open.larksuite.com');

    const plugin = getChannelPlugin(CHANNEL_BUILTIN_IDS.FEISHU)!;
    const encryptKey = 'feishu-super-encrypt-key';
    const plain = JSON.stringify({ type: 'url_verification', challenge: 'chal-feishu-1' });
    const rawBody = encryptFeishuBody(plain, encryptKey);
    expect(decryptFeishuPayload(JSON.parse(rawBody).encrypt, encryptKey)).toBe(plain);

    const ctx = makeCtx('feishu', CHANNEL_TRANSPORTS.WEBHOOK, {
      appId: 'cli_a',
      appSecret: 'sec_a_secret',
      encryptKey,
      verificationToken: 'ver_tok',
    });

    // Encrypted challenge decrypts cleanly
    const chal = await plugin.handleChallenge!(new Request('https://im.test', { method: 'POST', body: rawBody }), rawBody, ctx);
    expect(chal).toEqual({ handled: true, status: 200, body: { challenge: 'chal-feishu-1' } });

    const ts = String(Math.floor(Date.now() / 1000));
    const staleTs = String(Math.floor(Date.now() / 1000) - 360);
    const nonce = 'nonce-123';
    const goodSig = signFeishuV2(ts, nonce, encryptKey, rawBody);

    expect(verifyFeishuSignature(ts, nonce, goodSig, encryptKey, rawBody)).toBe(true);
    expect(verifyFeishuSignature(ts, nonce, '0'.repeat(64), encryptKey, rawBody)).toBe(false);
    expect(verifyFeishuSignature(staleTs, nonce, signFeishuV2(staleTs, nonce, encryptKey, rawBody), encryptKey, rawBody)).toBe(false);

    // Fails closed when encryptKey is set and signature header is missing (even if verificationToken is set)
    expect(await plugin.verifyInbound!(new Request('https://im.test', { method: 'POST', body: rawBody }), rawBody, ctx)).toBe(false);
    expect(await plugin.verifyInbound!(new Request('https://im.test', {
      method: 'POST',
      headers: {
        'X-Lark-Request-Timestamp': ts,
        'X-Lark-Request-Nonce': nonce,
        'X-Lark-Signature': goodSig,
      },
      body: rawBody,
    }), rawBody, ctx)).toBe(true);
  });

  it('normalizes inbound messages/attachments, ignores app/bot self-messages, and parses card.action.trigger', async () => {
    const plugin = getChannelPlugin(CHANNEL_BUILTIN_IDS.FEISHU)!;
    const encryptKey = 'fs-enc-key';
    const ctx = makeCtx('feishu', CHANNEL_TRANSPORTS.WEBHOOK, {
      appId: 'cli_msg',
      appSecret: 'sec_msg',
      encryptKey,
    });

    // Self-message from app/bot ignored
    const botBody = encryptFeishuBody(JSON.stringify({
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot' } },
        message: { chat_id: 'oc_1', message_id: 'om_bot', message_type: 'text', content: JSON.stringify({ text: 'echo' }) },
      },
    }), encryptKey);
    expect(await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: botBody }), botBody, ctx)).toBeNull();

    // User text command with thread_id
    const userBody = encryptFeishuBody(JSON.stringify({
      header: { event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          chat_id: 'oc_1',
          message_id: 'om_1',
          thread_id: 'omt_99',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 /status now' }),
        },
      },
    }), encryptKey);
    const ev = await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: userBody }), userBody, ctx);
    expect(ev).toMatchObject({
      pluginId: 'feishu',
      channelId: 'oc_1',
      senderId: 'ou_alice',
      messageId: 'fs:om_1',
      threadId: 'omt_99',
      isCommand: true,
      command: 'status',
      text: 'now',
    });

    // Interactive card approval callback
    const cardBody = encryptFeishuBody(JSON.stringify({
      header: { event_type: 'card.action.trigger' },
      event: {
        operator: { operator_id: { open_id: 'ou_alice' } },
        context: { open_chat_id: 'oc_1', open_message_id: 'om_card' },
        action: { value: { imcodesApprovalToken: 'tok_fs_1', optionIndex: 1 } },
      },
    }), encryptKey);
    const action = await plugin.normalizeApprovalAction!(new Request('https://im.test', { method: 'POST', body: cardBody }), cardBody, ctx);
    expect(action).toMatchObject({
      pluginId: 'feishu',
      channelId: 'oc_1',
      senderId: 'ou_alice',
      replyToId: 'om_card',
      token: 'tok_fs_1',
      optionIndex: 1,
    });
  });

  it('isolates token cache per (botId, appId), refreshes once on expired code 99991663, sends card/reply/upload, and signs outbound_only webhook', async () => {
    let tokenCalls = 0;
    let msgCalls = 0;
    const mock = await startMockHttp((req, res) => {
      if (req.url.includes('/tenant_access_token/internal')) {
        tokenCalls += 1;
        const body = JSON.parse(req.body) as { app_id: string };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: `tok_${body.app_id}_${tokenCalls}`, expire: 7200 }));
        return;
      }
      if (req.url.includes('/im/v1/files')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { file_key: 'file_k_1' } }));
        return;
      }
      if (req.url.includes('/im/v1/messages')) {
        msgCalls += 1;
        if (msgCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'tenant access token expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_out_${msgCalls}` } }));
        return;
      }
      if (req.url.startsWith('/hook/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, StatusCode: 0 }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const plugin = getChannelPlugin(CHANNEL_BUILTIN_IDS.FEISHU)!;
      const ctxA = makeCtx('feishu', CHANNEL_TRANSPORTS.WEBHOOK, { appId: 'app_A', appSecret: 'sec_A_long_secret', apiBaseUrl: mock.baseUrl }, 'bot-A');
      const ctxB = makeCtx('feishu', CHANNEL_TRANSPORTS.WEBHOOK, { appId: 'app_B', appSecret: 'sec_B_long_secret', apiBaseUrl: mock.baseUrl }, 'bot-B');

      // First send hits 99991663, auto-refreshes token once, and succeeds
      const sendRes = await plugin.sendOutbound({
        pluginId: 'feishu',
        botId: 'bot-A',
        channelId: 'oc_1',
        replyToId: 'om_parent',
        text: 'hello feishu',
      }, ctxA);
      expect(sendRes.ok).toBe(true);
      expect(tokenCalls).toBe(2);

      // Bot B gets its own isolated token (not reusing Bot A's)
      const cardRes = await plugin.sendApprovalCard!({
        token: 'tok-card',
        pluginId: 'feishu',
        botId: 'bot-B',
        channelId: 'oc_2',
        question: 'Deploy now?',
        options: ['Yes', 'No'],
        recommendedIndex: 0,
        expiresAt: Date.now() + 60_000,
      }, ctxB);
      expect(cardRes.ok).toBe(true);
      expect(tokenCalls).toBe(3);

      const cardReq = mock.requests.at(-1)!;
      const cardPayload = JSON.parse(cardReq.body) as { msg_type: string; content: string };
      expect(cardPayload.msg_type).toBe('interactive');
      const cardJson = JSON.parse(cardPayload.content) as { elements: Array<{ actions?: Array<{ type: string; value: Record<string, unknown> }> }> };
      expect(cardJson.elements[1]?.actions?.[0]?.type).toBe('primary');
      expect(cardJson.elements[1]?.actions?.[0]?.value).toEqual({ imcodesApprovalToken: 'tok-card', optionIndex: 0 });

      // Upload attachment via OpenAPI
      const uploadRes = await plugin.sendOutbound({
        pluginId: 'feishu',
        botId: 'bot-A',
        channelId: 'oc_1',
        text: '',
        attachments: [{ name: 'log.txt', contentBase64: Buffer.from('hi').toString('base64'), mimeType: 'text/plain' }],
      }, ctxA);
      expect(uploadRes.ok).toBe(true);
      expect(mock.requests.some((r) => r.url.includes('/im/v1/files'))).toBe(true);

      // outbound_only custom robot webhook with HMAC sign
      const outCtx = makeCtx('feishu', CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {
        webhookUrl: `${mock.baseUrl}/hook/fs`,
        webhookSecret: 'hook-secret-123',
      });
      const outRes = await plugin.sendOutbound({ pluginId: 'feishu', botId: 'bot-out', channelId: 'default', text: 'deploy alert' }, outCtx);
      expect(outRes.ok).toBe(true);
      const hookBody = JSON.parse(mock.requests.at(-1)!.body) as { timestamp: string; sign: string };
      expect(hookBody.sign).toBe(signFeishuCustomWebhook('hook-secret-123', Number(hookBody.timestamp)));

      // Secret redaction on error
      const failCtx = makeCtx('feishu', CHANNEL_TRANSPORTS.WEBHOOK, {
        appId: 'app_X',
        appSecret: 'SUPER_SECRET_FEISHU_VALUE',
        apiBaseUrl: 'http://127.0.0.1:1',
      }, 'bot-X', async () => { throw new Error('leaked SUPER_SECRET_FEISHU_VALUE boom'); });
      const failRes = await plugin.testConnection!(failCtx);
      expect(failRes.ok).toBe(false);
      expect(failRes.message).not.toContain('SUPER_SECRET_FEISHU_VALUE');
    } finally {
      await mock.close();
    }
  });
});

describe('DingTalk server plugin', () => {
  beforeEach(() => resetDingTalkTokenCacheForTests());
  afterEach(() => vi.restoreAllMocks());

  it('verifies Base64 HMAC-SHA256 + 5m anti-replay, ignores bot messages, refreshes expired token, and pushes ActionCard + signed webhook', async () => {
    const plugin = getChannelPlugin(CHANNEL_BUILTIN_IDS.DINGTALK)!;
    const secret = 'dt-client-secret-xyz';
    const ts = String(Date.now());
    const staleTs = String(Date.now() - 6 * 60_000);
    const sig = signDingTalkTimestamp(secret, ts);
    expect(verifyDingTalkSignature(ts, sig, secret)).toBe(true);
    expect(verifyDingTalkSignature(ts, 'bad-sig', secret)).toBe(false);
    expect(verifyDingTalkSignature(staleTs, signDingTalkTimestamp(secret, staleTs), secret)).toBe(false);

    const signedUrl = appendDingTalkWebhookSign('https://oapi.dingtalk.com/robot/send?access_token=t1', secret, 1700000000000);
    expect(signedUrl).toContain('timestamp=1700000000000&sign=');

    const ctx = makeCtx('dingtalk', CHANNEL_TRANSPORTS.WEBHOOK, { clientId: 'ding_id', clientSecret: secret });
    expect(await plugin.verifyInbound!(new Request('https://im.test', {
      method: 'POST', headers: { timestamp: ts, sign: sig }, body: '{}',
    }), '{}', ctx)).toBe(true);

    // Self-message ignored
    expect(await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      senderType: 'bot', conversationId: 'cid1', senderId: 'bot1', text: { content: 'echo' },
    }), ctx)).toBeNull();

    // User inbound parsed
    const ev = await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      conversationId: 'cid1', senderStaffId: 'staff_1', senderNick: 'Bob', msgId: 'm1', text: { content: '/ping' },
    }), ctx);
    expect(ev).toMatchObject({ pluginId: 'dingtalk', channelId: 'cid1', senderId: 'staff_1', isCommand: true, command: 'ping' });

    // Approval action parsed
    const act = await plugin.normalizeApprovalAction!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
      spaceId: 'cid1', userId: 'staff_1', cardPrivateData: { params: { imcodesApprovalToken: 'dt-tok', optionIndex: 0 } },
    }), ctx);
    expect(act).toMatchObject({ token: 'dt-tok', optionIndex: 0, channelId: 'cid1', senderId: 'staff_1' });

    // Mock HTTP token cache + expired token refresh + DM/group + sessionWebhook + downloadCode + media upload + interactive card round-trip
    let tokCalls = 0;
    let sendCalls = 0;
    let uploadCalls = 0;
    let uploadFailMode: 'none' | 'once' | 'always' = 'once';
    let hookFailChunk2 = false;
    const hookTexts: string[] = [];
    const openApiTexts: string[] = [];
    let createCardCalls = 0;
    let capturedCardPayload: Record<string, unknown> | null = null;
    const mock = await startMockHttp((req, res) => {
      if (req.url.includes('/v1.0/oauth2/accessToken')) {
        tokCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accessToken: `dt_tok_${tokCalls}`, expireIn: 7200 }));
        return;
      }
      if (req.url.includes('/v1.0/robot/messageFiles/download')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ downloadUrl: 'https://files.dingtalk.test/dl/spec.pdf' }));
        return;
      }
      if (req.url.includes('/media/upload')) {
        uploadCalls += 1;
        if (uploadFailMode === 'always' || (uploadFailMode === 'once' && uploadCalls === 1)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: 40014, errmsg: 'invalid access_token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, media_id: 'dt_med_99' }));
        return;
      }
      if (req.url.includes('/v1.0/card/instances/createAndDeliver')) {
        createCardCalls += 1;
        const parsed = JSON.parse(req.body) as Record<string, unknown>;
        if (parsed.cardTemplateId !== 'tpl_real_123') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'InvalidTemplateId' }));
          return;
        }
        capturedCardPayload = parsed;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ processQueryKey: 'card_out_1' }));
        return;
      }
      if (req.url.includes('/v1.0/card/instances')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
      if (req.url.includes('/v1.0/robot/oToMessages/batchSend')) {
        sendCalls += 1;
        const body = JSON.parse(req.body) as { msgKey?: string; msgParam?: string };
        if (body.msgKey === 'sampleMarkdown' && body.msgParam) {
          openApiTexts.push(String(JSON.parse(body.msgParam).text ?? ''));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ processQueryKey: `oto_${sendCalls}` }));
        return;
      }
      if (req.url.includes('/v1.0/robot/groupMessages/send')) {
        sendCalls += 1;
        if (sendCalls === 1) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'InvalidAuthentication' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ processQueryKey: `pqk_${sendCalls}` }));
        return;
      }
      if (req.url.includes('/session-hook')) {
        const payload = JSON.parse(req.body) as { text?: { content?: string }; markdown?: { text?: string } };
        hookTexts.push(payload.text?.content ?? payload.markdown?.text ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (hookFailChunk2 && hookTexts.length === 2) {
          res.end(JSON.stringify({ errcode: 310000, errmsg: 'rate_limit' }));
          return;
        }
        res.end(JSON.stringify({ errcode: 0 }));
        return;
      }
      if (req.url.startsWith('/robot/send')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      // Manifest declares optional cardTemplateId field for dynamic Web form
      const tplField = plugin.manifest.configFields.find((f) => f.key === 'cardTemplateId');
      expect(tplField).toBeDefined();
      expect(tplField!.helpFallback).toContain('imcodesApprovalToken');
      expect(validateBotConfigAgainstManifest(plugin.manifest, CHANNEL_TRANSPORTS.WEBHOOK, {
        clientId: 'cid_B', clientSecret: 'sec_B', cardTemplateId: 'tpl_real_123',
      }).ok).toBe(true);

      const apiCtxA = makeCtx('dingtalk', CHANNEL_TRANSPORTS.WEBHOOK, { clientId: 'cid_A', clientSecret: 'sec_A', apiBaseUrl: mock.baseUrl }, 'dt-A');
      const apiCtxB = makeCtx('dingtalk', CHANNEL_TRANSPORTS.WEBHOOK, { clientId: 'cid_B', clientSecret: 'sec_B', cardTemplateId: 'tpl_real_123', apiBaseUrl: mock.baseUrl }, 'dt-B');
      expect((await plugin.sendOutbound({ pluginId: 'dingtalk', botId: 'dt-A', channelId: 'open_1', text: 'hi' }, apiCtxA)).ok).toBe(true);
      expect(tokCalls).toBe(2); // refreshed once after 401

      // P0 #1: Webhook inbound caches sessionWebhook & conversationType='1' (DM)
      const dmInbound = await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
        conversationId: 'dm_1',
        conversationType: '1',
        senderStaffId: 'staff_dm',
        msgId: 'dm_msg_1',
        sessionWebhook: `${mock.baseUrl}/session-hook`,
        msgtype: 'file',
        content: { downloadCode: 'dlc_123', fileName: 'spec.pdf' },
      }), apiCtxA);
      // P0 #2: Inbound downloadCode resolves to real URL even without text
      expect(dmInbound?.attachments).toEqual([{ name: 'spec.pdf', url: 'https://files.dingtalk.test/dl/spec.pdf' }]);

      // Reply prefers cached sessionWebhook
      expect((await plugin.sendOutbound({ pluginId: 'dingtalk', botId: 'dt-A', channelId: 'dm_1', text: 'got your pdf' }, apiCtxA)).ok).toBe(true);
      expect(mock.requests.some((r) => r.url.includes('/session-hook'))).toBe(true);

      // P0 #2 (Round 2): Pure attachment upload hits 40014 once -> refreshes token once, rebuilds multipart, succeeds on retry
      const tokBeforeUpload = tokCalls;
      const pureFileRes = await plugin.sendOutbound({
        pluginId: 'dingtalk', botId: 'dt-A', channelId: 'dm_1', text: '',
        attachments: [{ name: 'out.txt', contentBase64: Buffer.from('hello-file').toString('base64'), mimeType: 'text/plain' }],
      }, apiCtxA);
      expect(pureFileRes.ok).toBe(true);
      expect(uploadCalls).toBe(2);
      expect(tokCalls).toBe(tokBeforeUpload + 1);
      expect(mock.requests.some((r) => r.url.includes('/v1.0/robot/oToMessages/batchSend'))).toBe(true);

      // Consecutive 40014 stops after 2 attempts
      uploadFailMode = 'always';
      uploadCalls = 0;
      const failUp = await plugin.sendOutbound({
        pluginId: 'dingtalk', botId: 'dt-A', channelId: 'dm_1', text: '',
        attachments: [{ name: 'out2.txt', contentBase64: Buffer.from('hello').toString('base64'), mimeType: 'text/plain' }],
      }, apiCtxA);
      expect(failUp).toEqual({ ok: false, error: 'dingtalk_media_upload_failed' });
      expect(uploadCalls).toBe(2);
      uploadFailMode = 'none';

      // Text + image attachment outbound uploads image and sends both
      const mixedRes = await plugin.sendOutbound({
        pluginId: 'dingtalk', botId: 'dt-A', channelId: 'dm_1', text: 'here is screenshot',
        attachments: [{ name: 'shot.png', contentBase64: Buffer.from('png').toString('base64'), mimeType: 'image/png' }],
      }, apiCtxA);
      expect(mixedRes.ok).toBe(true);
      expect(mock.requests.some((r) => r.url.includes('/media/upload') && r.url.includes('type=image'))).toBe(true);

      // P0 #3 (Round 2): 3-chunk sessionWebhook where chunk 2 returns HTTP 200 errcode 310000 -> fallback sends chunk 2 & 3 ONLY (chunk 1 NOT duplicated!)
      hookTexts.length = 0;
      openApiTexts.length = 0;
      hookFailChunk2 = true;
      const c1 = '1'.repeat(3900);
      const c2 = '2'.repeat(3900);
      const c3 = '3'.repeat(100);
      const partialRes = await plugin.sendOutbound({
        pluginId: 'dingtalk', botId: 'dt-A', channelId: 'dm_1', text: `${c1}\n${c2}\n${c3}`,
      }, apiCtxA);
      expect(partialRes.ok).toBe(true);
      expect(hookTexts).toEqual([c1, c2]); // chunk 3 NOT sent to failed webhook
      expect(openApiTexts).toEqual([c2, c3]); // chunk 1 NOT duplicated on OpenAPI
      hookFailChunk2 = false;

      // P0 #1 (Round 2): Configured cardTemplateId calls createAndDeliver (strictly matched by mock) & round-trips button click
      const tokBeforeB = tokCalls;
      expect((await plugin.sendApprovalCard!({
        token: 'dt-card-rt', pluginId: 'dingtalk', botId: 'dt-B', channelId: 'open_2',
        question: 'Approve?', options: ['Go', 'Wait'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
      }, apiCtxB)).ok).toBe(true);
      expect(tokCalls).toBe(tokBeforeB + 1); // isolated per bot/clientId
      expect(capturedCardPayload).not.toBeNull();
      expect(capturedCardPayload!.cardTemplateId).toBe('tpl_real_123');
      const paramMap = (capturedCardPayload!.cardData as { cardParamMap: { buttons: string } }).cardParamMap;
      const buttons = JSON.parse(paramMap.buttons) as Array<{ recommended: boolean; params: { imcodesApprovalToken: string; optionIndex: number } }>;
      expect(buttons[0]).toMatchObject({ recommended: true, params: { imcodesApprovalToken: 'dt-card-rt', optionIndex: 0 } });
      expect(buttons[1]).toMatchObject({ recommended: false, params: { imcodesApprovalToken: 'dt-card-rt', optionIndex: 1 } });

      const roundTripAction = await plugin.normalizeApprovalAction!(new Request('https://im.test', { method: 'POST', body: '{}' }), JSON.stringify({
        outTrackId: capturedCardPayload!.outTrackId,
        spaceId: 'open_2',
        userId: 'staff_reviewer',
        cardPrivateData: { params: buttons[1]!.params },
      }), apiCtxB);
      expect(roundTripAction).toMatchObject({ token: 'dt-card-rt', optionIndex: 1, channelId: 'open_2', senderId: 'staff_reviewer' });

      // Empty cardTemplateId explicitly skips createAndDeliver and falls back to sampleActionCard2 numbered card
      const prevCreateCalls = createCardCalls;
      expect((await plugin.sendApprovalCard!({
        token: 'dt-card-fallback', pluginId: 'dingtalk', botId: 'dt-A', channelId: 'open_2',
        question: 'Fallback?', options: ['Yes', 'No'], expiresAt: Date.now() + 60_000,
      }, apiCtxA)).ok).toBe(true);
      expect(createCardCalls).toBe(prevCreateCalls);

      const hookCtx = makeCtx('dingtalk', CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {
        webhookUrl: `${mock.baseUrl}/robot/send?access_token=abc`,
        webhookSecret: 'SEC_HOOK',
      });
      expect((await plugin.sendApprovalCard!({
        token: 'dt-hook-card', pluginId: 'dingtalk', botId: 'dt-h', channelId: 'default',
        question: 'Ship?', options: ['Yes', 'No'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
      }, hookCtx)).ok).toBe(true);
      expect(mock.requests.at(-1)!.url).toContain('sign=');
    } finally {
      await mock.close();
    }
  });
});

describe('WeCom server plugin & WXBizMsgCrypt', () => {
  beforeEach(() => resetWeComTokenCacheForTests());
  afterEach(() => vi.restoreAllMocks());

  it('round-trips 32-byte PKCS#7 AES-256-CBC, rejects wrong receiveId/bad padding, returns plain-text GET echostr, and handles template_card_event', async () => {
    const aesKey = randomBytes(32).toString('base64').replace(/=+$/, '');
    const corpId = 'ww_corp_123';
    const token = 'wecom_cb_token';
    expect(aesKey.length).toBe(43);

    // 32-byte PKCS#7 padding check
    const padded = pkcs7Pad32(Buffer.from('hello'));
    expect(padded.length).toBe(32);
    expect(pkcs7Unpad32(padded).toString('utf8')).toBe('hello');
    const badPad = Buffer.from(padded);
    badPad[31] = 33;
    expect(() => pkcs7Unpad32(badPad)).toThrow();

    // Encrypt/decrypt round-trip + wrong receiveId rejection
    const cipher = encryptWeComMessage('echo-plain-ok', aesKey, corpId);
    expect(decryptWeComMessage(cipher, aesKey, corpId)).toBe('echo-plain-ok');
    expect(() => decryptWeComMessage(cipher, aesKey, 'ww_other_corp')).toThrow(/receive_id_mismatch/);

    // Full Hono webhook route E2E for GET echostr (plain text, NOT JSON!)
    const fake = makeFakeWebhookDb();
    const env = { DB: fake.db, BOT_ENCRYPTION_KEY: ENC_KEY, SERVER_URL: 'https://im.test' } as unknown as Env;
    const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
    app.route('/webhook', channelWebhookRoutes);

    const botId = 'bot-wecom-1';
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = 'wc_nonce';
    fake.bots.set(botId, {
      id: botId, user_id: 'u1', platform: 'wecom', label: 'WC',
      config_encrypted: encryptBotConfig({ corpId, agentId: '10001', corpSecret: 'wc_secret_abc', token, encodingAesKey: aesKey }, ENC_KEY),
      transport: CHANNEL_TRANSPORTS.WEBHOOK, enabled: true, default_server_id: 'srv-1', default_session_name: 'deck_app_brain',
      allowed_channels_json: '[]', allowed_users_json: '[]', notify_config_json: '{}',
      runtime_status: 'idle', runtime_error: null, last_event_at: null, created_at: Date.now(), updated_at: Date.now(),
    });

    const echoSig = computeWeComSignature(token, ts, nonce, cipher);
    const getRes = await app.request(
      `/webhook/channel/wecom/${botId}?msg_signature=${echoSig}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(cipher)}`,
      { method: 'GET' },
      env,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('content-type')).toContain('text/plain');
    expect(await getRes.text()).toBe('echo-plain-ok');

    const badGetRes = await app.request(
      `/webhook/channel/wecom/${botId}?msg_signature=bad&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(cipher)}`,
      { method: 'GET' },
      env,
    );
    expect(badGetRes.status).toBe(401);

    // POST XML verify + decrypt + template_card_event approval action
    const plugin = getChannelPlugin(CHANNEL_BUILTIN_IDS.WECOM)!;
    const ctx = makeCtx('wecom', CHANNEL_TRANSPORTS.WEBHOOK, {
      corpId, agentId: '10001', corpSecret: 'wc_secret_abc', token, encodingAesKey: aesKey,
    });
    const textXml = `<xml><FromUserName><![CDATA[alice]]></FromUserName><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[/deploy prod]]></Content><MsgId>99</MsgId></xml>`;
    const encText = encryptWeComMessage(textXml, aesKey, corpId);
    const wrappedXml = `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><Encrypt><![CDATA[${encText}]]></Encrypt></xml>`;
    const postSig = computeWeComSignature(token, ts, nonce, encText);
    const postReq = new Request(`https://im.test/cb?msg_signature=${postSig}&timestamp=${ts}&nonce=${nonce}`, { method: 'POST', body: wrappedXml });
    expect(await plugin.verifyInbound!(postReq, wrappedXml, ctx)).toBe(true);
    const inEv = await plugin.normalizeInbound!(postReq, wrappedXml, ctx);
    expect(inEv).toMatchObject({ pluginId: 'wecom', senderId: 'alice', isCommand: true, command: 'deploy', text: 'prod' });

    const staleReq = new Request(`https://im.test/cb?msg_signature=${postSig}&timestamp=${Number(ts) - 400}&nonce=${nonce}`, { method: 'POST', body: wrappedXml });
    expect(await plugin.verifyInbound!(staleReq, wrappedXml, ctx)).toBe(false);

    const cardXml = `<xml><FromUserName><![CDATA[alice]]></FromUserName><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[imca:tok_wc:1]]></EventKey><MsgId>100</MsgId></xml>`;
    const encCard = encryptWeComMessage(cardXml, aesKey, corpId);
    const wrappedCard = `<xml><Encrypt><![CDATA[${encCard}]]></Encrypt></xml>`;
    const wcAction = await plugin.normalizeApprovalAction!(new Request('https://im.test', { method: 'POST', body: wrappedCard }), wrappedCard, ctx);
    expect(wcAction).toMatchObject({ token: 'tok_wc', optionIndex: 1, senderId: 'alice' });

    // P0 #5: Real Hono webhook route E2E for encrypted JSON envelope + JSON plaintext (text, attachment, template_card_event)
    const dispatchSpy = vi.spyOn(WsBridge, 'dispatchInboundRouteCluster').mockResolvedValue(true);
    const postJsonToRoute = async (inner: Record<string, unknown>) => {
      const enc = encryptWeComMessage(JSON.stringify(inner), aesKey, corpId);
      const body = JSON.stringify({ encrypt: enc });
      const sig = computeWeComSignature(token, ts, nonce, enc);
      return app.request(`/webhook/channel/wecom/${botId}?msg_signature=${sig}&timestamp=${ts}&nonce=${nonce}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      }, env);
    };
    const jsonTextRes = await postJsonToRoute({
      FromUserName: 'bob_json', MsgType: 'text', Content: 'hello json', MsgId: 'j1',
    });
    expect(jsonTextRes.status).toBe(200);
    expect(await jsonTextRes.json()).toMatchObject({ ok: true, routed: true });
    const jsonFrame = JSON.parse(String(dispatchSpy.mock.calls.at(-1)?.[1])) as { event: { senderId: string; text: string } };
    expect(jsonFrame.event).toMatchObject({ senderId: 'bob_json', text: 'hello json' });

    const jsonImgRes = await postJsonToRoute({
      FromUserName: 'bob_json', MsgType: 'image', PicUrl: 'https://wc.test/pic.jpg', MsgId: 'j2',
    });
    expect(jsonImgRes.status).toBe(200);
    const jsonImgFrame = JSON.parse(String(dispatchSpy.mock.calls.at(-1)?.[1])) as { event: { attachments: Array<{ url: string }> } };
    expect(jsonImgFrame.event.attachments[0]?.url).toBe('https://wc.test/pic.jpg');

    const jsonCardRes = await postJsonToRoute({
      FromUserName: 'bob_json', MsgType: 'event', template_card_event: { event_key: 'imca:tok_wc_json:0' }, MsgId: 'j3',
    });
    expect(jsonCardRes.status).toBe(200);
    expect(await jsonCardRes.json()).toMatchObject({ handled: true, reason: 'token_not_found' });
    dispatchSpy.mockRestore();

    // Token cache + 42001 auto-refresh + template_card + media/upload + outbound_only webhook
    let tokCalls = 0;
    let sendCalls = 0;
    const mock = await startMockHttp((req, res) => {
      if (req.url.includes('/cgi-bin/gettoken')) {
        tokCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, access_token: `wc_tok_${tokCalls}`, expires_in: 7200 }));
        return;
      }
      if (req.url.includes('/cgi-bin/media/upload')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, media_id: 'med_1' }));
        return;
      }
      if (req.url.includes('/cgi-bin/message/send')) {
        sendCalls += 1;
        if (sendCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: 42001, errmsg: 'token expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, msgid: `wc_m_${sendCalls}` }));
        return;
      }
      if (req.url.includes('/cgi-bin/webhook/upload_media')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, media_id: 'hook_med_1' }));
        return;
      }
      if (req.url.includes('/cgi-bin/webhook/send')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const apiCtx = makeCtx('wecom', CHANNEL_TRANSPORTS.WEBHOOK, {
        corpId, agentId: '10001', corpSecret: 'wc_secret_abc', token, encodingAesKey: aesKey, apiBaseUrl: mock.baseUrl,
      }, 'wc-api');
      const cardRes = await plugin.sendApprovalCard!({
        token: 'tok-wc-card', pluginId: 'wecom', botId: 'wc-api', channelId: 'alice',
        question: 'Restart service?', options: ['Restart', 'Cancel'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
      }, apiCtx);
      expect(cardRes.ok).toBe(true);
      expect(tokCalls).toBe(2);

      const upRes = await plugin.sendOutbound({
        pluginId: 'wecom', botId: 'wc-api', channelId: 'alice', text: 'log attached',
        attachments: [{ name: 'a.txt', contentBase64: Buffer.from('abc').toString('base64'), mimeType: 'text/plain' }],
      }, apiCtx);
      expect(upRes.ok).toBe(true);

      const hookCtx = makeCtx('wecom', CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {
        webhookUrl: `${mock.baseUrl}/cgi-bin/webhook/send?key=hookkey1`,
        apiBaseUrl: mock.baseUrl,
      }, 'wc-hook');
      const hookRes = await plugin.sendOutbound({
        pluginId: 'wecom', botId: 'wc-hook', channelId: 'default', text: 'alert',
        attachments: [{ name: 'b.txt', contentBase64: Buffer.from('xyz').toString('base64'), mimeType: 'text/plain' }],
      }, hookCtx);
      expect(hookRes.ok).toBe(true);
      expect(mock.requests.some((r) => r.url.includes('/cgi-bin/webhook/upload_media'))).toBe(true);
    } finally {
      await mock.close();
    }
  });
});

describe('Slack server plugin', () => {
  afterEach(() => vi.restoreAllMocks());

  it('enforces v0= HMAC + 5m anti-replay on url_verification/events/interactivity, ignores bot_id, parses block_actions & slash_commands, and posts files/blocks', async () => {
    const plugin = getChannelPlugin(CHANNEL_BUILTIN_IDS.SLACK)!;
    const signingSecret = 'slack-sign-secret-abc';
    const ts = String(Math.floor(Date.now() / 1000));
    const staleTs = String(Math.floor(Date.now() / 1000) - 360);
    const ctx = makeCtx('slack', CHANNEL_TRANSPORTS.WEBHOOK, {
      botToken: 'xoxb-secret-token-1234',
      signingSecret,
    });

    const chalBody = JSON.stringify({ type: 'url_verification', challenge: 'sl-chal-9' });
    const chalSig = computeSlackSignature(signingSecret, ts, chalBody);
    expect(verifySlackSignature(ts, chalSig, signingSecret, chalBody)).toBe(true);
    expect(verifySlackSignature(staleTs, computeSlackSignature(signingSecret, staleTs, chalBody), signingSecret, chalBody)).toBe(false);

    // Unsigned url_verification fails 401
    expect((await plugin.handleChallenge!(new Request('https://im.test', { method: 'POST', body: chalBody }), chalBody, ctx))?.status).toBe(401);
    expect(await plugin.handleChallenge!(new Request('https://im.test', {
      method: 'POST',
      headers: { 'X-Slack-Request-Timestamp': ts, 'X-Slack-Signature': chalSig },
      body: chalBody,
    }), chalBody, ctx)).toEqual({ handled: true, status: 200, body: { challenge: 'sl-chal-9' } });

    // Ignore bot_message / bot_id / app_id
    const botEv = JSON.stringify({ type: 'event_callback', event: { type: 'message', bot_id: 'B1', channel: 'C1', user: 'U1', text: 'echo' } });
    expect(await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: botEv }), botEv, ctx)).toBeNull();

    // Inbound event with thread_ts and private file authHeader
    const userEv = JSON.stringify({
      type: 'event_callback',
      event: {
        type: 'app_mention',
        channel: 'C1',
        user: 'U42',
        ts: '1700.1',
        thread_ts: '1700.0',
        text: '<@UBOT> check logs',
        files: [{ name: 'err.log', url_private_download: 'https://files.slack.com/err.log', mimetype: 'text/plain', size: 12 }],
      },
    });
    const inEv = await plugin.normalizeInbound!(new Request('https://im.test', { method: 'POST', body: userEv }), userEv, ctx);
    expect(inEv).toMatchObject({ pluginId: 'slack', channelId: 'C1', senderId: 'U42', threadId: '1700.0', text: 'check logs' });
    expect(inEv?.attachments?.[0]?.authHeader).toBe('Bearer xoxb-secret-token-1234');

    // form-urlencoded block_actions approval click
    const formPayload = JSON.stringify({
      type: 'block_actions',
      channel: { id: 'C1' },
      user: { id: 'U42', username: 'carol' },
      message: { ts: '1700.2', thread_ts: '1700.0' },
      actions: [{ action_id: 'imcodes_approve:tok_sl_9:1' }],
    });
    const formBody = `payload=${encodeURIComponent(formPayload)}`;
    const formReq = new Request('https://im.test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody,
    });
    const act = await plugin.normalizeApprovalAction!(formReq, formBody, ctx);
    expect(act).toMatchObject({ token: 'tok_sl_9', optionIndex: 1, channelId: 'C1', senderId: 'U42', threadId: '1700.0' });

    // slash_commands
    const slashBody = 'command=%2Fimcodes&text=status&channel_id=C9&user_id=U9&user_name=dave';
    const slashEv = await plugin.normalizeInbound!(new Request('https://im.test', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: slashBody,
    }), slashBody, ctx);
    expect(slashEv).toMatchObject({ pluginId: 'slack', isCommand: true, command: 'imcodes', text: 'status', channelId: 'C9', senderId: 'U9' });

    // Mock Slack HTTP API (Block Kit card + external file upload + Incoming Webhook)
    const mock = await startMockHttp((req, res) => {
      if (req.url.includes('/files.getUploadURLExternal')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, upload_url: `${mock.baseUrl}/upload-target`, file_id: 'F123' }));
        return;
      }
      if (req.url.includes('/upload-target')) {
        res.writeHead(200).end('ok');
        return;
      }
      if (req.url.includes('/files.completeUploadExternal')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url.includes('/chat.postMessage')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ts: '1701.1' }));
        return;
      }
      if (req.url.startsWith('/services/')) {
        res.writeHead(200).end('ok');
        return;
      }
      res.writeHead(404).end();
    });

    try {
      const apiCtx = makeCtx('slack', CHANNEL_TRANSPORTS.WEBHOOK, {
        botToken: 'xoxb-secret-token-1234', signingSecret, apiBaseUrl: mock.baseUrl,
      });
      const cardRes = await plugin.sendApprovalCard!({
        token: 'tok-sl-card', pluginId: 'slack', botId: 'bot-slack', channelId: 'C1', threadId: '1700.0',
        question: 'Release v2?', options: ['Ship', 'Hold'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
      }, apiCtx);
      expect(cardRes.ok).toBe(true);
      const cardBody = JSON.parse(mock.requests.at(-1)!.body) as { thread_ts: string; blocks: Array<{ elements?: Array<{ action_id: string; style?: string }> }> };
      expect(cardBody.thread_ts).toBe('1700.0');
      expect(cardBody.blocks[1]?.elements?.[0]).toMatchObject({ action_id: 'imcodes_approve:tok-sl-card:0', style: 'primary' });

      const outRes = await plugin.sendOutbound({
        pluginId: 'slack', botId: 'bot-slack', channelId: 'C1', text: 'report attached',
        attachments: [{ name: 'r.txt', contentBase64: Buffer.from('report').toString('base64'), mimeType: 'text/plain' }],
      }, apiCtx);
      expect(outRes.ok).toBe(true);
      expect(mock.requests.some((r) => r.url.includes('/files.completeUploadExternal'))).toBe(true);

      const hookCtx = makeCtx('slack', CHANNEL_TRANSPORTS.OUTBOUND_ONLY, { webhookUrl: `${mock.baseUrl}/services/T/B/X` });
      expect((await plugin.sendOutbound({ pluginId: 'slack', botId: 'b-h', channelId: 'default', text: 'ping' }, hookCtx)).ok).toBe(true);
    } finally {
      await mock.close();
    }

    // P0 #4: Authoritative acknowledgeAction across all 4 plugins (success / duplicate / offline-retry via handleChannelApprovalAction)
    const { handleChannelApprovalAction } = await import('../src/channels/ask-card.js');
    const ackCalls: Array<{ url: string; body: string }> = [];
    const ackMock = await startMockHttp((req, res) => {
      ackCalls.push({ url: req.url, body: req.body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('/tenant_access_token/internal')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'fs_ack_tok', expire: 7200 }));
      } else if (req.url.includes('/v1.0/oauth2/accessToken')) {
        res.end(JSON.stringify({ accessToken: 'dt_ack_tok', expireIn: 7200 }));
      } else if (req.url.includes('/cgi-bin/gettoken')) {
        res.end(JSON.stringify({ errcode: 0, access_token: 'wc_ack_tok', expires_in: 7200 }));
      } else {
        res.end(JSON.stringify({ ok: true, code: 0, errcode: 0, success: true }));
      }
    });
    try {
      const ackFake = makeFakeWebhookDb();
      const ackEnv = { DB: ackFake.db, BOT_ENCRYPTION_KEY: ENC_KEY, SERVER_URL: 'https://im.test' } as unknown as Env;
      const fsBotId = 'bot-fs-ack';
      const fsRow = {
        id: fsBotId, user_id: 'u1', platform: 'feishu', label: 'FS',
        config_encrypted: encryptBotConfig({ appId: 'a1', appSecret: 's1', encryptKey: 'ek', apiBaseUrl: ackMock.baseUrl }, ENC_KEY),
        transport: CHANNEL_TRANSPORTS.LONG_CONN, enabled: true, default_server_id: 'srv-1', default_session_name: 'deck_app_brain',
        allowed_channels_json: '[]', allowed_users_json: '[]', notify_config_json: '{}',
        runtime_status: 'online', runtime_error: null, last_event_at: null, created_at: Date.now(), updated_at: Date.now(),
      };
      ackFake.bots.set(fsBotId, fsRow);
      ackFake.tokens.set('tok-ack-1', {
        token: 'tok-ack-1', user_id: 'u1', bot_id: fsBotId, server_id: 'srv-1', session_name: 'deck_app_brain',
        tool_use_id: 'tu-1', ask_question_event_id: 'ev-1', channel_id: 'oc_1', reply_to_id: 'om_card_1',
        options_json: JSON.stringify(['Ship', 'Hold']), expires_at: Date.now() + 60_000,
        answered_at: null, answered_by: null, answer_text: null, created_at: Date.now(),
      });
      // Offline first -> token released & ack reports offline (NOT 已确认!)
      const findSpy = vi.spyOn(WsBridge, 'find').mockReturnValue(undefined);
      const offRes = await handleChannelApprovalAction(ackFake.db as never, ackEnv, fsRow as never, {
        pluginId: 'feishu', botId: fsBotId, channelId: 'oc_1', senderId: 'ou_1', replyToId: 'om_card_1', token: 'tok-ack-1', optionIndex: 0,
      });
      expect(offRes.ok).toBe(false);
      expect(ackFake.tokens.get('tok-ack-1')?.answered_at).toBeNull();
      expect(ackCalls.some((c) => c.url.includes('/im/v1/messages/om_card_1') && c.body.includes('offline'))).toBe(true);

      // Retry online -> succeeds & ack reports 已确认：Ship
      findSpy.mockReturnValue({
        isDaemonConnected: () => true,
        dispatchAskAnswerAndAwaitAck: async () => ({ status: 'accepted' }),
      } as unknown as WsBridge);
      const okRes = await handleChannelApprovalAction(ackFake.db as never, ackEnv, fsRow as never, {
        pluginId: 'feishu', botId: fsBotId, channelId: 'oc_1', senderId: 'ou_1', replyToId: 'om_card_1', token: 'tok-ack-1', optionIndex: 0,
      });
      expect(okRes.ok).toBe(true);
      expect(ackCalls.some((c) => c.url.includes('/im/v1/messages/om_card_1') && c.body.includes('已确认：Ship'))).toBe(true);

      // Duplicate click -> rejected & ack reports 已处理或已过期
      const dupRes = await handleChannelApprovalAction(ackFake.db as never, ackEnv, fsRow as never, {
        pluginId: 'feishu', botId: fsBotId, channelId: 'oc_1', senderId: 'ou_1', replyToId: 'om_card_1', token: 'tok-ack-1', optionIndex: 1,
      });
      expect(dupRes).toMatchObject({ ok: false, reason: 'already_answered_or_expired' });
      expect(ackCalls.some((c) => c.url.includes('/im/v1/messages/om_card_1') && c.body.includes('已处理或已过期'))).toBe(true);
      findSpy.mockRestore();

      // DingTalk, WeCom, Slack acknowledgeAction direct smoke verification
      await getChannelPlugin(CHANNEL_BUILTIN_IDS.DINGTALK)!.acknowledgeAction!(
        { pluginId: 'dingtalk', botId: 'dt-ack', channelId: 'cid1', senderId: 'u1', token: 'tok-dt', optionIndex: 0 },
        '已确认：Go',
        makeCtx('dingtalk', CHANNEL_TRANSPORTS.LONG_CONN, { clientId: 'cid', clientSecret: 'sec', apiBaseUrl: ackMock.baseUrl }, 'dt-ack'),
      );
      expect(ackCalls.some((c) => c.url.includes('/v1.0/card/instances') && c.body.includes('已确认：Go'))).toBe(true);

      await getChannelPlugin(CHANNEL_BUILTIN_IDS.WECOM)!.acknowledgeAction!(
        { pluginId: 'wecom', botId: 'wc-ack', channelId: 'alice', senderId: 'alice', token: 'tok-wc', optionIndex: 0 },
        '该审批已处理或已过期',
        makeCtx('wecom', CHANNEL_TRANSPORTS.WEBHOOK, { corpId: 'ww1', agentId: '100', corpSecret: 'sec', apiBaseUrl: ackMock.baseUrl }, 'wc-ack'),
      );
      expect(ackCalls.some((c) => c.url.includes('/cgi-bin/message/send') && c.body.includes('已处理或已过期'))).toBe(true);

      await getChannelPlugin(CHANNEL_BUILTIN_IDS.SLACK)!.acknowledgeAction!(
        { pluginId: 'slack', botId: 'sl-ack', channelId: 'C1', senderId: 'U1', token: 'tok-sl', optionIndex: 0, raw: { response_url: `${ackMock.baseUrl}/slack-resp` } },
        '已确认：Ship',
        makeCtx('slack', CHANNEL_TRANSPORTS.LONG_CONN, { botToken: 'xoxb-1', appToken: 'xapp-1', apiBaseUrl: ackMock.baseUrl }, 'sl-ack'),
      );
      expect(ackCalls.some((c) => c.url.includes('/slack-resp') && c.body.includes('已确认：Ship'))).toBe(true);
    } finally {
      await ackMock.close();
    }

    // Ensure WsBridge dispatch helper isn't accidentally left unmocked
    expect(CHANNEL_WS_TYPES.APPROVAL_ACTION).toBe('channel.approval_action');
    expect(typeof createHmac).toBe('function');
    expect(typeof WsBridge.dispatchInboundRouteCluster).toBe('function');
  });
});
