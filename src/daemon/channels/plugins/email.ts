import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { imcodesStateDir } from '../../../util/imcodes-state-dir.js';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_RUNTIME_STATUSES,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  parseChannelCommand,
  parseChannelNumericReply,
  type ChannelApprovalCard,
  type ChannelAttachment,
  type ChannelOutboundMessage,
  type DaemonChannelBotRecord,
} from '../../../../shared/channel-plugins.js';
import {
  extractEmailAddress,
  extractEmailApprovalToken,
  formatEmailApprovalSubject,
  parseMimeEmail,
  stripQuotedEmailReply,
  type OutboundEmailAttachment,
} from '../../../../shared/email-mime.js';
import type {
  DaemonChannelInstance,
  DaemonChannelPlugin,
  DaemonChannelPluginDeps,
  DaemonChannelRuntimeCallbacks,
  DaemonChannelSendResult,
} from '../types.js';
import { prepareChannelAttachments } from '../upload-helper.js';
import {
  ImapClient,
  sanitizeEmailError,
  sendSmtpEmail,
  testSmtpConnection,
} from './email-proto.js';

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (!raw || !raw.trim()) return defaultValue;
  const v = raw.trim().toLowerCase();
  if (v === 'false' || v === '0' || v === 'no') return false;
  if (v === 'true' || v === '1' || v === 'yes') return true;
  return defaultValue;
}

function parsePort(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function parseSenderAllowlist(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[,\s;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

interface EmailCursorState {
  mailboxKey: string;
  uidValidity: number | null;
  lastUid: number;
  updatedAt: number;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries = 500): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function buildMailboxKey(host: string, port: number, username: string): string {
  return `${host.toLowerCase()}:${port}:${username.toLowerCase()}`;
}

function readCursorFile(cursorPath: string): EmailCursorState | null {
  try {
    if (!existsSync(cursorPath)) return null;
    const parsed = JSON.parse(readFileSync(cursorPath, 'utf8')) as Partial<EmailCursorState>;
    if (typeof parsed.lastUid !== 'number' || !Number.isInteger(parsed.lastUid) || parsed.lastUid < 0) {
      return null;
    }
    const mailboxKey = typeof parsed.mailboxKey === 'string' ? parsed.mailboxKey : '';
    const uidValidity = typeof parsed.uidValidity === 'number' && Number.isInteger(parsed.uidValidity) && parsed.uidValidity >= 1
      ? parsed.uidValidity
      : null;
    return {
      mailboxKey,
      uidValidity,
      lastUid: parsed.lastUid,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeCursorFile(cursorPath: string, state: Omit<EmailCursorState, 'updatedAt'>): void {
  try {
    mkdirSync(join(cursorPath, '..'), { recursive: true });
    writeFileSync(cursorPath, JSON.stringify({ ...state, updatedAt: Date.now() }), 'utf8');
  } catch { /* non-fatal */ }
}

function parseApprovalOptionFromReply(replyText: string): number | null {
  const firstLine = replyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0) ?? '';
  if (!firstLine) return null;
  const direct = parseChannelNumericReply(firstLine, 20);
  if (direct !== null) return direct;
  const leadingNum = firstLine.match(/^(\d{1,2})\s*(?:[.)、:：]|$)/);
  if (leadingNum) {
    const n = Number(leadingNum[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 20) return n - 1;
  }
  return null;
}

function buildReplySubject(subjectPrefix: string | undefined, text: string, threadId?: string): string {
  const prefix = (subjectPrefix ?? '').trim() || '[IM.codes]';
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? 'Notification';
  const summary = firstLine.slice(0, 64);
  return threadId ? `Re: ${prefix} ${summary}` : `${prefix} ${summary}`;
}

export const emailLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.EMAIL,
  maxMessageLength: 32_000,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const c = bot.config;
    const imapHost = (c.imapHost ?? '').trim();
    const imapSecure = parseBool(c.imapSecure, true);
    const imapPort = parsePort(c.imapPort, imapSecure ? 993 : 143);
    const smtpHost = (c.smtpHost ?? '').trim();
    const smtpSecure = parseBool(c.smtpSecure, true);
    const smtpPort = parsePort(c.smtpPort, smtpSecure ? 465 : 587);
    const username = (c.username ?? '').trim();
    const password = c.password ?? '';
    const fromAddress = (c.fromAddress ?? username).trim();
    const selfEmail = extractEmailAddress(fromAddress || username).address;
    const accountEmail = extractEmailAddress(username).address;
    const subjectPrefix = (c.subjectPrefix ?? '').trim();
    const allowedSenders = parseSenderAllowlist(c.allowedSenders);
    const rejectUnauthorized = parseBool(c.rejectUnauthorized, true);
    const pollIntervalMs = Math.max(500, Math.min(300_000, (Number(c.pollIntervalSec) || 15) * 1000));

    if (!imapHost || !smtpHost || !username || !password) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing email IMAP/SMTP credentials');
      throw new Error('missing_email_credentials');
    }

    const safeBotId = bot.botId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const stateDir = process.env.IMCODES_CHANNEL_STATE_DIR || join(imcodesStateDir(), 'channel-state');
    const cursorPath = join(stateDir, `email-${safeBotId}.json`);
    const mailboxKey = buildMailboxKey(imapHost, imapPort, username);
    let cursorState: EmailCursorState | null = readCursorFile(cursorPath);

    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = pollIntervalMs;
    let polling = false;
    const lastSubjectsByThread = new Map<string, string>();
    const refsByMessageId = new Map<string, string[]>();
    const refsByThreadKey = new Map<string, string[]>();

    const scheduleNext = (delayMs: number) => {
      if (stopped || pollTimer) return;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (!stopped) void pollOnce();
      }, delayMs);
      pollTimer.unref?.();
    };

    const pollOnce = async () => {
      if (stopped || polling) return;
      polling = true;
      const client = new ImapClient({
        host: imapHost,
        port: imapPort,
        secure: imapSecure,
        username,
        password,
        rejectUnauthorized,
      });

      try {
        await client.connect();
        await client.login();
        const { uidNext, uidValidity } = await client.selectInbox();

        // History storm guard: seed high-water mark when cursor is missing, belongs to a different
        // mailbox identity, or UIDVALIDITY changed/was not recorded.
        const cursorMismatch = !cursorState
          || cursorState.mailboxKey !== mailboxKey
          || cursorState.uidValidity !== uidValidity;
        if (cursorMismatch) {
          let highWater: number;
          if (uidNext !== null && uidNext >= 1) {
            highWater = Math.max(0, uidNext - 1);
          } else {
            // UIDNEXT missing: query highest existing UID so historical mail is never replayed.
            highWater = await client.searchMaxUid();
          }
          cursorState = { mailboxKey, uidValidity, lastUid: highWater, updatedAt: Date.now() };
          writeCursorFile(cursorPath, cursorState);
          backoffMs = pollIntervalMs;
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          return;
        }

        const activeCursor = cursorState!;
        const uids = await client.searchNewUnseenSinceUid(activeCursor.lastUid);
        backoffMs = pollIntervalMs;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);

        for (const uid of uids) {
          if (stopped) break;
          const raw = await client.fetchRawMessage(uid);
          // Advance UID cursor monotonically so malformed messages cannot loop forever.
          activeCursor.lastUid = Math.max(activeCursor.lastUid, uid);
          activeCursor.updatedAt = Date.now();
          writeCursorFile(cursorPath, activeCursor);
          if (!raw) continue;

          const parsed = parseMimeEmail(raw);
          const senderEmail = parsed.fromAddress.toLowerCase();
          if (!senderEmail) continue;

          // Self-loop guard: ignore emails sent by our own account or From address.
          if (senderEmail === selfEmail || senderEmail === accountEmail) continue;

          // Optional sender allowlist filter.
          if (allowedSenders.length > 0 && !allowedSenders.includes('*') && !allowedSenders.includes(senderEmail)) {
            continue;
          }

          const approvalToken = extractEmailApprovalToken(parsed.subject);
          // Optional subjectPrefix filter (always allow explicit approval replies).
          if (subjectPrefix && !approvalToken && !parsed.subject.includes(subjectPrefix)) {
            continue;
          }

          await client.markSeen(uid);
          const cleanText = stripQuotedEmailReply(parsed.text);
          const threadId = parsed.references[0] ?? parsed.inReplyTo ?? parsed.messageId;
          const refs = [...new Set([...parsed.references, ...(parsed.inReplyTo ? [parsed.inReplyTo] : []), ...(parsed.messageId ? [parsed.messageId] : [])])];
          if (parsed.messageId) {
            setBounded(refsByMessageId, parsed.messageId, refs);
          }
          if (threadId) {
            setBounded(lastSubjectsByThread, threadId, parsed.subject);
            setBounded(refsByThreadKey, `${senderEmail}|${threadId}`, refs);
          }

          if (approvalToken) {
            const optionIndex = parseApprovalOptionFromReply(cleanText);
            await callbacks.onApprovalAction({
              pluginId: CHANNEL_BUILTIN_IDS.EMAIL,
              botId: bot.botId,
              channelId: senderEmail,
              senderId: senderEmail,
              senderName: parsed.fromName,
              messageId: parsed.messageId,
              replyToId: parsed.messageId,
              threadId,
              token: approvalToken,
              ...(optionIndex !== null ? { optionIndex } : { answerText: cleanText }),
            });
            continue;
          }

          const attachments: ChannelAttachment[] = parsed.attachments.map((att) => ({
            name: att.name,
            mimeType: att.mimeType,
            contentBase64: att.contentBase64,
            sizeBytes: att.sizeBytes,
          }));
          if (!cleanText && attachments.length === 0) continue;
          const cmd = parseChannelCommand(cleanText);
          await callbacks.onInbound({
            pluginId: CHANNEL_BUILTIN_IDS.EMAIL,
            botId: bot.botId,
            channelId: senderEmail,
            channelName: parsed.fromName || senderEmail,
            senderId: senderEmail,
            senderName: parsed.fromName,
            messageId: parsed.messageId ? `email:${parsed.messageId}` : `email:uid:${uid}`,
            replyToId: parsed.messageId,
            threadId,
            text: cleanText,
            attachments: attachments.length > 0 ? attachments : undefined,
            isCommand: cmd.isCommand,
            command: cmd.command,
            args: cmd.args,
          });
        }
      } catch (err) {
        if (!stopped) {
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, sanitizeEmailError(err, [password]));
          backoffMs = Math.min(60_000, backoffMs * 2);
        }
      } finally {
        await client.logout().catch(() => {});
        polling = false;
        if (!stopped) {
          scheduleNext(backoffMs);
        }
      }
    };

    callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
    await pollOnce();

    const sendOutbound = async (msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> => {
      const to = (msg.channelId || c.defaultTo || '').trim();
      if (!to) return { ok: false, error: 'missing_email_recipient' };
      const prepared = prepareChannelAttachments(msg.attachments);
      if (prepared.unreadable.length > 0) {
        return { ok: false, error: `unreadable_attachments:${prepared.unreadable.join(',')}` };
      }
      const smtpAttachments: OutboundEmailAttachment[] = prepared.uploads.map((u) => ({
        name: u.name,
        mimeType: u.mimeType,
        contentBase64: u.bytes.toString('base64'),
      }));
      const linkLines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
      const text = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
      const threadId = msg.threadId ?? msg.replyToId;
      const prevSubject = threadId ? lastSubjectsByThread.get(threadId) : undefined;
      const subject = prevSubject
        ? (/^Re:/i.test(prevSubject) ? prevSubject : `Re: ${prevSubject}`)
        : buildReplySubject(subjectPrefix, msg.text, threadId);
      const savedRefs = (msg.replyToId ? refsByMessageId.get(msg.replyToId) : undefined)
        ?? (msg.threadId ? refsByThreadKey.get(`${to.toLowerCase()}|${msg.threadId}`) : undefined)
        ?? [];
      const refs = [
        ...savedRefs,
        ...(msg.threadId ? [msg.threadId] : []),
        ...(msg.replyToId ? [msg.replyToId] : []),
      ];
      try {
        const sent = await sendSmtpEmail({
          host: smtpHost,
          port: smtpPort,
          secure: smtpSecure,
          username,
          password,
          rejectUnauthorized,
          from: fromAddress,
          to,
          subject,
          text,
          inReplyTo: msg.replyToId,
          references: [...new Set(refs)],
          attachments: smtpAttachments,
        });
        return { ok: true, externalMessageId: sent.messageId };
      } catch (err) {
        return { ok: false, error: sanitizeEmailError(err, [password]) };
      }
    };

    const sendApprovalCard = async (card: ChannelApprovalCard): Promise<DaemonChannelSendResult> => {
      const to = (card.channelId || c.defaultTo || '').trim();
      if (!to) return { ok: false, error: 'missing_email_recipient' };
      const baseSubject = [subjectPrefix || '[IM.codes]', card.projectName || 'Approval'].filter(Boolean).join(' ');
      const subject = formatEmailApprovalSubject(baseSubject, card.token);
      const text = [
        formatChannelApprovalCardText(card),
        '',
        '请直接回复此邮件并填写选项编号（例如 1），并保留邮件主题中的审批标记。',
      ].join('\n');
      const refs = [card.threadId, card.replyToId].filter((v): v is string => Boolean(v && v.trim()));
      try {
        const sent = await sendSmtpEmail({
          host: smtpHost,
          port: smtpPort,
          secure: smtpSecure,
          username,
          password,
          rejectUnauthorized,
          from: fromAddress,
          to,
          subject,
          text,
          inReplyTo: card.replyToId,
          references: [...new Set(refs)],
        });
        return { ok: true, externalMessageId: sent.messageId };
      } catch (err) {
        return { ok: false, error: sanitizeEmailError(err, [password]) };
      }
    };

    return {
      sendOutbound,
      sendApprovalCard,
      async testConnection() {
        try {
          await testSmtpConnection({
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            username,
            password,
            rejectUnauthorized,
          });
          return { ok: true, message: 'smtp_auth_ok', detail: { host: smtpHost, port: smtpPort } };
        } catch (err) {
          return { ok: false, message: sanitizeEmailError(err, [password]) };
        }
      },
      async stop() {
        stopped = true;
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
