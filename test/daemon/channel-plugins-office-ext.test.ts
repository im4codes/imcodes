import { afterEach, describe, expect, it, vi } from 'vitest';
import * as net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocketServer } from 'ws';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_TRANSPORTS,
  type ChannelApprovalAction,
  type ChannelInboundEvent,
  type ChannelRuntimeStatus,
  type DaemonChannelBotRecord,
} from '../../shared/channel-plugins.js';
import {
  buildMimeEmail,
  extractEmailApprovalToken,
  formatEmailApprovalSubject,
  parseMimeEmail,
} from '../../shared/email-mime.js';
import { getDaemonChannelPlugin } from '../../src/daemon/channels/loader.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  delete process.env.IMCODES_CHANNEL_STATE_DIR;
});

function makeBot(pluginId: string, config: Record<string, string>): DaemonChannelBotRecord {
  return {
    botId: `bot_${pluginId}_test`,
    pluginId,
    label: pluginId,
    transport: CHANNEL_TRANSPORTS.LONG_CONN,
    enabled: true,
    defaultServerId: 'srv_1',
    defaultSessionName: 'deck_app_brain',
    allowedChannels: [],
    allowedUsers: [],
    notifyConfig: {},
    config,
    bindings: [],
    configHash: 'hash1',
    updatedAt: Date.now(),
  };
}

function startMockImapServer(store: { uidNext: number; messages: Map<number, string> }) {
  const seenUids: number[] = [];
  const server = net.createServer((socket) => {
    let lineBuf = '';
    socket.write('* OK Mock IMAP4rev1 ready\r\n');
    socket.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      while (lineBuf.includes('\r\n')) {
        const idx = lineBuf.indexOf('\r\n');
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 2);
        const space = line.indexOf(' ');
        if (space <= 0) continue;
        const tag = line.slice(0, space);
        const cmd = line.slice(space + 1);
        const upper = cmd.toUpperCase();
        if (upper.startsWith('CAPABILITY')) {
          socket.write('* CAPABILITY IMAP4rev1\r\n');
          socket.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (upper.startsWith('LOGIN')) {
          socket.write(`${tag} OK LOGIN completed\r\n`);
        } else if (upper.startsWith('SELECT INBOX')) {
          socket.write(`* OK [UIDNEXT ${store.uidNext}] Predicted next UID\r\n`);
          socket.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
        } else if (upper.startsWith('UID SEARCH UID ')) {
          const m = cmd.match(/UID\s+(\d+):\*/i);
          const start = m ? Number(m[1]) : 1;
          const hits = [...store.messages.keys()]
            .filter((uid) => uid >= start && !seenUids.includes(uid))
            .sort((a, b) => a - b);
          socket.write(`* SEARCH${hits.length ? ` ${hits.join(' ')}` : ''}\r\n`);
          socket.write(`${tag} OK UID SEARCH completed\r\n`);
        } else if (upper.startsWith('UID FETCH ')) {
          const m = cmd.match(/UID FETCH\s+(\d+)/i);
          const uid = m ? Number(m[1]) : -1;
          const raw = store.messages.get(uid);
          if (raw) {
            const bytes = Buffer.from(raw, 'utf8');
            socket.write(`* ${uid} FETCH (BODY[] {${bytes.byteLength}}\r\n`);
            socket.write(bytes);
            socket.write(')\r\n');
          }
          socket.write(`${tag} OK UID FETCH completed\r\n`);
        } else if (upper.startsWith('UID STORE ')) {
          const m = cmd.match(/UID STORE\s+(\d+)/i);
          if (m) seenUids.push(Number(m[1]));
          socket.write(`${tag} OK UID STORE completed\r\n`);
        } else if (upper.startsWith('LOGOUT')) {
          socket.write('* BYE logging out\r\n');
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} OK completed\r\n`);
        }
      }
    });
  });

  return new Promise<{ port: number; seenUids: number[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        seenUids,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function startMockSmtpServer() {
  const sentBodies: string[] = [];
  const server = net.createServer((socket) => {
    let inData = false;
    let dataBuf = '';
    let lineBuf = '';
    socket.write('220 mock.smtp.local ESMTP\r\n');
    socket.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (inData) {
        dataBuf += str;
        const endIdx = dataBuf.indexOf('\r\n.\r\n');
        if (endIdx !== -1) {
          sentBodies.push(dataBuf.slice(0, endIdx));
          inData = false;
          dataBuf = '';
          socket.write('250 OK\r\n');
        }
        return;
      }
      lineBuf += str;
      while (lineBuf.includes('\r\n')) {
        const idx = lineBuf.indexOf('\r\n');
        const cmd = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 2);
        const upper = cmd.toUpperCase();
        if (upper.startsWith('EHLO')) socket.write('250-mock.smtp.local\r\n250 AUTH PLAIN\r\n');
        else if (upper.startsWith('AUTH PLAIN')) socket.write('235 OK\r\n');
        else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) socket.write('250 OK\r\n');
        else if (upper === 'DATA') { inData = true; socket.write('354 go\r\n'); }
        else if (upper === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
  });

  return new Promise<{ port: number; sentBodies: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        sentBodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('Phase 2B office extension channel plugins (daemon)', () => {
  it('registers email, mattermost, and matrix long_conn plugins in loader', () => {
    expect(getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.EMAIL)).toBeDefined();
    expect(getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.MATTERMOST)).toBeDefined();
    expect(getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.MATRIX)).toBeDefined();
  });

  it('email long_conn skips historical messages via UIDNEXT cursor, filters self, handles approval replies & threaded SMTP attachments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-email-test-'));
    tempDirs.push(dir);
    process.env.IMCODES_CHANNEL_STATE_DIR = dir;

    const localFile = join(dir, 'summary.txt');
    writeFileSync(localFile, 'summary payload', 'utf8');

    // Historical message UID 10 already exists before bot startup -> MUST NOT replay.
    const store = {
      uidNext: 11,
      messages: new Map<number, string>([
        [10, buildMimeEmail({
          from: 'alice@company.com',
          to: 'agent@company.com',
          subject: '[IM.codes] Old historical email',
          text: 'do not replay',
          messageId: '<old-10@company.com>',
        })],
      ]),
    };

    const imap = await startMockImapServer(store);
    const smtp = await startMockSmtpServer();
    const inbound: ChannelInboundEvent[] = [];
    const approvals: ChannelApprovalAction[] = [];
    const statuses: ChannelRuntimeStatus[] = [];

    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.EMAIL)!;
    const inst = await plugin.start(
      makeBot(CHANNEL_BUILTIN_IDS.EMAIL, {
        imapHost: '127.0.0.1',
        imapPort: String(imap.port),
        imapSecure: 'false',
        smtpHost: '127.0.0.1',
        smtpPort: String(smtp.port),
        smtpSecure: 'false',
        username: 'agent@company.com',
        password: 'pw_secret',
        pollIntervalSec: '0.5',
        subjectPrefix: '[IM.codes]',
        allowedSenders: 'alice@company.com',
      }),
      {
        onInbound: async (ev) => { inbound.push(ev); },
        onApprovalAction: async (act) => { approvals.push(act); },
        onStatus: (s) => { statuses.push(s); },
      },
    );

    try {
      expect(statuses).toContain('online');
      expect(inbound).toHaveLength(0);

      // Add: self email (UID 11, must ignore), normal user email (UID 12), approval reply email (UID 13)
      store.messages.set(11, buildMimeEmail({
        from: 'agent@company.com',
        to: 'agent@company.com',
        subject: '[IM.codes] Self echo',
        text: 'loop',
        messageId: '<self-11@company.com>',
      }));
      store.messages.set(12, buildMimeEmail({
        from: 'Alice <alice@company.com>',
        to: 'agent@company.com',
        subject: '[IM.codes] 请检查构建状态',
        text: '帮我查一下今天构建结果',
        messageId: '<in-12@company.com>',
        attachments: [{ name: 'log.txt', mimeType: 'text/plain', contentBase64: Buffer.from('ok').toString('base64') }],
      }));
      store.messages.set(13, buildMimeEmail({
        from: 'alice@company.com',
        to: 'agent@company.com',
        subject: `Re: ${formatEmailApprovalSubject('[IM.codes] 审批', 'tok_email_42')}`,
        text: '1\r\n\r\n> original message quoted',
        messageId: '<in-13@company.com>',
        inReplyTo: '<ask-1@company.com>',
      }));
      store.uidNext = 14;

      await vi.waitFor(() => {
        expect(inbound).toHaveLength(1);
        expect(approvals).toHaveLength(1);
      }, { timeout: 5000 });

      expect(inbound[0]!.text).toBe('帮我查一下今天构建结果');
      expect(inbound[0]!.replyToId).toBe('<in-12@company.com>');
      expect(inbound[0]!.attachments?.[0]?.name).toBe('log.txt');
      expect(approvals[0]!.token).toBe('tok_email_42');
      expect(approvals[0]!.optionIndex).toBe(0);

      // Outbound threaded reply with real attachment
      const sent = await inst.sendOutbound({
        pluginId: 'email',
        botId: 'bot_email_test',
        channelId: 'alice@company.com',
        text: '构建全绿',
        replyToId: '<in-12@company.com>',
        threadId: '<in-12@company.com>',
        attachments: [{ name: 'summary.txt', localPath: localFile, mimeType: 'text/plain' }],
      });
      expect(sent.ok).toBe(true);
      const parsedOut = parseMimeEmail(smtp.sentBodies[0]!);
      expect(parsedOut.inReplyTo).toBe('<in-12@company.com>');
      expect(parsedOut.attachments).toHaveLength(1);
      expect(parsedOut.attachments[0]!.name).toBe('summary.txt');

      const cardSent = await inst.sendApprovalCard!({
        token: 'tok_email_99',
        pluginId: 'email',
        botId: 'bot_email_test',
        channelId: 'alice@company.com',
        question: '确认发布？',
        options: ['发布', '取消'],
        recommendedIndex: 0,
        expiresAt: Date.now() + 60_000,
      });
      expect(cardSent.ok).toBe(true);
      expect(extractEmailApprovalToken(parseMimeEmail(smtp.sentBodies[1]!).subject)).toBe('tok_email_99');
    } finally {
      await inst.stop();
      await imap.close();
      await smtp.close();
    }
  });

  it('mattermost long_conn authenticates via WS, filters self, handles root_id replies & uploads files', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const addr = wss.address() as { port: number };
    const authPayloads: Array<Record<string, unknown>> = [];
    let clientSocket: import('ws').WebSocket | null = null;
    wss.on('connection', (sock) => {
      clientSocket = sock;
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        authPayloads.push(msg);
        if (msg.action === 'authentication_challenge') {
          sock.send(JSON.stringify({ status: 'OK', seq_reply: msg.seq }));
        }
      });
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      if (url.endsWith('/api/v4/users/me')) {
        return new Response(JSON.stringify({ id: 'mm_bot_id', username: 'imcodes-bot' }), { status: 200 });
      }
      if (url.endsWith('/api/v4/files')) {
        return new Response(JSON.stringify({ file_infos: [{ id: 'f_123' }] }), { status: 201 });
      }
      if (url.endsWith('/api/v4/posts')) {
        return new Response(JSON.stringify({ id: 'post_out_1' }), { status: 201 });
      }
      return new Response('{}', { status: 404 });
    });

    const inbound: ChannelInboundEvent[] = [];
    const statuses: ChannelRuntimeStatus[] = [];
    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.MATTERMOST)!;
    const inst = await plugin.start(
      makeBot(CHANNEL_BUILTIN_IDS.MATTERMOST, {
        serverUrl: 'https://mm.company.internal',
        botToken: 'mm_secret_tok',
      }),
      {
        onInbound: async (ev) => { inbound.push(ev); },
        onApprovalAction: async () => {},
        onStatus: (s) => { statuses.push(s); },
      },
      { gatewayUrl: `ws://127.0.0.1:${addr.port}`, fetchImpl: fetchMock as unknown as typeof fetch },
    );

    try {
      await vi.waitFor(() => expect(statuses).toContain('online'), { timeout: 3000 });
      expect(authPayloads[0]).toMatchObject({ action: 'authentication_challenge', data: { token: 'mm_secret_tok' } });

      // Self post must be ignored
      clientSocket!.send(JSON.stringify({
        event: 'posted',
        data: { post: JSON.stringify({ id: 'p_self', channel_id: 'ch_1', user_id: 'mm_bot_id', message: 'ignore me' }) },
      }));
      // Real user post with thread root_id
      clientSocket!.send(JSON.stringify({
        event: 'posted',
        data: {
          channel_name: 'ops',
          sender_name: 'alice',
          post: JSON.stringify({ id: 'p_user', channel_id: 'ch_1', user_id: 'u_alice', root_id: 'p_root', message: 'hi bot' }),
        },
      }));
      await vi.waitFor(() => expect(inbound).toHaveLength(1), { timeout: 3000 });
      expect(inbound[0]!.threadId).toBe('p_root');

      const sent = await inst.sendOutbound({
        pluginId: 'mattermost',
        botId: 'bot_mattermost_test',
        channelId: 'ch_1',
        text: 'done',
        threadId: 'p_root',
        attachments: [{ name: 'a.txt', mimeType: 'text/plain', contentBase64: Buffer.from('abc').toString('base64') }],
      });
      expect(sent.ok).toBe(true);
      const postCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/api/v4/posts'))!;
      expect(JSON.parse(String(postCall[1]?.body))).toMatchObject({
        channel_id: 'ch_1',
        root_id: 'p_root',
        file_ids: ['f_123'],
      });
    } finally {
      await inst.stop();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('matrix long_conn seeds next_batch without history replay, filters self, downloads mxc, and sends replies + uploads', async () => {
    let syncCount = 0;
    const syncUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      if (url.includes('/account/whoami')) {
        return new Response(JSON.stringify({ user_id: '@bot:matrix.local' }), { status: 200 });
      }
      if (url.includes('/_matrix/client/v3/sync')) {
        syncUrls.push(url);
        syncCount += 1;
        if (syncCount === 1) {
          // Initial sync returns historical event that MUST NOT replay!
          return new Response(JSON.stringify({
            next_batch: 'batch_1',
            rooms: {
              join: {
                '!r1:matrix.local': {
                  timeline: {
                    events: [{ type: 'm.room.message', event_id: '$hist', sender: '@alice:matrix.local', content: { msgtype: 'm.text', body: 'old' } }],
                  },
                },
              },
            },
          }), { status: 200 });
        }
        if (syncCount === 2) {
          return new Response(JSON.stringify({
            next_batch: 'batch_2',
            rooms: {
              join: {
                '!r1:matrix.local': {
                  timeline: {
                    events: [
                      { type: 'm.room.message', event_id: '$self', sender: '@bot:matrix.local', content: { msgtype: 'm.text', body: 'loop' } },
                      {
                        type: 'm.room.message',
                        event_id: '$m1',
                        sender: '@alice:matrix.local',
                        content: {
                          msgtype: 'm.file',
                          body: 'spec.pdf',
                          url: 'mxc://matrix.local/media123',
                          info: { mimetype: 'application/pdf', size: 1234 },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }), { status: 200 });
        }
        // Hold subsequent sync until aborted by stop()
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        });
      }
      if (url.includes('/_matrix/media/v3/upload')) {
        return new Response(JSON.stringify({ content_uri: 'mxc://matrix.local/up999' }), { status: 200 });
      }
      if (url.includes('/send/m.room.message/')) {
        return new Response(JSON.stringify({ event_id: '$sent_1' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const inbound: ChannelInboundEvent[] = [];
    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.MATRIX)!;
    const inst = await plugin.start(
      makeBot(CHANNEL_BUILTIN_IDS.MATRIX, {
        homeserverUrl: 'https://matrix.local',
        accessToken: 'mx_secret_tok',
      }),
      {
        onInbound: async (ev) => { inbound.push(ev); },
        onApprovalAction: async () => {},
        onStatus: () => {},
      },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );

    try {
      await vi.waitFor(() => expect(inbound).toHaveLength(1), { timeout: 3000 });
      // Verify initial sync used timeout=0 and timeline limit=0 (no history storm)
      expect(syncUrls[0]).toContain('timeout=0');
      expect(syncUrls[0]).not.toContain('since=');
      expect(syncUrls[1]).toContain('since=batch_1');
      // Only non-self, post-initial message delivered
      expect(inbound[0]!.messageId).toBe('mx:$m1');
      expect(inbound[0]!.attachments?.[0]?.url).toBe('https://matrix.local/_matrix/media/v3/download/matrix.local/media123');
      expect(inbound[0]!.attachments?.[0]?.authHeader).toBe('Bearer mx_secret_tok');

      const sent = await inst.sendOutbound({
        pluginId: 'matrix',
        botId: 'bot_matrix_test',
        channelId: '!r1:matrix.local',
        text: 'Reply **ok**',
        markdown: 'Reply **ok**',
        replyToId: '$m1',
        attachments: [{ name: 'out.txt', mimeType: 'text/plain', contentBase64: Buffer.from('ok').toString('base64') }],
      });
      expect(sent.ok).toBe(true);
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/_matrix/media/v3/upload'))).toBe(true);
    } finally {
      await inst.stop();
    }
  });
});
