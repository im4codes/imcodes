import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { verifyMattermostApprovalContext } from '../../shared/office-channel-helpers.js';
import { getDaemonChannelPlugin } from '../../src/daemon/channels/loader.js';

interface TestTlsCert {
  key: Buffer;
  cert: Buffer;
  dir: string;
}

let tlsCert: TestTlsCert;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-daemon-tls-'));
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
});

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  delete process.env.IMCODES_CHANNEL_STATE_DIR;
});

function makeBot(pluginId: string, config: Record<string, string>, botId = `bot_${pluginId}_test`): DaemonChannelBotRecord {
  return {
    botId,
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

interface MockImapStore {
  uidNext: number | null;
  uidValidity: number | null;
  messages: Map<number, string>;
  failNextConnect?: boolean;
}

function startMockImapServer(store: MockImapStore, opts: { mode: 'implicit_tls' | 'starttls' | 'no_starttls' }) {
  const seenUids: number[] = [];
  const commands: string[] = [];
  let tlsActive = false;

  const attachSession = (initialSock: net.Socket | tls.TLSSocket) => {
    let activeSock: net.Socket | tls.TLSSocket = initialSock;
    let upgraded = opts.mode === 'implicit_tls';
    if (upgraded) tlsActive = true;
    let lineBuf = '';

    if (store.failNextConnect) {
      store.failNextConnect = false;
      activeSock.destroy();
      return;
    }

    const bindHandlers = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('data', (chunk) => {
        lineBuf += chunk.toString('utf8');
        while (lineBuf.includes('\r\n')) {
          const idx = lineBuf.indexOf('\r\n');
          const line = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          const space = line.indexOf(' ');
          if (space <= 0) continue;
          const tag = line.slice(0, space);
          const cmd = line.slice(space + 1);
          commands.push(cmd);
          const upper = cmd.toUpperCase();
          if (upper.startsWith('CAPABILITY')) {
            const caps = opts.mode === 'starttls' && !upgraded ? 'IMAP4rev1 STARTTLS' : 'IMAP4rev1';
            activeSock.write(`* CAPABILITY ${caps}\r\n`);
            activeSock.write(`${tag} OK CAPABILITY completed\r\n`);
          } else if (upper === 'STARTTLS' && opts.mode === 'starttls' && !upgraded) {
            activeSock.write(`${tag} OK Begin TLS negotiation\r\n`);
            activeSock.removeAllListeners('data');
            const tlsSock = new tls.TLSSocket(activeSock as net.Socket, {
              isServer: true,
              key: tlsCert.key,
              cert: tlsCert.cert,
            });
            upgraded = true;
            tlsActive = true;
            activeSock = tlsSock;
            lineBuf = '';
            bindHandlers(tlsSock);
            return;
          } else if (upper.startsWith('LOGIN')) {
            activeSock.write(`${tag} OK LOGIN completed\r\n`);
          } else if (upper.startsWith('SELECT INBOX')) {
            if (store.uidValidity !== null) {
              activeSock.write(`* OK [UIDVALIDITY ${store.uidValidity}] UIDs valid\r\n`);
            }
            if (store.uidNext !== null) {
              activeSock.write(`* OK [UIDNEXT ${store.uidNext}] Predicted next UID\r\n`);
            }
            activeSock.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
          } else if (upper === 'UID SEARCH ALL') {
            const all = [...store.messages.keys()].sort((a, b) => a - b);
            activeSock.write(`* SEARCH${all.length ? ` ${all.join(' ')}` : ''}\r\n`);
            activeSock.write(`${tag} OK UID SEARCH completed\r\n`);
          } else if (upper.startsWith('UID SEARCH UID ')) {
            const m = cmd.match(/UID\s+(\d+):\*/i);
            const start = m ? Number(m[1]) : 1;
            const hits = [...store.messages.keys()]
              .filter((uid) => uid >= start && !seenUids.includes(uid))
              .sort((a, b) => a - b);
            activeSock.write(`* SEARCH${hits.length ? ` ${hits.join(' ')}` : ''}\r\n`);
            activeSock.write(`${tag} OK UID SEARCH completed\r\n`);
          } else if (upper.startsWith('UID FETCH ')) {
            const m = cmd.match(/UID FETCH\s+(\d+)/i);
            const uid = m ? Number(m[1]) : -1;
            const raw = store.messages.get(uid);
            if (raw) {
              const bytes = Buffer.from(raw, 'utf8');
              activeSock.write(`* ${uid} FETCH (BODY[] {${bytes.byteLength}}\r\n`);
              activeSock.write(bytes);
              activeSock.write(')\r\n');
            }
            activeSock.write(`${tag} OK UID FETCH completed\r\n`);
          } else if (upper.startsWith('UID STORE ')) {
            const m = cmd.match(/UID STORE\s+(\d+)/i);
            if (m) seenUids.push(Number(m[1]));
            activeSock.write(`${tag} OK UID STORE completed\r\n`);
          } else if (upper.startsWith('LOGOUT')) {
            activeSock.write('* BYE logging out\r\n');
            activeSock.write(`${tag} OK LOGOUT completed\r\n`);
            activeSock.end();
          } else {
            activeSock.write(`${tag} OK completed\r\n`);
          }
        }
      });
    };

    activeSock.write('* OK Mock IMAP4rev1 ready\r\n');
    bindHandlers(activeSock);
  };

  const server = opts.mode === 'implicit_tls'
    ? tls.createServer({ key: tlsCert.key, cert: tlsCert.cert }, (s) => attachSession(s))
    : net.createServer((s) => attachSession(s));

  return new Promise<{
    port: number;
    seenUids: number[];
    commands: string[];
    isTlsActive: () => boolean;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        seenUids,
        commands,
        isTlsActive: () => tlsActive,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function startMockSmtpServer(opts: { mode: 'implicit_tls' | 'starttls' | 'no_starttls' }) {
  const sentBodies: string[] = [];
  const commands: string[] = [];
  let tlsActive = false;

  const attachSession = (initialSock: net.Socket | tls.TLSSocket) => {
    let activeSock: net.Socket | tls.TLSSocket = initialSock;
    let upgraded = opts.mode === 'implicit_tls';
    if (upgraded) tlsActive = true;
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
            sentBodies.push(dataBuf.slice(0, endIdx));
            inData = false;
            dataBuf = '';
            activeSock.write('250 OK\r\n');
          }
          return;
        }
        lineBuf += str;
        while (lineBuf.includes('\r\n')) {
          const idx = lineBuf.indexOf('\r\n');
          const cmd = lineBuf.slice(0, idx);
          lineBuf = lineBuf.slice(idx + 2);
          commands.push(cmd);
          const upper = cmd.toUpperCase();
          if (upper.startsWith('EHLO')) {
            if (opts.mode === 'starttls' && !upgraded) {
              activeSock.write('250-mock.smtp.local\r\n250 STARTTLS\r\n');
            } else {
              activeSock.write('250-mock.smtp.local\r\n250 AUTH PLAIN\r\n');
            }
          } else if (upper === 'STARTTLS' && opts.mode === 'starttls' && !upgraded) {
            activeSock.write('220 Go ahead\r\n');
            activeSock.removeAllListeners('data');
            const tlsSock = new tls.TLSSocket(activeSock as net.Socket, {
              isServer: true,
              key: tlsCert.key,
              cert: tlsCert.cert,
            });
            upgraded = true;
            tlsActive = true;
            activeSock = tlsSock;
            lineBuf = '';
            bindHandlers(tlsSock);
            return;
          } else if (upper.startsWith('AUTH PLAIN')) activeSock.write('235 OK\r\n');
          else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) activeSock.write('250 OK\r\n');
          else if (upper === 'DATA') { inData = true; activeSock.write('354 go\r\n'); }
          else if (upper === 'QUIT') { activeSock.write('221 bye\r\n'); activeSock.end(); }
          else activeSock.write('250 OK\r\n');
        }
      });
    };

    activeSock.write('220 mock.smtp.local ESMTP\r\n');
    bindHandlers(activeSock);
  };

  const server = opts.mode === 'implicit_tls'
    ? tls.createServer({ key: tlsCert.key, cert: tlsCert.cert }, (s) => attachSession(s))
    : net.createServer((s) => attachSession(s));

  return new Promise<{
    port: number;
    sentBodies: string[];
    commands: string[];
    isTlsActive: () => boolean;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo;
      resolve({
        port: addr.port,
        sentBodies,
        commands,
        isTlsActive: () => tlsActive,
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

  it('email enforces STARTTLS before LOGIN/AUTH and reconnects over TLS with backoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-email-tls-'));
    tempDirs.push(dir);
    process.env.IMCODES_CHANNEL_STATE_DIR = dir;

    const store: MockImapStore = { uidNext: 5, uidValidity: 100, messages: new Map(), failNextConnect: false };
    const plainImap = await startMockImapServer(store, { mode: 'no_starttls' });
    const plainSmtp = await startMockSmtpServer({ mode: 'no_starttls' });
    const statuses: ChannelRuntimeStatus[] = [];
    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.EMAIL)!;

    const plainInst = await plugin.start(
      makeBot(CHANNEL_BUILTIN_IDS.EMAIL, {
        imapHost: '127.0.0.1',
        imapPort: String(plainImap.port),
        imapSecure: 'false',
        smtpHost: '127.0.0.1',
        smtpPort: String(plainSmtp.port),
        smtpSecure: 'false',
        rejectUnauthorized: 'false',
        username: 'agent@company.com',
        password: 'pw_secret',
        pollIntervalSec: '0.5',
      }, 'bot_email_no_starttls'),
      { onInbound: async () => {}, onApprovalAction: async () => {}, onStatus: (s) => { statuses.push(s); } },
    );

    try {
      expect(statuses).toContain('error');
      expect(plainImap.commands.some((c) => c.toUpperCase().startsWith('LOGIN'))).toBe(false);
      const smtpTest = await plainInst.testConnection!();
      expect(smtpTest.ok).toBe(false);
      expect(smtpTest.message).toContain('smtp_starttls_required');
      expect(plainSmtp.commands.some((c) => c.toUpperCase().startsWith('AUTH'))).toBe(false);
    } finally {
      await plainInst.stop();
      await plainImap.close();
      await plainSmtp.close();
    }

    // Disconnect + backoff reconnect over implicit TLS
    const tlsStore: MockImapStore = { uidNext: 20, uidValidity: 200, messages: new Map(), failNextConnect: true };
    const tlsImap = await startMockImapServer(tlsStore, { mode: 'implicit_tls' });
    const tlsSmtp = await startMockSmtpServer({ mode: 'implicit_tls' });
    const tlsStatuses: ChannelRuntimeStatus[] = [];
    const tlsInst = await plugin.start(
      makeBot(CHANNEL_BUILTIN_IDS.EMAIL, {
        imapHost: '127.0.0.1',
        imapPort: String(tlsImap.port),
        imapSecure: 'true',
        smtpHost: '127.0.0.1',
        smtpPort: String(tlsSmtp.port),
        smtpSecure: 'true',
        rejectUnauthorized: 'false',
        username: 'agent@company.com',
        password: 'pw_secret',
        pollIntervalSec: '0.5',
      }, 'bot_email_reconnect'),
      { onInbound: async () => {}, onApprovalAction: async () => {}, onStatus: (s) => { tlsStatuses.push(s); } },
    );

    try {
      expect(tlsStatuses).toContain('error');
      await vi.waitFor(() => expect(tlsStatuses).toContain('online'), { timeout: 4000 });
      expect(tlsImap.isTlsActive()).toBe(true);
      expect((await tlsInst.testConnection!()).ok).toBe(true);
      expect(tlsSmtp.isTlsActive()).toBe(true);
    } finally {
      await tlsInst.stop();
      await tlsImap.close();
      await tlsSmtp.close();
    }
  });

  it('email STARTTLS isolates per-thread References, handles missing UIDNEXT, restart, UIDVALIDITY reset & mailbox switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-email-test-'));
    tempDirs.push(dir);
    process.env.IMCODES_CHANNEL_STATE_DIR = dir;

    const localFile = join(dir, 'summary.txt');
    writeFileSync(localFile, 'summary payload', 'utf8');

    // Missing UIDNEXT on initial poll -> must fall back to UID SEARCH ALL max UID (10), NOT replay UID 10!
    const store: MockImapStore = {
      uidNext: null,
      uidValidity: 777,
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

    const imap = await startMockImapServer(store, { mode: 'starttls' });
    const smtp = await startMockSmtpServer({ mode: 'starttls' });
    const inbound: ChannelInboundEvent[] = [];
    const approvals: ChannelApprovalAction[] = [];
    const statuses: ChannelRuntimeStatus[] = [];

    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.EMAIL)!;
    const baseCfg = {
      imapHost: '127.0.0.1',
      imapPort: String(imap.port),
      imapSecure: 'false',
      smtpHost: '127.0.0.1',
      smtpPort: String(smtp.port),
      smtpSecure: 'false',
      rejectUnauthorized: 'false',
      username: 'agent@company.com',
      password: 'pw_secret',
      pollIntervalSec: '0.5',
      subjectPrefix: '[IM.codes]',
      allowedSenders: 'alice@company.com',
    };
    const inst = await plugin.start(
      makeBot(CHANNEL_BUILTIN_IDS.EMAIL, baseCfg),
      {
        onInbound: async (ev) => { inbound.push(ev); },
        onApprovalAction: async (act) => { approvals.push(act); },
        onStatus: (s) => { statuses.push(s); },
      },
    );

    try {
      expect(statuses).toContain('online');
      expect(imap.isTlsActive()).toBe(true);
      expect(inbound).toHaveLength(0);

      // Interleaved threads from the SAME sender: self (11), Thread A (12), Thread B (13), Approval (14)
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
        subject: '[IM.codes] Thread A',
        text: 'Check build A',
        messageId: '<thread-a@company.com>',
        attachments: [{ name: 'log.txt', mimeType: 'text/plain', contentBase64: Buffer.from('ok').toString('base64') }],
      }));
      store.messages.set(13, buildMimeEmail({
        from: 'Alice <alice@company.com>',
        to: 'agent@company.com',
        subject: '[IM.codes] Thread B',
        text: 'Check build B',
        messageId: '<thread-b@company.com>',
      }));
      store.messages.set(14, buildMimeEmail({
        from: 'alice@company.com',
        to: 'agent@company.com',
        subject: `Re: ${formatEmailApprovalSubject('[IM.codes] 审批', 'tok_email_42')}`,
        text: '1\r\n\r\n> original message quoted',
        messageId: '<in-14@company.com>',
        inReplyTo: '<ask-1@company.com>',
      }));
      store.uidNext = 15;

      await vi.waitFor(() => {
        expect(inbound).toHaveLength(2);
        expect(approvals).toHaveLength(1);
      }, { timeout: 5000 });

      expect(inbound[0]!.attachments?.[0]?.name).toBe('log.txt');
      expect(approvals[0]!.token).toBe('tok_email_42');
      expect(approvals[0]!.optionIndex).toBe(0);

      // Reply to Thread A AFTER Thread B arrived -> References MUST NOT contain <thread-b@company.com>!
      const sent = await inst.sendOutbound({
        pluginId: 'email',
        botId: 'bot_email_test',
        channelId: 'alice@company.com',
        text: 'Thread A reply',
        replyToId: '<thread-a@company.com>',
        threadId: '<thread-a@company.com>',
        attachments: [{ name: 'summary.txt', localPath: localFile, mimeType: 'text/plain' }],
      });
      expect(sent.ok).toBe(true);
      expect(smtp.isTlsActive()).toBe(true);
      const parsedOut = parseMimeEmail(smtp.sentBodies[0]!);
      expect(parsedOut.inReplyTo).toBe('<thread-a@company.com>');
      expect(parsedOut.references).toEqual(['<thread-a@company.com>']);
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

      // Restart with same mailbox & UIDVALIDITY -> picks up ONLY new UID 15
      await inst.stop();
      store.messages.set(15, buildMimeEmail({
        from: 'alice@company.com',
        to: 'agent@company.com',
        subject: '[IM.codes] After restart',
        text: 'msg 15',
        messageId: '<msg-15@company.com>',
      }));
      store.uidNext = 16;
      const restarted = await plugin.start(
        makeBot(CHANNEL_BUILTIN_IDS.EMAIL, baseCfg),
        { onInbound: async (ev) => { inbound.push(ev); }, onApprovalAction: async () => {}, onStatus: () => {} },
      );
      await vi.waitFor(() => expect(inbound).toHaveLength(3), { timeout: 3000 });
      expect(inbound[2]!.text).toBe('msg 15');
      await restarted.stop();

      // UIDVALIDITY change -> re-seeds high-water mark, does NOT replay historical unread UID 50
      store.uidValidity = 888;
      store.messages.set(50, buildMimeEmail({
        from: 'alice@company.com',
        to: 'agent@company.com',
        subject: '[IM.codes] Unseen after uidvalidity reset',
        text: 'should not replay',
        messageId: '<reset-50@company.com>',
      }));
      store.uidNext = 51;
      const resetInst = await plugin.start(
        makeBot(CHANNEL_BUILTIN_IDS.EMAIL, baseCfg),
        { onInbound: async (ev) => { inbound.push(ev); }, onApprovalAction: async () => {}, onStatus: () => {} },
      );
      expect(inbound).toHaveLength(3);
      await resetInst.stop();

      // Switching mailbox username -> re-seeds high-water mark, does NOT replay UID 60
      store.messages.set(60, buildMimeEmail({
        from: 'alice@company.com',
        to: 'other@company.com',
        subject: '[IM.codes] Other account history',
        text: 'should not replay',
        messageId: '<switch-60@company.com>',
      }));
      store.uidNext = 61;
      const switchedInst = await plugin.start(
        makeBot(CHANNEL_BUILTIN_IDS.EMAIL, { ...baseCfg, username: 'other@company.com' }),
        { onInbound: async (ev) => { inbound.push(ev); }, onApprovalAction: async () => {}, onStatus: () => {} },
      );
      expect(inbound).toHaveLength(3);
      await switchedInst.stop();
    } finally {
      await imap.close();
      await smtp.close();
    }
  });

  it('mattermost long_conn authenticates via WS, filters self, handles root_id replies, uploads files & signs approvals', async () => {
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
      { gatewayUrl: `ws://127.0.0.1:${addr.port}`, serverUrl: 'https://imcodes.example.com', fetchImpl: fetchMock as unknown as typeof fetch },
    );

    try {
      await vi.waitFor(() => expect(statuses).toContain('online'), { timeout: 3000 });
      expect(authPayloads[0]).toMatchObject({ action: 'authentication_challenge', data: { token: 'mm_secret_tok' } });

      clientSocket!.send(JSON.stringify({
        event: 'posted',
        data: { post: JSON.stringify({ id: 'p_self', channel_id: 'ch_1', user_id: 'mm_bot_id', message: 'ignore me' }) },
      }));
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

      const cardRes = await inst.sendApprovalCard!({
        token: 'tok_mm_daemon',
        pluginId: 'mattermost',
        botId: 'bot_mattermost_test',
        channelId: 'ch_1',
        question: 'Proceed?',
        options: ['Go', 'Stop'],
        recommendedIndex: 0,
        expiresAt: Date.now() + 60_000,
      });
      expect(cardRes.ok).toBe(true);
      const postCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/api/v4/posts'));
      const cardBody = JSON.parse(String(postCalls[postCalls.length - 1]![1]?.body));
      const actionCtx = cardBody.props.attachments[0].actions[0].integration.context;
      expect(await verifyMattermostApprovalContext({
        secret: 'mm_secret_tok',
        botId: 'bot_mattermost_test',
        channelId: 'ch_1',
        token: actionCtx.imcodesApprovalToken,
        optionIndex: actionCtx.optionIndex,
        signature: actionCtx.imcodesApprovalSig,
      })).toBe(true);
    } finally {
      await inst.stop();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('matrix long_conn seeds next_batch, preserves m.thread across text/media/approval, and omits thread on ordinary replies', async () => {
    let syncCount = 0;
    const syncUrls: string[] = [];
    const sentPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      if (url.includes('/account/whoami')) {
        return new Response(JSON.stringify({ user_id: '@bot:matrix.local' }), { status: 200 });
      }
      if (url.includes('/_matrix/client/v3/sync')) {
        syncUrls.push(url);
        syncCount += 1;
        if (syncCount === 1) {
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
                        event_id: '$thread_child',
                        sender: '@alice:matrix.local',
                        content: {
                          msgtype: 'm.file',
                          body: 'spec.pdf',
                          url: 'mxc://matrix.local/media123',
                          info: { mimetype: 'application/pdf', size: 1234 },
                          'm.relates_to': { rel_type: 'm.thread', event_id: '$thread_root' },
                        },
                      },
                      {
                        type: 'm.room.message',
                        event_id: '$plain_reply',
                        sender: '@alice:matrix.local',
                        content: {
                          msgtype: 'm.text',
                          body: 'ordinary reply',
                          'm.relates_to': { 'm.in_reply_to': { event_id: '$other_ev' } },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }), { status: 200 });
        }
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        });
      }
      if (url.includes('/_matrix/media/v3/upload')) {
        return new Response(JSON.stringify({ content_uri: 'mxc://matrix.local/up999' }), { status: 200 });
      }
      if (url.includes('/send/m.room.message/')) {
        sentPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ event_id: `$sent_${sentPayloads.length}` }), { status: 200 });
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
      await vi.waitFor(() => expect(inbound).toHaveLength(2), { timeout: 3000 });
      expect(syncUrls[0]).toContain('timeout=0');
      expect(syncUrls[0]).not.toContain('since=');
      expect(syncUrls[1]).toContain('since=batch_1');

      expect(inbound[0]!.threadId).toBe('$thread_root');
      expect(inbound[0]!.replyToId).toBe('$thread_child');
      expect(inbound[0]!.attachments?.[0]?.authHeader).toBe('Bearer mx_secret_tok');
      // Ordinary reply MUST NOT fabricate a threadId
      expect(inbound[1]!.threadId).toBeUndefined();
      expect(inbound[1]!.replyToId).toBe('$plain_reply');

      // 1) Thread reply with text + attachment -> BOTH preserve m.thread root & parent
      const sentThread = await inst.sendOutbound({
        pluginId: 'matrix',
        botId: 'bot_matrix_test',
        channelId: '!r1:matrix.local',
        text: 'Reply **ok**',
        markdown: 'Reply **ok**',
        threadId: '$thread_root',
        replyToId: '$thread_child',
        attachments: [{ name: 'out.txt', mimeType: 'text/plain', contentBase64: Buffer.from('ok').toString('base64') }],
      });
      expect(sentThread.ok).toBe(true);
      expect(sentPayloads[0]!['m.relates_to']).toEqual({
        rel_type: 'm.thread',
        event_id: '$thread_root',
        is_falling_back: false,
        'm.in_reply_to': { event_id: '$thread_child' },
      });
      expect(sentPayloads[1]!['m.relates_to']).toEqual({
        rel_type: 'm.thread',
        event_id: '$thread_root',
        is_falling_back: false,
        'm.in_reply_to': { event_id: '$thread_child' },
      });

      // 2) Approval card inside thread preserves m.thread root
      await inst.sendApprovalCard!({
        token: 'tok_mx_d',
        pluginId: 'matrix',
        botId: 'bot_matrix_test',
        channelId: '!r1:matrix.local',
        threadId: '$thread_root',
        question: 'Confirm?',
        options: ['Yes', 'No'],
        recommendedIndex: 0,
        expiresAt: Date.now() + 60_000,
      });
      expect(sentPayloads[2]!['m.relates_to']).toEqual({
        rel_type: 'm.thread',
        event_id: '$thread_root',
        is_falling_back: true,
        'm.in_reply_to': { event_id: '$thread_root' },
      });

      // 3) Ordinary reply omits rel_type: m.thread
      await inst.sendOutbound({
        pluginId: 'matrix',
        botId: 'bot_matrix_test',
        channelId: '!r1:matrix.local',
        text: 'normal reply',
        replyToId: '$plain_reply',
      });
      expect(sentPayloads[3]!['m.relates_to']).toEqual({
        'm.in_reply_to': { event_id: '$plain_reply' },
      });
    } finally {
      await inst.stop();
    }
  });
});
