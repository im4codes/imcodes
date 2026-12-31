import * as net from 'node:net';
import * as tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import {
  buildMimeEmail,
  extractEmailAddress,
  sanitizeEmailHeaderValue,
  type OutboundEmailAttachment,
} from '../../../../shared/email-mime.js';

export interface ServerSmtpOptions {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
}

export interface ServerSmtpSendInput extends ServerSmtpOptions {
  from: string;
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: OutboundEmailAttachment[];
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
    sock.setTimeout(timeoutMs, () => onErr(new Error(`smtp_timeout:${host}:${port}`)));
    sock.once('error', onErr);
    sock.once(secure ? 'secureConnect' : 'connect', () => {
      sock.removeListener('error', onErr);
      resolve(sock);
    });
  });
}

function upgradeToTls(socket: net.Socket, host: string, rejectUnauthorized: boolean, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized });
    const onErr = (err: Error) => {
      tlsSock.destroy();
      reject(err);
    };
    tlsSock.setTimeout(timeoutMs, () => onErr(new Error('smtp_starttls_timeout')));
    tlsSock.once('error', onErr);
    tlsSock.once('secureConnect', () => {
      tlsSock.removeListener('error', onErr);
      resolve(tlsSock);
    });
  });
}

class SmtpLineReader {
  private buf: Buffer = Buffer.alloc(0);
  private waiters: Array<() => void> = [];
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.attach(socket);
  }

  attach(sock: net.Socket | tls.TLSSocket): void {
    sock.on('data', (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'binary') : chunk;
      this.buf = this.buf.length === 0 ? b : Buffer.concat([this.buf, b]);
      const ws = this.waiters;
      this.waiters = [];
      for (const w of ws) w();
    });
    sock.on('error', (err: Error) => {
      this.closedError = err;
      const ws = this.waiters;
      this.waiters = [];
      for (const w of ws) w();
    });
    sock.on('close', () => {
      if (!this.closedError) this.closedError = new Error('smtp_connection_closed');
      const ws = this.waiters;
      this.waiters = [];
      for (const w of ws) w();
    });
  }

  replaceSocket(next: tls.TLSSocket): void {
    this.buf = Buffer.alloc(0);
    this.attach(next);
  }

  async readResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      const lf = this.buf.indexOf(0x0a);
      if (lf === -1) {
        if (this.closedError) throw this.closedError;
        await new Promise<void>((r) => this.waiters.push(r));
        continue;
      }
      const line = this.buf.subarray(0, lf).toString('utf8').replace(/\r$/, '');
      this.buf = this.buf.subarray(lf + 1);
      lines.push(line);
      const m = line.match(/^(\d{3})([ -])/);
      if (m && m[2] === ' ') return { code: Number(m[1]), lines };
    }
  }
}

function writeRaw(sock: net.Socket | tls.TLSSocket, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sock.write(data, 'utf8', (err) => (err ? reject(err) : resolve()));
  });
}

function dotStuff(raw: string): string {
  return raw.replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
}

export async function serverSendSmtp(input: ServerSmtpSendInput): Promise<{ messageId: string }> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const rejectUnauthorized = input.rejectUnauthorized ?? true;
  let sock = await connectSocket(input.host, input.port, input.secure, rejectUnauthorized, timeoutMs);
  const reader = new SmtpLineReader(sock);
  const messageId = `<imcodes-${randomUUID()}@${extractEmailAddress(input.from).address.split('@')[1] || 'imcodes.local'}>`;

  const expect = async (codes: readonly number[], step: string) => {
    const resp = await reader.readResponse();
    if (!codes.includes(resp.code)) throw new Error(`smtp_${step}_${resp.code}`);
    return resp;
  };

  try {
    await expect([220], 'greeting');
    await writeRaw(sock, 'EHLO imcodes.local\r\n');
    let ehlo = await expect([250], 'ehlo');

    if (!input.secure) {
      if (!ehlo.lines.some((l) => /\bSTARTTLS\b/i.test(l))) {
        throw new Error('smtp_starttls_required');
      }
      await writeRaw(sock, 'STARTTLS\r\n');
      await expect([220], 'starttls');
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('close');
      const upgraded = await upgradeToTls(sock, input.host, rejectUnauthorized, timeoutMs);
      sock = upgraded;
      reader.replaceSocket(upgraded);
      await writeRaw(sock, 'EHLO imcodes.local\r\n');
      ehlo = await expect([250], 'ehlo_tls');
    }

    if (input.username || input.password) {
      const caps = ehlo.lines.join(' ').toUpperCase();
      if (caps.includes('PLAIN') || !caps.includes('LOGIN')) {
        const token = Buffer.from(`\0${input.username}\0${input.password}`, 'utf8').toString('base64');
        await writeRaw(sock, `AUTH PLAIN ${token}\r\n`);
        await expect([235], 'auth_plain');
      } else {
        await writeRaw(sock, 'AUTH LOGIN\r\n');
        await expect([334], 'auth_login_user');
        await writeRaw(sock, `${Buffer.from(input.username, 'utf8').toString('base64')}\r\n`);
        await expect([334], 'auth_login_pass');
        await writeRaw(sock, `${Buffer.from(input.password, 'utf8').toString('base64')}\r\n`);
        await expect([235], 'auth_login');
      }
    }

    const fromAddr = sanitizeEmailHeaderValue(extractEmailAddress(input.from).address);
    const toAddr = sanitizeEmailHeaderValue(extractEmailAddress(input.to).address);
    await writeRaw(sock, `MAIL FROM:<${fromAddr}>\r\n`);
    await expect([250], 'mail_from');
    await writeRaw(sock, `RCPT TO:<${toAddr}>\r\n`);
    await expect([250, 251], 'rcpt_to');
    await writeRaw(sock, 'DATA\r\n');
    await expect([354], 'data');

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
    await writeRaw(sock, `${dotStuff(mime)}\r\n.\r\n`);
    await expect([250], 'body');
    await writeRaw(sock, 'QUIT\r\n').catch(() => {});
    return { messageId };
  } finally {
    sock.destroy();
  }
}

export async function serverTestSmtp(input: ServerSmtpOptions): Promise<void> {
  const timeoutMs = input.timeoutMs ?? 10_000;
  const rejectUnauthorized = input.rejectUnauthorized ?? true;
  let sock = await connectSocket(input.host, input.port, input.secure, rejectUnauthorized, timeoutMs);
  const reader = new SmtpLineReader(sock);
  try {
    const greet = await reader.readResponse();
    if (greet.code !== 220) throw new Error(`smtp_greeting_${greet.code}`);
    await writeRaw(sock, 'EHLO imcodes.local\r\n');
    let ehlo = await reader.readResponse();
    if (ehlo.code !== 250) throw new Error(`smtp_ehlo_${ehlo.code}`);
    if (!input.secure) {
      if (!ehlo.lines.some((l) => /\bSTARTTLS\b/i.test(l))) {
        throw new Error('smtp_starttls_required');
      }
      await writeRaw(sock, 'STARTTLS\r\n');
      const st = await reader.readResponse();
      if (st.code !== 220) throw new Error(`smtp_starttls_${st.code}`);
      sock.removeAllListeners('data');
      sock.removeAllListeners('error');
      sock.removeAllListeners('close');
      const upgraded = await upgradeToTls(sock, input.host, rejectUnauthorized, timeoutMs);
      sock = upgraded;
      reader.replaceSocket(upgraded);
      await writeRaw(sock, 'EHLO imcodes.local\r\n');
      ehlo = await reader.readResponse();
      if (ehlo.code !== 250) throw new Error(`smtp_ehlo_tls_${ehlo.code}`);
    }
    if (input.username || input.password) {
      const token = Buffer.from(`\0${input.username}\0${input.password}`, 'utf8').toString('base64');
      await writeRaw(sock, `AUTH PLAIN ${token}\r\n`);
      const auth = await reader.readResponse();
      if (auth.code !== 235) throw new Error(`smtp_auth_${auth.code}`);
    }
    await writeRaw(sock, 'QUIT\r\n').catch(() => {});
  } finally {
    sock.destroy();
  }
}
