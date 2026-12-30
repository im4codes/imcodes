import { mkdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import {
  CHANNEL_LIMITS,
  buildChannelInboundEnvelope,
  formatChannelApprovalCardText,
  parseChannelNumericReply,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelAttachment,
  type ChannelInboundEvent,
} from '../../../shared/channel-plugins.js';
import { watchChannelReply } from './reply-watcher.js';
import logger from '../../util/logger.js';

export interface ActiveApprovalMemo {
  token: string;
  botId: string;
  channelId: string;
  optionCount: number;
  expiresAt: number;
}

export interface ChannelBridgeDeps {
  sendToSession(sessionName: string, text: string): Promise<void>;
  stopSession?(sessionName: string): Promise<void>;
  listSessions?(): Array<{ name: string; label?: string; state?: string }>;
  sendOutbound(botId: string, channelId: string, text: string, replyToId?: string): Promise<void>;
  sendApprovalAction(botId: string, action: ChannelApprovalAction): void;
  persistBinding?(platform: string, channelId: string, target: string, botId: string): Promise<void>;
  removeBinding?(platform: string, channelId: string, botId: string): Promise<void>;
  fetchImpl?: typeof fetch;
  uploadsBaseDir?: string;
}

const activeApprovalsByKey = new Map<string, ActiveApprovalMemo>();
const localBindingsByKey = new Map<string, string>();

function approvalKey(botId: string, channelId: string): string {
  return `${botId}:${channelId}`;
}

export function rememberChannelApprovalCard(card: ChannelApprovalCard): void {
  activeApprovalsByKey.set(approvalKey(card.botId, card.channelId), {
    token: card.token,
    botId: card.botId,
    channelId: card.channelId,
    optionCount: card.options.length,
    expiresAt: card.expiresAt,
  });
}

export function clearChannelBridgeState(): void {
  activeApprovalsByKey.clear();
  localBindingsByKey.clear();
}

function isAllowed(list: readonly string[], candidate: string): boolean {
  if (list.length === 0) return true;
  return list.includes('*') || list.includes(candidate.trim());
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/')).replace(/[^a-zA-Z0-9._-]/g, '_');
  const cleaned = base.replace(/^\.+/, '').slice(0, 80);
  return cleaned || 'attachment';
}

async function downloadInboundAttachments(
  botId: string,
  attachments: ChannelAttachment[] | undefined,
  deps: ChannelBridgeDeps,
): Promise<string[]> {
  if (!attachments || attachments.length === 0) return [];
  const fetchImpl = deps.fetchImpl ?? fetch;
  const safeBotId = botId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const dir = join(deps.uploadsBaseDir ?? join(homedir(), '.imcodes', 'uploads'), `channel-${safeBotId}`);
  const saved: string[] = [];

  for (const att of attachments.slice(0, CHANNEL_LIMITS.MAX_ATTACHMENTS)) {
    if (!att.url) continue;
    let parsed: URL;
    try {
      parsed = new URL(att.url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (typeof att.sizeBytes === 'number' && att.sizeBytes > CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) continue;

    try {
      const headers: Record<string, string> = {};
      if (att.authHeader) headers.Authorization = att.authHeader;
      const res = await fetchImpl(parsed.toString(), {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const cl = Number(res.headers.get('content-length') ?? '0');
      if (Number.isFinite(cl) && cl > CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > CHANNEL_LIMITS.MAX_ATTACHMENT_BYTES) continue;
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `${Date.now()}-${sanitizeFileName(att.name)}`);
      writeFileSync(filePath, buf);
      saved.push(filePath);
    } catch (err) {
      logger.warn({ botId, name: att.name, err: err instanceof Error ? err.message : String(err) }, 'Channel attachment download failed');
    }
  }
  return saved;
}

export async function handleChannelInboundEvent(
  event: ChannelInboundEvent,
  opts: {
    defaultSessionName?: string | null;
    allowedChannels?: readonly string[];
    allowedUsers?: readonly string[];
    boundSessions?: ReadonlyMap<string, string>;
  },
  deps: ChannelBridgeDeps,
): Promise<void> {
  if (!isAllowed(opts.allowedChannels ?? [], event.channelId)) return;
  if (!isAllowed(opts.allowedUsers ?? [], event.senderId)) return;

  const bKey = approvalKey(event.botId, event.channelId);
  const resolvedSession =
    localBindingsByKey.get(bKey)
    ?? opts.boundSessions?.get(event.channelId)
    ?? opts.defaultSessionName
    ?? null;

  // Built-in slash commands
  if (event.isCommand && event.command) {
    const cmd = event.command.toLowerCase();
    const args = event.args ?? [];
    if (cmd === 'help') {
      await deps.sendOutbound(
        event.botId,
        event.channelId,
        [
          'IM.codes 通道命令：',
          '/bind <sessionName> — 绑定当前频道到指定会话',
          '/unbind — 解除当前频道绑定',
          '/status — 查看当前绑定与会话状态',
          '/list — 列出可用会话',
          '/stop — 中断当前绑定会话',
          '/help — 查看帮助',
        ].join('\n'),
        event.messageId,
      );
      return;
    }
    if (cmd === 'list') {
      const sessions = deps.listSessions?.() ?? [];
      const lines = sessions.length > 0
        ? sessions.slice(0, 30).map((s) => `- ${s.name}${s.label ? ` (${s.label})` : ''} [${s.state ?? 'unknown'}]`)
        : ['（暂无运行中会话）'];
      await deps.sendOutbound(event.botId, event.channelId, lines.join('\n'), event.messageId);
      return;
    }
    if (cmd === 'bind') {
      const target = args[0]?.trim();
      if (!target) {
        await deps.sendOutbound(event.botId, event.channelId, '用法：/bind <sessionName>', event.messageId);
        return;
      }
      localBindingsByKey.set(bKey, target);
      if (deps.persistBinding) {
        await deps.persistBinding(event.pluginId, event.channelId, target, event.botId).catch(() => {});
      }
      await deps.sendOutbound(event.botId, event.channelId, `已绑定到会话：${target}`, event.messageId);
      return;
    }
    if (cmd === 'unbind') {
      localBindingsByKey.delete(bKey);
      if (deps.removeBinding) {
        await deps.removeBinding(event.pluginId, event.channelId, event.botId).catch(() => {});
      }
      await deps.sendOutbound(event.botId, event.channelId, '已解除当前频道绑定。', event.messageId);
      return;
    }
    if (cmd === 'status') {
      if (!resolvedSession) {
        await deps.sendOutbound(event.botId, event.channelId, '当前频道未绑定会话。请使用 /bind <sessionName>。', event.messageId);
        return;
      }
      const match = deps.listSessions?.().find((s) => s.name === resolvedSession);
      await deps.sendOutbound(
        event.botId,
        event.channelId,
        `当前绑定：${resolvedSession}（状态：${match?.state ?? 'unknown'}）`,
        event.messageId,
      );
      return;
    }
    if (cmd === 'stop') {
      if (!resolvedSession || !deps.stopSession) {
        await deps.sendOutbound(event.botId, event.channelId, '当前频道未绑定可停止的会话。', event.messageId);
        return;
      }
      await deps.stopSession(resolvedSession);
      await deps.sendOutbound(event.botId, event.channelId, `已向 ${resolvedSession} 发送停止指令。`, event.messageId);
      return;
    }
  }

  // Plain numeric reply shortcut for an active approval card
  const memo = activeApprovalsByKey.get(bKey);
  if (memo && memo.expiresAt > Date.now() && !event.isCommand && event.text) {
    const idx = parseChannelNumericReply(event.text, memo.optionCount);
    if (idx !== null) {
      activeApprovalsByKey.delete(bKey);
      deps.sendApprovalAction(event.botId, {
        pluginId: event.pluginId,
        botId: event.botId,
        channelId: event.channelId,
        senderId: event.senderId,
        senderName: event.senderName,
        messageId: event.messageId,
        replyToId: event.replyToId,
        token: memo.token,
        optionIndex: idx,
      });
      return;
    }
  }

  if (!resolvedSession) {
    await deps.sendOutbound(
      event.botId,
      event.channelId,
      '当前频道尚未绑定会话，请先发送 /bind <sessionName> 或在后台配置默认会话。',
      event.messageId,
    );
    return;
  }

  const savedPaths = await downloadInboundAttachments(event.botId, event.attachments, deps);
  const bodyText = savedPaths.length > 0
    ? `${event.text || ''}\n\n[附件]\n${savedPaths.map((p) => `- ${p}`).join('\n')}`.trim()
    : event.text;

  const envelope = buildChannelInboundEnvelope({ ...event, text: bodyText });
  const startTs = Date.now();
  // Register non-blocking reply watcher BEFORE dispatching to the session so fast replies are never missed.
  watchChannelReply({
    sessionName: resolvedSession,
    startTs,
    onReply: async (replyText, timedOut) => {
      if (replyText) {
        await deps.sendOutbound(event.botId, event.channelId, replyText, event.messageId);
      } else if (timedOut) {
        await deps.sendOutbound(event.botId, event.channelId, '等待会话回复超时。', event.messageId);
      }
    },
  });

  await deps.sendToSession(resolvedSession, envelope);
}

export function formatApprovalCardFallback(card: ChannelApprovalCard): string {
  return formatChannelApprovalCardText(card);
}
