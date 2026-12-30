import * as net from 'node:net';
import * as tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import {
  buildMimeEmail,
  extractEmailAddress,
  sanitizeEmailHeaderValue,
  type OutboundEmailAttachment,
} from '../../../../shared/email-mime.js';

export interface EmailConnectionOptions {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

export interface SmtpSendInput extends EmailConnectionOptions {
  from: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: OutboundEmailAttachment[];
}

export function sanitizeEmailError(err: unknown, secrets: readonly string[] = []): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'email_error');
  for (const s of secrets) {
    if (s && s.length >= 4 && msg.includes(s)) {
      msg = msg.split(s).join('[redacted]');
    }
  }
  return msg.slice(0, 300);
}

function connectSocket(
  host: string,
  port: number,
  secure: boolean,
  rejectUnauthorized: boolean,
  timeoutMs: number,
): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const onErr = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    const sock = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized })
      : net.connect({ host, port });
    sock.setTimeout(timeoutMs, () => onErr(new Error(`email_socket_timeout:${host}:${port}`)));
    sock.once('error', onErr);
    sock.once(secure ? 'secureConnect' : 'connect', () => {
      sock.removeListener('error', onErr);
      resolve(sock);
    });
  });
}

function upgradeToTls(
  socket: net.Socket,
  host: string,
  rejectUnauthorized: boolean,
  timeoutMs: number,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized });
    const onErr = (err: Error) => {
      tlsSock.destroy();
      reject(err);
    };
    tlsSock.setTimeout(timeoutMs, () => onErr(new Error('email_starttls_timeout')));
    tlsSock.once('error', onErr);
    tlsSock.once('secureConnect', () => {
      tlsSock.removeListener('error', onErr);
      resolve(tlsSock);
    });
  });
}

class BufferedSocketReader {
  private buf: Buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private closedError: Error | null = null;

  constructor(private socket: net.Socket | tls.TLSSocket) {
    this.attach(socket);
  }

  private attach(sock: net.Socket | tls.TLSSocket): void {
    this.socket = sock;
    sock.on('data', (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
      this.buf = this.buf.length === 0 ? b : Buffer.concat([this.buf, b]);
      this.flush();
    });
    sock.on('error', (err: Error) => {
      this.closedError = err;
      this.flush();
    });
    sock.on('close', () => {
      if (!this.closedError) this.closedError = new Error('email_connection_closed');
      this.flush();
    });
  }

  replaceSocket(next: tls.TLSSocket): void {
    this.buf = Buffer.alloc(0);
    this.attach(next);
  }

  private flush(): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const w of pending) w();
  }

  private waitForData(): Promise<void> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push(() => {
        if (this.closedError && this.buf.length === 0) reject(this.closedError);
        else resolve();
      });
    });
  }

  async readLine(): Promise<string> {
    while (true) {
      const lfIdx = this.buf.indexOf(0x0a);
      if (lfIdx !== -1) {
        const lineBuf = this.buf.subarray(0, lfIdx);
        this.buf = this.buf.subarray(lfIdx + 1);
        return lineBuf.toString('utf8').replace(/\r$/, '');
      }
      if (this.closedError) throw this.closedError;
      await this.waitForData();
    }
  }

  async readExactBytes(count: number): Promise<Buffer> {
    while (this.buf.length < count) {
      if (this.closedError) throw this.closedError;
      await this.waitForData();
    }
    const out = this.buf.subarray(0, count);
    this.buf = this.buf.subarray(count);
    return out;
  }

  async readSmtpResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      const match = line.match(/^(\d{3})([ -])/);
      if (match && match[2] === ' ') {
        return { code: Number(match[1]), lines };
      }
    }
  }
}

function writeRaw(socket: net.Socket | tls.TLSSocket, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(data, 'utf8', (err) => (err ? reject(err) : resolve()));
  });
}

function dotStuffSmtpBody(raw: string): string {
  return raw
    .replace(/\r?\n/g, '\r\n')
    .replace(/(^|\r\n)\./g, '$1..');
}

export async function sendSmtpEmail(input: SmtpSendInput): Promise<{ messageId: string }> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const rejectUnauthorized = input.rejectUnauthorized ?? true;
  let sock = await connectSocket(input.host, input.port, input.secure, rejectUnauthorized, timeoutMs);
  const reader = new BufferedSocketReader(sock);
  const messageId = `<imcodes-${randomUUID()}@${extractEmailAddress(input.from).address.split('@')[1] || 'imcodes.local'}>`;

  const expectCode = async (allowed: readonly number[], label: string) => {
    const resp = await reader.readSmtpResponse();
    if (!allowed.includes(resp.code)) {
      throw new Error(`smtp_${label}_${resp.code}`);
    }
    return resp;
  };

  try {
    await expectCode([220], 'greeting');
    await writeRaw(sock, 'EHLO imcodes.local\r\n');
    let ehlo = await expectCode([250], 'ehlo');

    if (!input.secure) {
      if (!ehlo.lines.some((l) => /\bSTARTTLS\b/i.test(l))) {
        throw new Error('smtp_starttls_required');
      }
      await writeRaw(sock, 'STARTTLS\r\n');
      await expectCode([220], 'starttls');
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('close');
      const upgraded = await upgradeToTls(sock, input.host, rejectUnauthorized, timeoutMs);
      sock = upgraded;
      reader.replaceSocket(upgraded);
      await writeRaw(sock, 'EHLO imcodes.local\r\n');
      ehlo = await expectCode([250], 'ehlo_tls');
    }

    if (input.username || input.password) {
      const authLines = ehlo.lines.join(' ').toUpperCase();
      if (authLines.includes('PLAIN') || !authLines.includes('LOGIN')) {
        const plainToken = Buffer.from(`\0${input.username}\0${input.password}`, 'utf8').toString('base64');
        await writeRaw(sock, `AUTH PLAIN ${plainToken}\r\n`);
        await expectCode([235], 'auth_plain');
      } else {
        await writeRaw(sock, 'AUTH LOGIN\r\n');
        await expectCode([334], 'auth_login_user');
        await writeRaw(sock, `${Buffer.from(input.username, 'utf8').toString('base64')}\r\n`);
        await expectCode([334], 'auth_login_pass');
        await writeRaw(sock, `${Buffer.from(input.password, 'utf8').toString('base64')}\r\n`);
        await expectCode([235], 'auth_login');
      }
    }

    const fromAddr = sanitizeEmailHeaderValue(extractEmailAddress(input.from).address);
    const toAddr = sanitizeEmailHeaderValue(extractEmailAddress(input.to).address);
    await writeRaw(sock, `MAIL FROM:<${fromAddr}>\r\n`);
    await expectCode([250], 'mail_from');
    await writeRaw(sock, `RCPT TO:<${toAddr}>\r\n`);
    await expectCode([250, 251], 'rcpt_to');
    await writeRaw(sock, 'DATA\r\n');
    await expectCode([354], 'data');

    const mime = buildMimeEmail({
      from: input.from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      messageId,
      inReplyTo: input.inReplyTo,
      references: input.references,
      attachments: input.attachments,
    });
    await writeRaw(sock, `${dotStuffSmtpBody(mime)}\r\n.\r\n`);
    await expectCode([250], 'body');
    await writeRaw(sock, 'QUIT\r\n').catch(() => {});
    return { messageId };
  } finally {
    sock.destroy();
  }
}

export async function testSmtpConnection(input: EmailConnectionOptions): Promise<void> {
  const timeoutMs = input.timeoutMs ?? 10_000;
  const rejectUnauthorized = input.rejectUnauthorized ?? true;
  let sock = await connectSocket(input.host, input.port, input.secure, rejectUnauthorized, timeoutMs);
  const reader = new BufferedSocketReader(sock);
  try {
    const greet = await reader.readSmtpResponse();
    if (greet.code !== 220) throw new Error(`smtp_greeting_${greet.code}`);
    await writeRaw(sock, 'EHLO imcodes.local\r\n');
    let ehlo = await reader.readSmtpResponse();
    if (ehlo.code !== 250) throw new Error(`smtp_ehlo_${ehlo.code}`);
    if (!input.secure) {
      if (!ehlo.lines.some((l) => /\bSTARTTLS\b/i.test(l))) {
        throw new Error('smtp_starttls_required');
      }
      await writeRaw(sock, 'STARTTLS\r\n');
      const st = await reader.readSmtpResponse();
      if (st.code !== 220) throw new Error(`smtp_starttls_${st.code}`);
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('close');
      const upgraded = await upgradeToTls(sock, input.host, rejectUnauthorized, timeoutMs);
      sock = upgraded;
      reader.replaceSocket(upgraded);
      await writeRaw(sock, 'EHLO imcodes.local\r\n');
      ehlo = await reader.readSmtpResponse();
      if (ehlo.code !== 250) throw new Error(`smtp_ehlo_tls_${ehlo.code}`);
    }
    if (input.username || input.password) {
      const plainToken = Buffer.from(`\0${input.username}\0${input.password}`, 'utf8').toString('base64');
      await writeRaw(sock, `AUTH PLAIN ${plainToken}\r\n`);
      const auth = await reader.readSmtpResponse();
      if (auth.code !== 235) throw new Error(`smtp_auth_${auth.code}`);
    }
    await writeRaw(sock, 'QUIT\r\n').catch(() => {});
  } finally {
    sock.destroy();
  }
}

function imapQuote(val: string): string {
  const safe = val.replace(/[\r\n\0]/g, '');
  return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export class ImapClient {
  private sock: net.Socket | tls.TLSSocket | null = null;
  private reader: BufferedSocketReader | null = null;
  private tagCounter = 0;

  constructor(private readonly opts: EmailConnectionOptions) {}

  async connect(): Promise<void> {
    const timeoutMs = this.opts.timeoutMs ?? 15_000;
    const rejectUnauthorized = this.opts.rejectUnauthorized ?? true;
    const sock = await connectSocket(this.opts.host, this.opts.port, this.opts.secure, rejectUnauthorized, timeoutMs);
    this.sock = sock;
    this.reader = new BufferedSocketReader(sock);
    const greet = await this.reader.readLine();
    if (!/^\*\s+(?:OK|PREAUTH)/i.test(greet)) {
      throw new Error(`imap_greeting_failed`);
    }

    if (!this.opts.secure) {
      const cap = await this.command('CAPABILITY');
      if (!cap.lines.some((l) => /\bSTARTTLS\b/i.test(l))) {
        this.sock.destroy();
        this.sock = null;
        this.reader = null;
        throw new Error('imap_starttls_required');
      }
      await this.command('STARTTLS');
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('close');
      const upgraded = await upgradeToTls(sock, this.opts.host, rejectUnauthorized, timeoutMs);
      this.sock = upgraded;
      this.reader.replaceSocket(upgraded);
    }
  }

  private async command(cmd: string): Promise<{ status: string; lines: string[]; literals: Buffer[] }> {
    if (!this.sock || !this.reader) throw new Error('imap_not_connected');
    this.tagCounter += 1;
    const tag = `A${this.tagCounter}`;
    await writeRaw(this.sock, `${tag} ${cmd}\r\n`);
    const lines: string[] = [];
    const literals: Buffer[] = [];
    while (true) {
      const line = await this.reader.readLine();
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        if (!/^OK\b/i.test(rest)) {
          const code = rest.split(' ')[0] || 'ERR';
          throw new Error(`imap_${cmd.split(' ')[0]?.toLowerCase()}_${code.toLowerCase()}`);
        }
        return { status: rest, lines, literals };
      }
      lines.push(line);
      const litMatch = line.match(/\{(\d+)\}$/);
      if (litMatch) {
        const size = Number(litMatch[1]);
        if (Number.isFinite(size) && size > 0 && size <= 16 * 1024 * 1024) {
          literals.push(await this.reader.readExactBytes(size));
          // Read trailing line fragment after literal (usually `)` closing FETCH response).
          const tail = await this.reader.readLine();
          if (tail) lines.push(tail);
        }
      }
    }
  }

  async login(): Promise<void> {
    await this.command(`LOGIN ${imapQuote(this.opts.username)} ${imapQuote(this.opts.password)}`);
  }

  async selectInbox(): Promise<{ uidNext: number | null; uidValidity: number | null }> {
    const res = await this.command('SELECT INBOX');
    let uidNext: number | null = null;
    let uidValidity: number | null = null;
    for (const line of res.lines) {
      const nextMatch = line.match(/\[UIDNEXT\s+(\d+)\]/i);
      if (nextMatch) {
        const parsed = Number(nextMatch[1]);
        if (Number.isInteger(parsed) && parsed >= 1) uidNext = parsed;
      }
      const valMatch = line.match(/\[UIDVALIDITY\s+(\d+)\]/i);
      if (valMatch) {
        const parsed = Number(valMatch[1]);
        if (Number.isInteger(parsed) && parsed >= 1) uidValidity = parsed;
      }
    }
    return { uidNext, uidValidity };
  }

  async searchMaxUid(): Promise<number> {
    const res = await this.command('UID SEARCH ALL');
    let maxUid = 0;
    for (const line of res.lines) {
      const m = line.match(/^\*\s+SEARCH(?:\s+(.*))?$/i);
      if (m && m[1]) {
        for (const token of m[1].trim().split(/\s+/)) {
          const n = Number(token);
          if (Number.isInteger(n) && n > maxUid) maxUid = n;
        }
      }
    }
    return maxUid;
  }

  async searchNewUnseenSinceUid(lastUid: number): Promise<number[]> {
    const startUid = Math.max(1, lastUid + 1);
    const res = await this.command(`UID SEARCH UID ${startUid}:* UNSEEN`);
    const uids: number[] = [];
    for (const line of res.lines) {
      const m = line.match(/^\*\s+SEARCH(?:\s+(.*))?$/i);
      if (m && m[1]) {
        for (const token of m[1].trim().split(/\s+/)) {
          const n = Number(token);
          if (Number.isInteger(n) && n >= startUid) uids.push(n);
        }
      }
    }
    return [...new Set(uids)].sort((a, b) => a - b);
  }

  async fetchRawMessage(uid: number): Promise<string | null> {
    const res = await this.command(`UID FETCH ${uid} (BODY.PEEK[])`);
    if (res.literals.length > 0) {
      return res.literals[0]!.toString('utf8');
    }
    return null;
  }

  async markSeen(uid: number): Promise<void> {
    await this.command(`UID STORE ${uid} +FLAGS.SILENT (\\Seen)`).catch(() => {});
  }

  async logout(): Promise<void> {
    try {
      await this.command('LOGOUT');
    } catch { /* ignore */ }
    this.sock?.destroy();
    this.sock = null;
    this.reader = null;
  }
}
