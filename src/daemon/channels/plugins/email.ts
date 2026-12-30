import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

function readCursorFile(cursorPath: string): number | null {
  try {
    if (!existsSync(cursorPath)) return null;
    const parsed = JSON.parse(readFileSync(cursorPath, 'utf8')) as { lastUid?: unknown };
    return typeof parsed.lastUid === 'number' && Number.isInteger(parsed.lastUid) && parsed.lastUid >= 0
      ? parsed.lastUid
      : null;
  } catch {
    return null;
  }
}

function writeCursorFile(cursorPath: string, lastUid: number): void {
  try {
    mkdirSync(join(cursorPath, '..'), { recursive: true });
    writeFileSync(cursorPath, JSON.stringify({ lastUid, updatedAt: Date.now() }), 'utf8');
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
    const stateDir = process.env.IMCODES_CHANNEL_STATE_DIR || join(homedir(), '.imcodes', 'channel-state');
    const cursorPath = join(stateDir, `email-${safeBotId}.json`);
    let lastUid: number | null = readCursorFile(cursorPath);

    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = pollIntervalMs;
    let polling = false;
    const lastSubjectsByThread = new Map<string, string>();
    const lastRefsByChannel = new Map<string, string[]>();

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
        const { uidNext } = await client.selectInbox();

        // History storm guard: on very first run with no persisted cursor,
        // record UIDNEXT - 1 and skip all pre-existing historical emails.
        if (lastUid === null) {
          lastUid = Math.max(0, uidNext - 1);
          writeCursorFile(cursorPath, lastUid);
          backoffMs = pollIntervalMs;
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          return;
        }

        const uids = await client.searchNewUnseenSinceUid(lastUid);
        backoffMs = pollIntervalMs;
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);

        for (const uid of uids) {
          if (stopped) break;
          const raw = await client.fetchRawMessage(uid);
          // Advance UID cursor monotonically so malformed messages cannot loop forever.
          lastUid = Math.max(lastUid, uid);
          writeCursorFile(cursorPath, lastUid);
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
          if (threadId) {
            lastSubjectsByThread.set(threadId, parsed.subject);
            const refs = [...new Set([...parsed.references, ...(parsed.inReplyTo ? [parsed.inReplyTo] : []), ...(parsed.messageId ? [parsed.messageId] : [])])];
            lastRefsByChannel.set(senderEmail, refs);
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
      const refs = [
        ...(lastRefsByChannel.get(to.toLowerCase()) ?? []),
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
