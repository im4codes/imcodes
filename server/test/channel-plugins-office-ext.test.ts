import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_SIGNATURE_HEADER,
  CHANNEL_TRANSPORTS,
  CHANNEL_WEBHOOK_SUBPATH,
} from '../../shared/channel-plugins.js';
import {
  buildMimeEmail,
  decodeMimeEncodedWords,
  extractEmailApprovalToken,
  formatEmailApprovalSubject,
  parseMimeEmail,
  stripQuotedEmailReply,
} from '../../shared/email-mime.js';
import { getChannelPlugin, listChannelManifests } from '../src/channels/registry.js';
import {
  formatHmacSha256Header,
  isValidChannelPluginManifest,
  validateBotConfigAgainstManifest,
} from '../src/channels/security.js';
import { isAllowedTeamsServiceUrl, teamsChannelPlugin } from '../src/channels/plugins/teams.js';
import { mattermostChannelPlugin } from '../src/channels/plugins/mattermost.js';
import { matrixChannelPlugin } from '../src/channels/plugins/matrix.js';
import { emailChannelPlugin } from '../src/channels/plugins/email.js';
import { encryptBotConfig } from '../src/security/crypto.js';
import { channelWebhookRoutes } from '../src/channels/webhook.js';
import * as channelDb from '../src/channels/db.js';
import * as userStatus from '../src/security/user-status.js';
import * as askCard from '../src/channels/ask-card.js';
import type { ServerChannelPluginContext } from '../src/channels/types.js';

interface TestTlsCert {
  key: Buffer;
  cert: Buffer;
  dir: string;
}

let tlsCert: TestTlsCert;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-srv-tls-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' });
  tlsCert = { key: readFileSync(keyPath), cert: readFileSync(certPath), dir };
});

afterAll(() => {
  if (tlsCert?.dir) rmSync(tlsCert.dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function makeCtx(
  pluginId: string,
  transport: 'long_conn' | 'webhook' | 'outbound_only',
  config: Record<string, string>,
  fetchImpl?: typeof fetch,
  serverUrl = 'https://imcodes.example.com',
  botId = `bot_${pluginId}_1`,
): ServerChannelPluginContext {
  return {
    bot: {
      botId,
      userId: 'u_owner',
      platform: pluginId,
      transport,
      enabled: true,
      label: `${pluginId} bot`,
      defaultServerId: 'srv_1',
      defaultSessionName: 'deck_app_brain',
      allowedChannels: [],
      allowedUsers: [],
      notifyConfig: {},
      config,
    },
    serverUrl,
    fetchImpl,
  };
}

function startMockSmtpServer(opts: { mode: 'implicit_tls' | 'starttls' | 'no_starttls' }) {
  const received: { commands: string[]; data: string; tlsActive: boolean } = {
    commands: [],
    data: '',
    tlsActive: false,
  };

  const attachSession = (initialSock: net.Socket | tls.TLSSocket) => {
    let activeSock: net.Socket | tls.TLSSocket = initialSock;
    let upgraded = opts.mode === 'implicit_tls';
    if (upgraded) received.tlsActive = true;
    let inData = false;
    let dataBuf = '';
    let lineBuf = '';

    const bindHandlers = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        if (inData) {
          dataBuf += str;
          const endIdx = dataBuf.indexOf('\r\n.\r\n');
          if (endIdx !== -1) {
            received.data = dataBuf.slice(0, endIdx);
            inData = false;
            dataBuf = '';
            activeSock.write('250 2.0.0 OK queued\r\n');
          }
          return;
        }
        lineBuf += str;
        while (lineBuf.includes('\r\n')) {
          const idx = lineBuf.indexOf('\r\n');
          const cmd = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          received.commands.push(cmd);
          const upper = cmd.toUpperCase();
          if (upper.startsWith('EHLO')) {
            if (opts.mode === 'starttls' && !upgraded) {
              activeSock.write('250-mock.smtp.local\r\n250 STARTTLS\r\n');
            } else {
              activeSock.write('250-mock.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
            }
          } else if (upper === 'STARTTLS' && opts.mode === 'starttls' && !upgraded) {
            activeSock.write('220 Ready to start TLS\r\n');
            activeSock.removeAllListeners('data');
            const tlsSock = new tls.TLSSocket(activeSock as net.Socket, {
              isServer: true,
              key: tlsCert.key,
              cert: tlsCert.cert,
            });
            upgraded = true;
            received.tlsActive = true;
            activeSock = tlsSock;
            lineBuf = '';
            bindHandlers(tlsSock);
            return;
          } else if (upper.startsWith('AUTH PLAIN')) {
            activeSock.write('235 2.7.0 Authentication successful\r\n');
          } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
            activeSock.write('250 2.1.0 OK\r\n');
          } else if (upper === 'DATA') {
            inData = true;
            activeSock.write('354 Start mail input\r\n');
          } else if (upper === 'QUIT') {
            activeSock.write('221 Bye\r\n');
            activeSock.end();
          } else {
            activeSock.write('250 OK\r\n');
          }
        }
      });
    };

    activeSock.write('220 mock.smtp.local ESMTP ready\r\n');
    bindHandlers(activeSock);
  };

  const server = opts.mode === 'implicit_tls'
    ? tls.createServer({ key: tlsCert.key, cert: tlsCert.cert }, (s) => attachSession(s))
    : net.createServer((s) => attachSession(s));

  return new Promise<{ port: number; received: typeof received; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        received,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('Phase 2B office extension channel plugins (server)', () => {
  it('registers email, teams, mattermost, and matrix with valid manifests and configFields', () => {
    const ids = [
      CHANNEL_BUILTIN_IDS.EMAIL,
      CHANNEL_BUILTIN_IDS.TEAMS,
      CHANNEL_BUILTIN_IDS.MATTERMOST,
      CHANNEL_BUILTIN_IDS.MATRIX,
    ];
    const manifests = listChannelManifests();
    for (const id of ids) {
      const plugin = getChannelPlugin(id);
      expect(plugin).toBeDefined();
      expect(isValidChannelPluginManifest(plugin!.manifest)).toBe(true);
      expect(plugin!.manifest.configFields.length).toBeGreaterThan(0);
      expect(manifests.some((m) => m.id === id)).toBe(true);
    }

    expect(validateBotConfigAgainstManifest(emailChannelPlugin.manifest, CHANNEL_TRANSPORTS.LONG_CONN, {
      imapHost: 'imap.exmail.qq.com',
      smtpHost: 'smtp.exmail.qq.com',
      username: 'bot@company.com',
      password: 'secret',
    })).toEqual({ ok: true });

    const missingTeams = validateBotConfigAgainstManifest(teamsChannelPlugin.manifest, CHANNEL_TRANSPORTS.OUTBOUND_ONLY, {});
    expect(missingTeams.ok).toBe(false);
  });

  it('round-trips UTF-8 MIME headers, multipart attachments, and approval tags', () => {
    const subject = formatEmailApprovalSubject('部署网关 v2.4 审批确认', 'tok_abc123');
    expect(extractEmailApprovalToken(subject)).toBe('tok_abc123');

    const raw = buildMimeEmail({
      from: 'IM.codes <bot@company.com>',
      to: 'ops@company.com',
      subject,
      text: '请确认是否继续发布。',
      messageId: '<m1@company.com>',
      inReplyTo: '<m0@company.com>',
      references: ['<m0@company.com>'],
      attachments: [
        {
          name: '发布说明.txt',
          mimeType: 'text/plain',
          contentBase64: Buffer.from('hello world 中文', 'utf8').toString('base64'),
        },
      ],
    });

    const parsed = parseMimeEmail(raw);
    expect(parsed.subject).toContain('部署网关 v2.4 审批确认');
    expect(extractEmailApprovalToken(parsed.subject)).toBe('tok_abc123');
    expect(parsed.text).toBe('请确认是否继续发布。');
    expect(parsed.inReplyTo).toBe('<m0@company.com>');
    expect(parsed.references).toEqual(['<m0@company.com>']);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]!.name).toBe('发布说明.txt');
    expect(Buffer.from(parsed.attachments[0]!.contentBase64, 'base64').toString('utf8')).toBe('hello world 中文');

    expect(decodeMimeEncodedWords('=?UTF-8?Q?Deploy_=E5=AE=A1=E6=89=B9?=')).toBe('Deploy 审批');
    expect(stripQuotedEmailReply('1\r\n\r\nOn Mon, Jan 1 wrote:\r\n> quoted line')).toBe('1');
  });

  it('sends threaded SMTP over implicit TLS and STARTTLS, and aborts before AUTH when STARTTLS is absent', async () => {
    // 1) Real implicit TLS (465-style)
    const implicitSmtp = await startMockSmtpServer({ mode: 'implicit_tls' });
    try {
      const ctx = makeCtx('email', 'outbound_only', {
        smtpHost: '127.0.0.1',
        smtpPort: String(implicitSmtp.port),
        smtpSecure: 'true',
        rejectUnauthorized: 'false',
        username: 'agent@company.com',
        password: 'pw_secret_value',
        defaultTo: 'ops@company.com',
      });
      expect((await emailChannelPlugin.testConnection!(ctx)).ok).toBe(true);
      expect(implicitSmtp.received.tlsActive).toBe(true);
    } finally {
      await implicitSmtp.close();
    }

    // 2) Real STARTTLS upgrade (587-style)
    const startTlsSmtp = await startMockSmtpServer({ mode: 'starttls' });
    try {
      const ctx = makeCtx('email', 'outbound_only', {
        smtpHost: '127.0.0.1',
        smtpPort: String(startTlsSmtp.port),
        smtpSecure: 'false',
        rejectUnauthorized: 'false',
        username: 'agent@company.com',
        password: 'pw_secret_value',
        defaultTo: 'ops@company.com',
        subjectPrefix: '[IM.codes]',
      });

      const testRes = await emailChannelPlugin.testConnection!(ctx);
      expect(testRes.ok).toBe(true);
      expect(startTlsSmtp.received.tlsActive).toBe(true);

      const sendRes = await emailChannelPlugin.sendOutbound({
        pluginId: 'email',
        botId: ctx.bot.botId,
        channelId: 'ops@company.com',
        text: '任务已完成',
        replyToId: '<root-msg@company.com>',
        threadId: '<root-msg@company.com>',
        attachments: [
          {
            name: 'report.txt',
            mimeType: 'text/plain',
            contentBase64: Buffer.from('ok', 'utf8').toString('base64'),
          },
        ],
      }, ctx);
      expect(sendRes.ok).toBe(true);
      expect(startTlsSmtp.received.data).toContain('In-Reply-To: <root-msg@company.com>');
      expect(startTlsSmtp.received.data).toContain('References: <root-msg@company.com>');
      expect(startTlsSmtp.received.data).toContain('report.txt');

      const cardRes = await emailChannelPlugin.sendApprovalCard!({
        token: 'tok_mail_1',
        pluginId: 'email',
        botId: ctx.bot.botId,
        channelId: 'ops@company.com',
        question: '是否合并？',
        options: ['合并', '暂缓'],
        recommendedIndex: 0,
        expiresAt: Date.now() + 60_000,
      }, ctx);
      expect(cardRes.ok).toBe(true);
      const parsedCard = parseMimeEmail(startTlsSmtp.received.data);
      expect(extractEmailApprovalToken(parsedCard.subject)).toBe('tok_mail_1');
      expect(parsedCard.text).toContain('1. 合并 (推荐)');
    } finally {
      await startTlsSmtp.close();
    }

    // 3) No STARTTLS advertised -> MUST fail closed BEFORE AUTH
    const plainSmtp = await startMockSmtpServer({ mode: 'no_starttls' });
    try {
      const ctx = makeCtx('email', 'outbound_only', {
        smtpHost: '127.0.0.1',
        smtpPort: String(plainSmtp.port),
        smtpSecure: 'false',
        rejectUnauthorized: 'false',
        username: 'agent@company.com',
        password: 'pw_secret_value',
        defaultTo: 'ops@company.com',
      });
      const testRes = await emailChannelPlugin.testConnection!(ctx);
      expect(testRes.ok).toBe(false);
      expect(testRes.message).toContain('smtp_starttls_required');
      const sendRes = await emailChannelPlugin.sendOutbound({
        pluginId: 'email',
        botId: ctx.bot.botId,
        channelId: 'ops@company.com',
        text: 'must not send',
      }, ctx);
      expect(sendRes.ok).toBe(false);
      expect(sendRes.error).toContain('smtp_starttls_required');
      expect(plainSmtp.received.commands.some((c) => c.toUpperCase().startsWith('AUTH'))).toBe(false);
    } finally {
      await plainSmtp.close();
    }
  });

  it('enforces Teams serviceUrl SSRF allowlist and routes replies/approvals to each conversation serviceUrl without defaultServiceUrl', async () => {
    expect(isAllowedTeamsServiceUrl('https://smba.trafficmanager.net/amer/')).toBe(true);
    expect(isAllowedTeamsServiceUrl('https://api.botframework.com/v3')).toBe(true);
    expect(isAllowedTeamsServiceUrl('https://teams.microsoft.com/')).toBe(true);
    expect(isAllowedTeamsServiceUrl('http://smba.trafficmanager.net/amer/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://user:pass@api.botframework.com/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://botframework.com.evil.com/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://evil-botframework.com/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://localhost:8080/')).toBe(false);

    const routeRows = new Map<string, string>();
    const sharedDb = {
      async execute(_sql: string, params: unknown[] = []) {
        routeRows.set(`${params[0]}\0${params[1]}`, String(params[2]));
        return { changes: 1 };
      },
      async queryOne(_sql: string, params: unknown[] = []) {
        const val = routeRows.get(`${params[0]}\0${params[1]}`);
        return val ? { service_url: val } : null;
      },
    } as any;

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'act_1' }), { status: 200 }));
    // Deliberately NO defaultServiceUrl configured!
    const ctx = {
      ...makeCtx('teams', 'webhook', {
        webhookSecret: 'teams_secret_123',
        appPassword: 'teams_app_token',
      }, fetchMock as unknown as typeof fetch, 'https://imcodes.example.com', 'bot_teams_per_conv'),
      db: sharedDb,
    };

    const noSecretCtx = makeCtx('teams', 'webhook', {});
    expect(await teamsChannelPlugin.verifyInbound!(new Request('https://x', { method: 'POST' }), '{}', noSecretCtx)).toBe(false);

    const rawA = JSON.stringify({
      type: 'message',
      id: 'm_a',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversation: { id: 'conv_a', name: 'Ops AMER' },
      from: { id: 'u1', name: 'Alice' },
      recipient: { id: 'bot_1' },
      text: '<at>IMCodes</at> /status',
    });
    const rawB = JSON.stringify({
      type: 'message',
      id: 'm_b',
      serviceUrl: 'https://smba.trafficmanager.net/emea/',
      conversation: { id: 'conv_b', name: 'Ops EMEA' },
      from: { id: 'u2', name: 'Bob' },
      recipient: { id: 'bot_1' },
      text: 'hello emea',
    });

    expect(await teamsChannelPlugin.verifyInbound!(new Request('https://x', {
      method: 'POST',
      headers: { Authorization: 'Bearer teams_secret_123' },
    }), rawA, ctx)).toBe(true);
    expect(await teamsChannelPlugin.verifyInbound!(new Request('https://x', {
      method: 'POST',
      headers: { [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header('teams_secret_123', rawA) },
    }), rawA, ctx)).toBe(true);

    const inboundA = await teamsChannelPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), rawA, ctx);
    const inboundB = await teamsChannelPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), rawB, ctx);
    expect(inboundA?.command).toBe('status');
    expect(inboundB?.channelId).toBe('conv_b');

    // Rejects evil serviceUrl on both inbound AND approval action without overwriting conv_a cache
    const evilRaw = JSON.stringify({
      type: 'message',
      serviceUrl: 'https://169.254.169.254/',
      conversation: { id: 'conv_a' },
      from: { id: 'u1' },
      text: 'hi',
    });
    await expect(teamsChannelPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), evilRaw, ctx))
      .rejects.toThrow('invalid_teams_service_url');

    const evilActionRaw = JSON.stringify({
      type: 'message',
      serviceUrl: 'https://evil.example/',
      conversation: { id: 'conv_a' },
      from: { id: 'u1' },
      value: { imcodesApprovalToken: 'tok_evil', optionIndex: 0 },
    });
    await expect(teamsChannelPlugin.normalizeApprovalAction!(new Request('https://x', { method: 'POST' }), evilActionRaw, ctx))
      .rejects.toThrow('invalid_teams_service_url');

    // Outbound replies route to each conversation's own validated serviceUrl
    expect((await teamsChannelPlugin.sendOutbound({
      pluginId: 'teams',
      botId: ctx.bot.botId,
      channelId: 'conv_a',
      text: 'Reply A',
    }, ctx)).ok).toBe(true);
    expect((await teamsChannelPlugin.sendOutbound({
      pluginId: 'teams',
      botId: ctx.bot.botId,
      channelId: 'conv_b',
      text: 'Reply B',
    }, ctx)).ok).toBe(true);

    const [urlA, initA] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const [urlB, initB] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(urlA).toBe('https://smba.trafficmanager.net/amer/v3/conversations/conv_a/activities');
    expect(urlB).toBe('https://smba.trafficmanager.net/emea/v3/conversations/conv_b/activities');
    expect(initA.redirect).toBe('manual');
    expect(initB.redirect).toBe('manual');

    // Approval card for conv_b also uses conv_b's validated serviceUrl
    const sentCard = await teamsChannelPlugin.sendApprovalCard!({
      token: 'tok_t1',
      pluginId: 'teams',
      botId: ctx.bot.botId,
      channelId: 'conv_b',
      question: 'Deploy now?',
      options: ['Yes', 'Hold'],
      recommendedIndex: 0,
      expiresAt: Date.now() + 60_000,
    }, ctx);
    expect(sentCard.ok).toBe(true);
    const [cardUrl] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect(cardUrl).toBe('https://smba.trafficmanager.net/emea/v3/conversations/conv_b/activities');
  });

  it('routes Mattermost signed approval button callbacks through full webhook route in both webhook and long_conn modes', async () => {
    const encKey = 'test-channel-encryption-key-0123456789abcdef';
    const handledActions: Array<{ token?: string; optionIndex?: number; channelId: string }> = [];
    const activeRows = new Map<string, any>();

    vi.spyOn(channelDb, 'getChannelBotByIdAndPlugin').mockImplementation(async (_db, id, pluginId) => {
      const r = activeRows.get(id);
      return r && r.platform === pluginId ? r : null;
    });
    vi.spyOn(channelDb, 'updateChannelBotRuntimeStatus').mockResolvedValue(undefined as never);
    vi.spyOn(userStatus, 'isUserActive').mockResolvedValue(true);
    vi.spyOn(askCard, 'handleChannelApprovalAction').mockImplementation(async (_db, _env, _row, act) => {
      handledActions.push({ token: act.token, optionIndex: act.optionIndex, channelId: act.channelId });
      return { ok: true, handled: true, reason: 'ok' };
    });

    for (const mode of [
      { transport: 'webhook' as const, botId: 'mm_mode_webhook', config: { serverUrl: 'https://mm.company.internal', botToken: 'mm_bot_tok_w', webhookSecret: 'mm_hook_sec_w' } },
      { transport: 'long_conn' as const, botId: 'mm_mode_longconn', config: { serverUrl: 'https://mm.company.internal', botToken: 'mm_bot_tok_lc' } },
    ]) {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'post_card' }), { status: 201 }));
      const ctx = makeCtx('mattermost', mode.transport, mode.config, fetchMock as unknown as typeof fetch, 'https://imcodes.example.com', mode.botId);
      activeRows.set(mode.botId, {
        id: mode.botId,
        user_id: 'u_owner',
        platform: 'mattermost',
        transport: mode.transport,
        enabled: true,
        label: mode.botId,
        config_encrypted: encryptBotConfig(mode.config, encKey),
        default_server_id: 'srv_1',
        default_session_name: 'deck_app_brain',
        allowed_channels_json: '[]',
        allowed_users_json: '[]',
        notify_config_json: '{}',
      });

      const cardRes = await mattermostChannelPlugin.sendApprovalCard!({
        token: `tok_${mode.botId}`,
        pluginId: 'mattermost',
        botId: mode.botId,
        channelId: 'ch_1',
        threadId: 'p_0',
        question: 'Ship?',
        options: ['Ship', 'Cancel'],
        recommendedIndex: 0,
        expiresAt: Date.now() + 60_000,
      }, ctx);
      expect(cardRes.ok).toBe(true);
      const sentBody = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
      const action0 = sentBody.props.attachments[0].actions[0];
      expect(action0.integration.url).toBe(`https://imcodes.example.com/webhook${CHANNEL_WEBHOOK_SUBPATH}/mattermost/${mode.botId}`);
      expect(typeof action0.integration.context.imcodesApprovalSig).toBe('string');

      const webhookEnv = { DB: {} as any, BOT_ENCRYPTION_KEY: encKey, SERVER_URL: 'https://imcodes.example.com' } as any;

      // 1) Valid signed callback succeeds through real webhook route
      const okRes = await channelWebhookRoutes.request(
        `${CHANNEL_WEBHOOK_SUBPATH}/mattermost/${mode.botId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel_id: 'ch_1', user_id: 'u_alice', context: action0.integration.context }),
        },
        webhookEnv,
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({ ok: true, handled: true });

      // 2) Tampered optionIndex -> 401
      const tamperedIdx = await channelWebhookRoutes.request(
        `${CHANNEL_WEBHOOK_SUBPATH}/mattermost/${mode.botId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel_id: 'ch_1',
            user_id: 'u_alice',
            context: { ...action0.integration.context, optionIndex: 1 },
          }),
        },
        webhookEnv,
      );
      expect(tamperedIdx.status).toBe(401);

      // 3) Tampered channel_id -> 401
      const tamperedChannel = await channelWebhookRoutes.request(
        `${CHANNEL_WEBHOOK_SUBPATH}/mattermost/${mode.botId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel_id: 'ch_other',
            user_id: 'u_alice',
            context: action0.integration.context,
          }),
        },
        webhookEnv,
      );
      expect(tamperedChannel.status).toBe(401);

      // 4) Unsigned approval context -> 401
      const unsigned = await channelWebhookRoutes.request(
        `${CHANNEL_WEBHOOK_SUBPATH}/mattermost/${mode.botId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel_id: 'ch_1',
            user_id: 'u_alice',
            context: { imcodesApprovalToken: `tok_${mode.botId}`, optionIndex: 0 },
          }),
        },
        webhookEnv,
      );
      expect(unsigned.status).toBe(401);

      // 5) Normal message without webhook auth -> 401
      const normalUnauth = await channelWebhookRoutes.request(
        `${CHANNEL_WEBHOOK_SUBPATH}/mattermost/${mode.botId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel_id: 'ch_1', user_id: 'u_alice', text: 'spoofed' }),
        },
        webhookEnv,
      );
      expect(normalUnauth.status).toBe(401);
    }

    expect(handledActions).toEqual([
      { token: 'tok_mm_mode_webhook', optionIndex: 0, channelId: 'ch_1' },
      { token: 'tok_mm_mode_longconn', optionIndex: 0, channelId: 'ch_1' },
    ]);
  });

  it('supports Matrix HTML-escaped markdown, distinct m.thread vs ordinary m.in_reply_to, and whoami test', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/account/whoami')) {
        return new Response(JSON.stringify({ user_id: '@imcodes:matrix.local' }), { status: 200 });
      }
      return new Response(JSON.stringify({ event_id: '$ev_out_1' }), { status: 200 });
    });
    const ctx = makeCtx('matrix', 'outbound_only', {
      homeserverUrl: 'https://matrix.local',
      accessToken: 'syt_secret_token',
      defaultRoomId: '!room1:matrix.local',
    }, fetchMock as unknown as typeof fetch);

    const testRes = await matrixChannelPlugin.testConnection!(ctx);
    expect(testRes.ok).toBe(true);
    expect(testRes.detail?.userId).toBe('@imcodes:matrix.local');

    // Ordinary reply (no threadId) -> only m.in_reply_to
    await matrixChannelPlugin.sendOutbound({
      pluginId: 'matrix',
      botId: ctx.bot.botId,
      channelId: '!room1:matrix.local',
      text: '**Done** <script>alert(1)</script>',
      markdown: '**Done** <script>alert(1)</script>',
      replyToId: '$ev_in_1',
    }, ctx);
    const body1 = JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body));
    expect(body1.formatted_body).toContain('<strong>Done</strong>');
    expect(body1.formatted_body).not.toContain('<script>');
    expect(body1['m.relates_to']).toEqual({ 'm.in_reply_to': { event_id: '$ev_in_1' } });

    // Thread reply with distinct root and parent event
    await matrixChannelPlugin.sendOutbound({
      pluginId: 'matrix',
      botId: ctx.bot.botId,
      channelId: '!room1:matrix.local',
      text: 'thread reply',
      threadId: '$root_1',
      replyToId: '$child_2',
    }, ctx);
    const body2 = JSON.parse(String((fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].body));
    expect(body2['m.relates_to']).toEqual({
      rel_type: 'm.thread',
      event_id: '$root_1',
      is_falling_back: false,
      'm.in_reply_to': { event_id: '$child_2' },
    });

    // Approval card with only threadId preserves m.thread root
    await matrixChannelPlugin.sendApprovalCard!({
      token: 'tok_mx_1',
      pluginId: 'matrix',
      botId: ctx.bot.botId,
      channelId: '!room1:matrix.local',
      threadId: '$root_2',
      question: 'Approve?',
      options: ['Yes', 'No'],
      recommendedIndex: 0,
      expiresAt: Date.now() + 60_000,
    }, ctx);
    const body3 = JSON.parse(String((fetchMock.mock.calls[3] as unknown as [string, RequestInit])[1].body));
    expect(body3['m.relates_to']).toEqual({
      rel_type: 'm.thread',
      event_id: '$root_2',
      is_falling_back: true,
      'm.in_reply_to': { event_id: '$root_2' },
    });
  });
});
