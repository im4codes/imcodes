import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_CATEGORIES,
  CHANNEL_FIELD_TYPES,
  CHANNEL_TRANSPORTS,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  type ChannelApprovalCard,
  type ChannelOutboundMessage,
} from '../../../../shared/channel-plugins.js';
import {
  formatEmailApprovalSubject,
  type OutboundEmailAttachment,
} from '../../../../shared/email-mime.js';
import type {
  ChannelSendResult,
  ChannelTestResult,
  ServerChannelPlugin,
  ServerChannelPluginContext,
} from '../types.js';
import { sanitizeChannelError } from '../security.js';
import { serverSendSmtp, serverTestSmtp } from './email-smtp.js';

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

function readSmtpOptions(ctx: ServerChannelPluginContext) {
  const c = ctx.bot.config;
  const host = (c.smtpHost ?? '').trim();
  const secure = parseBool(c.smtpSecure, true);
  const port = parsePort(c.smtpPort, secure ? 465 : 587);
  const username = (c.username ?? '').trim();
  const password = c.password ?? '';
  const from = (c.fromAddress ?? username).trim();
  const rejectUnauthorized = parseBool(c.rejectUnauthorized, true);
  return { host, port, secure, username, password, from, rejectUnauthorized };
}

function buildEmailSubject(basePrefix: string | undefined, text: string, threadId?: string): string {
  const prefix = (basePrefix ?? '').trim() || '[IM.codes]';
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? 'Notification';
  const summary = firstLine.slice(0, 64);
  return threadId ? `Re: ${prefix} ${summary}` : `${prefix} ${summary}`;
}

export const emailChannelPlugin: ServerChannelPlugin = {
  manifest: {
    id: CHANNEL_BUILTIN_IDS.EMAIL,
    name: 'Enterprise Email (IMAP/SMTP)',
    category: CHANNEL_CATEGORIES.EMAIL,
    transports: [CHANNEL_TRANSPORTS.LONG_CONN, CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
    defaultTransport: CHANNEL_TRANSPORTS.LONG_CONN,
    builtin: true,
    maxMessageLength: 32_000,
    supportsThreadedReplies: true,
    supportsMarkdown: false,
    supportsApprovalCards: true,
    supportsAttachments: true,
    docsHint: 'Compatible with QQ/WeCom Mail, Aliyun Mail, NetEase Mail (IMAP 993 / SMTP 465), M365, and Gmail (587 STARTTLS).',
    configFields: [
      {
        key: 'imapHost',
        labelKey: 'channels.field_imap_host',
        labelFallback: 'IMAP Host',
        type: CHANNEL_FIELD_TYPES.STRING,
        requiredForTransports: [CHANNEL_TRANSPORTS.LONG_CONN],
        placeholder: 'imap.exmail.qq.com',
      },
      {
        key: 'imapPort',
        labelKey: 'channels.field_imap_port',
        labelFallback: 'IMAP Port',
        type: CHANNEL_FIELD_TYPES.NUMBER,
        defaultValue: '993',
      },
      {
        key: 'imapSecure',
        labelKey: 'channels.field_imap_secure',
        labelFallback: 'IMAP SSL/TLS',
        type: CHANNEL_FIELD_TYPES.BOOLEAN,
        defaultValue: 'true',
      },
      {
        key: 'smtpHost',
        labelKey: 'channels.field_smtp_host',
        labelFallback: 'SMTP Host',
        type: CHANNEL_FIELD_TYPES.STRING,
        required: true,
        placeholder: 'smtp.exmail.qq.com',
      },
      {
        key: 'smtpPort',
        labelKey: 'channels.field_smtp_port',
        labelFallback: 'SMTP Port',
        type: CHANNEL_FIELD_TYPES.NUMBER,
        defaultValue: '465',
      },
      {
        key: 'smtpSecure',
        labelKey: 'channels.field_smtp_secure',
        labelFallback: 'SMTP SSL/TLS (465=true, 587 STARTTLS=false)',
        type: CHANNEL_FIELD_TYPES.BOOLEAN,
        defaultValue: 'true',
      },
      {
        key: 'username',
        labelKey: 'channels.field_email_username',
        labelFallback: 'Email Account / Username',
        type: CHANNEL_FIELD_TYPES.STRING,
        required: true,
        placeholder: 'agent@company.com',
      },
      {
        key: 'password',
        labelKey: 'channels.field_email_password',
        labelFallback: 'Password / App Authorization Code',
        type: CHANNEL_FIELD_TYPES.SECRET,
        required: true,
      },
      {
        key: 'fromAddress',
        labelKey: 'channels.field_email_from',
        labelFallback: 'From Address (optional)',
        type: CHANNEL_FIELD_TYPES.STRING,
        placeholder: 'IM.codes <agent@company.com>',
      },
      {
        key: 'defaultTo',
        labelKey: 'channels.field_email_default_to',
        labelFallback: 'Default Recipient (for outbound notifications)',
        type: CHANNEL_FIELD_TYPES.STRING,
        requiredForTransports: [CHANNEL_TRANSPORTS.OUTBOUND_ONLY],
        placeholder: 'ops@company.com',
      },
      {
        key: 'subjectPrefix',
        labelKey: 'channels.field_email_subject_prefix',
        labelFallback: 'Subject Prefix Filter (optional)',
        type: CHANNEL_FIELD_TYPES.STRING,
        placeholder: '[IM.codes]',
      },
      {
        key: 'allowedSenders',
        labelKey: 'channels.field_email_allowed_senders',
        labelFallback: 'Allowed Senders (comma-separated, optional)',
        type: CHANNEL_FIELD_TYPES.STRING,
        placeholder: 'alice@company.com,bob@company.com',
      },
      {
        key: 'pollIntervalSec',
        labelKey: 'channels.field_email_poll_interval',
        labelFallback: 'IMAP Poll Interval (seconds)',
        type: CHANNEL_FIELD_TYPES.NUMBER,
        defaultValue: '15',
      },
      {
        key: 'rejectUnauthorized',
        labelKey: 'channels.field_tls_verify',
        labelFallback: 'Verify TLS Certificate',
        type: CHANNEL_FIELD_TYPES.BOOLEAN,
        defaultValue: 'true',
      },
    ],
  },

  async sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const smtp = readSmtpOptions(ctx);
    const to = (msg.channelId || ctx.bot.config.defaultTo || '').trim();
    if (!smtp.host || !smtp.from || !to) {
      return { ok: false, error: 'missing_smtp_config' };
    }
    const attachments: OutboundEmailAttachment[] = [];
    for (const att of msg.attachments ?? []) {
      if (att.contentBase64) {
        attachments.push({
          name: att.name || 'attachment',
          mimeType: att.mimeType || 'application/octet-stream',
          contentBase64: att.contentBase64,
        });
      }
    }
    const linkLines = formatChannelAttachmentLines(msg.attachments, { serverUrl: ctx.serverUrl });
    const text = linkLines ? `${msg.text}\n\n${linkLines}` : msg.text;
    const refs = [msg.threadId, msg.replyToId].filter((v): v is string => Boolean(v && v.trim()));
    try {
      const sent = await serverSendSmtp({
        ...smtp,
        to,
        subject: buildEmailSubject(ctx.bot.config.subjectPrefix, msg.text, msg.threadId ?? msg.replyToId),
        text,
        inReplyTo: msg.replyToId,
        references: [...new Set(refs)],
        attachments,
      });
      return { ok: true, externalMessageId: sent.messageId };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [smtp.password]) };
    }
  },

  async sendApprovalCard(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult> {
    const smtp = readSmtpOptions(ctx);
    const to = (card.channelId || ctx.bot.config.defaultTo || '').trim();
    if (!smtp.host || !smtp.from || !to) {
      return { ok: false, error: 'missing_smtp_config' };
    }
    const baseSubject = [ctx.bot.config.subjectPrefix || '[IM.codes]', card.projectName || 'Approval']
      .filter(Boolean)
      .join(' ');
    const subject = formatEmailApprovalSubject(baseSubject, card.token);
    const text = [
      formatChannelApprovalCardText(card),
      '',
      'Direct reply with the option number (e.g. 1) while keeping the subject tag intact.',
    ].join('\n');
    const refs = [card.threadId, card.replyToId].filter((v): v is string => Boolean(v && v.trim()));
    try {
      const sent = await serverSendSmtp({
        ...smtp,
        to,
        subject,
        text,
        inReplyTo: card.replyToId,
        references: [...new Set(refs)],
      });
      return { ok: true, externalMessageId: sent.messageId };
    } catch (err) {
      return { ok: false, error: sanitizeChannelError(err, [smtp.password]) };
    }
  },

  async testConnection(ctx: ServerChannelPluginContext): Promise<ChannelTestResult> {
    const smtp = readSmtpOptions(ctx);
    if (!smtp.host) return { ok: false, message: 'missing_smtp_host' };
    try {
      await serverTestSmtp(smtp);
      return { ok: true, message: 'smtp_auth_ok', detail: { host: smtp.host, port: smtp.port, secure: smtp.secure } };
    } catch (err) {
      return { ok: false, message: sanitizeChannelError(err, [smtp.password]) };
    }
  },
};
