import { describe, expect, it, vi } from 'vitest';
import * as net from 'node:net';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_SIGNATURE_HEADER,
  CHANNEL_TRANSPORTS,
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
import type { ServerChannelPluginContext } from '../src/channels/types.js';

function makeCtx(
  pluginId: string,
  transport: 'long_conn' | 'webhook' | 'outbound_only',
  config: Record<string, string>,
  fetchImpl?: typeof fetch,
  serverUrl = 'https://imcodes.example.com',
): ServerChannelPluginContext {
  return {
    bot: {
      botId: `bot_${pluginId}_1`,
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

function startMockSmtpServer() {
  const received: { commands: string[]; data: string } = { commands: [], data: '' };
  const server = net.createServer((socket) => {
    let inData = false;
    let dataBuf = '';
    let lineBuf = '';
    socket.write('220 mock.smtp.local ESMTP ready\r\n');
    socket.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (inData) {
        dataBuf += str;
        const endIdx = dataBuf.indexOf('\r\n.\r\n');
        if (endIdx !== -1) {
          received.data = dataBuf.slice(0, endIdx);
          inData = false;
          dataBuf = '';
          socket.write('250 2.0.0 OK queued\r\n');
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
          socket.write('250-mock.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 Start mail input\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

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

    // Q-encoding decode check
    expect(decodeMimeEncodedWords('=?UTF-8?Q?Deploy_=E5=AE=A1=E6=89=B9?=')).toBe('Deploy 审批');
    expect(stripQuotedEmailReply('1\r\n\r\nOn Mon, Jan 1 wrote:\r\n> quoted line')).toBe('1');
  });

  it('sends threaded SMTP outbound mail, attachments, and approval emails', async () => {
    const smtp = await startMockSmtpServer();
    try {
      const ctx = makeCtx('email', 'outbound_only', {
        smtpHost: '127.0.0.1',
        smtpPort: String(smtp.port),
        smtpSecure: 'false',
        username: 'agent@company.com',
        password: 'pw_secret_value',
        defaultTo: 'ops@company.com',
        subjectPrefix: '[IM.codes]',
      });

      const testRes = await emailChannelPlugin.testConnection!(ctx);
      expect(testRes.ok).toBe(true);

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
      expect(smtp.received.data).toContain('In-Reply-To: <root-msg@company.com>');
      expect(smtp.received.data).toContain('References: <root-msg@company.com>');
      expect(smtp.received.data).toContain('report.txt');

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
      const parsedCard = parseMimeEmail(smtp.received.data);
      expect(extractEmailApprovalToken(parsedCard.subject)).toBe('tok_mail_1');
      expect(parsedCard.text).toContain('1. 合并 (推荐)');
    } finally {
      await smtp.close();
    }
  });

  it('enforces strict Teams serviceUrl SSRF allowlist and handles Adaptive Cards + approvals', async () => {
    expect(isAllowedTeamsServiceUrl('https://smba.trafficmanager.net/amer/')).toBe(true);
    expect(isAllowedTeamsServiceUrl('https://api.botframework.com/v3')).toBe(true);
    expect(isAllowedTeamsServiceUrl('https://teams.microsoft.com/')).toBe(true);
    expect(isAllowedTeamsServiceUrl('http://smba.trafficmanager.net/amer/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://user:pass@api.botframework.com/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://botframework.com.evil.com/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://evil-botframework.com/')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedTeamsServiceUrl('https://localhost:8080/')).toBe(false);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'act_1' }), { status: 200 }));
    const ctx = makeCtx('teams', 'webhook', {
      webhookSecret: 'teams_secret_123',
      appPassword: 'teams_app_token',
      defaultServiceUrl: 'https://smba.trafficmanager.net/amer',
    }, fetchMock as unknown as typeof fetch);

    // Fail-closed without secret
    const noSecretCtx = makeCtx('teams', 'webhook', {});
    expect(await teamsChannelPlugin.verifyInbound!(new Request('https://x', { method: 'POST' }), '{}', noSecretCtx)).toBe(false);

    // Bearer and HMAC verification
    const raw = JSON.stringify({
      type: 'message',
      id: 'm1',
      serviceUrl: 'https://smba.trafficmanager.net/amer/',
      conversation: { id: 'conv_1', name: 'Ops' },
      from: { id: 'u1', name: 'Alice' },
      recipient: { id: 'bot_1' },
      text: '<at>IMCodes</at> /status',
    });
    expect(await teamsChannelPlugin.verifyInbound!(new Request('https://x', {
      method: 'POST',
      headers: { Authorization: 'Bearer teams_secret_123' },
    }), raw, ctx)).toBe(true);
    expect(await teamsChannelPlugin.verifyInbound!(new Request('https://x', {
      method: 'POST',
      headers: { [CHANNEL_SIGNATURE_HEADER]: formatHmacSha256Header('teams_secret_123', raw) },
    }), raw, ctx)).toBe(true);

    const inbound = await teamsChannelPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), raw, ctx);
    expect(inbound?.text).toBe('/status');
    expect(inbound?.isCommand).toBe(true);
    expect(inbound?.command).toBe('status');

    // Rejects evil serviceUrl on inbound
    const evilRaw = JSON.stringify({
      type: 'message',
      serviceUrl: 'https://169.254.169.254/',
      conversation: { id: 'conv_1' },
      from: { id: 'u1' },
      text: 'hi',
    });
    await expect(teamsChannelPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), evilRaw, ctx))
      .rejects.toThrow('invalid_teams_service_url');

    // Adaptive Card Action.Submit approval
    const actionRaw = JSON.stringify({
      type: 'message',
      conversation: { id: 'conv_1' },
      from: { id: 'u1', name: 'Alice' },
      value: { imcodesApprovalToken: 'tok_t1', optionIndex: 1 },
    });
    const action = await teamsChannelPlugin.normalizeApprovalAction!(new Request('https://x', { method: 'POST' }), actionRaw, ctx);
    expect(action?.token).toBe('tok_t1');
    expect(action?.optionIndex).toBe(1);

    // Outbound approval card uses redirect: 'manual' and allowlisted host
    const sent = await teamsChannelPlugin.sendApprovalCard!({
      token: 'tok_t1',
      pluginId: 'teams',
      botId: ctx.bot.botId,
      channelId: 'conv_1',
      question: 'Deploy now?',
      options: ['Yes', 'Hold'],
      recommendedIndex: 0,
      expiresAt: Date.now() + 60_000,
    }, ctx);
    expect(sent.ok).toBe(true);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe('https://smba.trafficmanager.net/amer/v3/conversations/conv_1/activities');
    expect(calledInit.redirect).toBe('manual');
    const sentBody = JSON.parse(String(calledInit.body));
    expect(sentBody.attachments[0].content.type).toBe('AdaptiveCard');
    expect(sentBody.attachments[0].content.actions[0].data).toEqual({ imcodesApprovalToken: 'tok_t1', optionIndex: 0 });
  });

  it('supports Mattermost webhook verification, self-filtering, approval actions, and redirect protection', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'post_99' }), { status: 201 }));
    const ctx = makeCtx('mattermost', 'webhook', {
      serverUrl: 'https://mm.company.internal',
      botToken: 'mm_bot_tok',
      botUserId: 'bot_user_1',
      webhookSecret: 'mm_hook_sec',
    }, fetchMock as unknown as typeof fetch);

    const formBody = new URLSearchParams({
      token: 'mm_hook_sec',
      channel_id: 'ch_1',
      user_id: 'u_alice',
      user_name: 'alice',
      post_id: 'p_1',
      root_id: 'p_0',
      text: 'hello team',
    }).toString();
    const req = new Request('https://x', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    expect(await mattermostChannelPlugin.verifyInbound!(req, formBody, ctx)).toBe(true);
    const inbound = await mattermostChannelPlugin.normalizeInbound!(req, formBody, ctx);
    expect(inbound?.channelId).toBe('ch_1');
    expect(inbound?.threadId).toBe('p_0');

    // Ignore self
    const selfBody = JSON.stringify({ channel_id: 'ch_1', user_id: 'bot_user_1', text: 'echo' });
    expect(await mattermostChannelPlugin.normalizeInbound!(new Request('https://x', { method: 'POST' }), selfBody, ctx)).toBeNull();

    // Interactive action
    const actBody = JSON.stringify({
      channel_id: 'ch_1',
      user_id: 'u_alice',
      context: { imcodesApprovalToken: 'tok_mm', optionIndex: 0 },
    });
    const act = await mattermostChannelPlugin.normalizeApprovalAction!(new Request('https://x', { method: 'POST' }), actBody, ctx);
    expect(act?.token).toBe('tok_mm');
    expect(act?.optionIndex).toBe(0);

    const cardRes = await mattermostChannelPlugin.sendApprovalCard!({
      token: 'tok_mm',
      pluginId: 'mattermost',
      botId: ctx.bot.botId,
      channelId: 'ch_1',
      threadId: 'p_0',
      question: 'Ship?',
      options: ['Ship', 'Cancel'],
      recommendedIndex: 0,
      expiresAt: Date.now() + 60_000,
    }, ctx);
    expect(cardRes.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://mm.company.internal/api/v4/posts');
    expect(init.redirect).toBe('manual');
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody.root_id).toBe('p_0');
    expect(sentBody.props.attachments[0].actions[0].integration.url).toBe(
      `https://imcodes.example.com/webhook/channel/mattermost/${ctx.bot.botId}`,
    );
  });

  it('supports Matrix outbound HTML-escaped markdown, reply threading, and whoami test', async () => {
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

    const sent = await matrixChannelPlugin.sendOutbound({
      pluginId: 'matrix',
      botId: ctx.bot.botId,
      channelId: '!room1:matrix.local',
      text: '**Done** <script>alert(1)</script>',
      markdown: '**Done** <script>alert(1)</script>',
      replyToId: '$ev_in_1',
    }, ctx);
    expect(sent.ok).toBe(true);
    expect(sent.externalMessageId).toBe('$ev_out_1');
    const [putUrl, putInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(putUrl).toContain('/_matrix/client/v3/rooms/!room1%3Amatrix.local/send/m.room.message/');
    expect(putInit.method).toBe('PUT');
    expect(putInit.redirect).toBe('manual');
    const body = JSON.parse(String(putInit.body));
    expect(body.formatted_body).toContain('<strong>Done</strong>');
    expect(body.formatted_body).not.toContain('<script>');
    expect(body['m.relates_to']['m.in_reply_to'].event_id).toBe('$ev_in_1');
  });
});
