import { mkdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { imcodesStateDir } from '../../util/imcodes-state-dir.js';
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

export interface ChannelSendToSessionOptions {
  files?: string[];
  clientMessageId?: string;
  deliveryMode?: 'append' | 'queue';
}

export interface ChannelBridgeDeps {
  sendToSession(
    sessionName: string,
    text: string,
    opts?: ChannelSendToSessionOptions,
  ): Promise<'sent' | 'queued' | 'aborted' | 'capacity_exhausted' | void>;
  stopSession?(sessionName: string): Promise<boolean | void>;
  listSessions?(): Array<{ name: string; label?: string; state?: string }>;
  sendOutbound(
    botId: string,
    channelId: string,
    text: string,
    replyToId?: string,
    threadId?: string,
    attachments?: ChannelAttachment[],
  ): Promise<void>;
  sendApprovalAction(botId: string, action: ChannelApprovalAction): void;
  persistBinding?(platform: string, channelId: string, target: string, botId: string): Promise<boolean | void>;
  removeBinding?(platform: string, channelId: string, botId: string): Promise<boolean | void>;
  fetchImpl?: typeof fetch;
  uploadsBaseDir?: string;
}

const activeApprovalsByKey = new Map<string, ActiveApprovalMemo>();
const sessionQueues = new Map<string, Promise<void>>();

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
  sessionQueues.clear();
}

function enqueueForSession<T>(sessionName: string, task: () => Promise<T>): Promise<T> {
  const prev = sessionQueues.get(sessionName) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate, () => gate);
  sessionQueues.set(sessionName, next);
  return prev
    .catch(() => {})
    .then(task)
    .finally(() => {
      release();
      if (sessionQueues.get(sessionName) === next) {
        sessionQueues.delete(sessionName);
      }
    });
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
  const dir = join(deps.uploadsBaseDir ?? join(imcodesStateDir(), 'uploads'), `channel-${safeBotId}`);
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
    boundSessions?: Map<string, string>;
  },
  deps: ChannelBridgeDeps,
): Promise<void> {
  if (!isAllowed(opts.allowedChannels ?? [], event.channelId)) return;
  if (!isAllowed(opts.allowedUsers ?? [], event.senderId)) return;

  const bKey = approvalKey(event.botId, event.channelId);
  // Single authoritative binding source: server-synced (and persistence-confirmed) boundSessions map.
  const resolvedSession =
    opts.boundSessions?.get(event.channelId)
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
        event.replyToId,
        event.threadId,
      );
      return;
    }
    if (cmd === 'list') {
      const sessions = deps.listSessions?.() ?? [];
      const lines = sessions.length > 0
        ? sessions.slice(0, 30).map((s) => `- ${s.name}${s.label ? ` (${s.label})` : ''} [${s.state ?? 'unknown'}]`)
        : ['（暂无运行中会话）'];
      await deps.sendOutbound(event.botId, event.channelId, lines.join('\n'), event.replyToId, event.threadId);
      return;
    }
    if (cmd === 'bind') {
      const target = args[0]?.trim();
      if (!target) {
        await deps.sendOutbound(event.botId, event.channelId, '用法：/bind <sessionName>', event.replyToId, event.threadId);
        return;
      }
      if (deps.persistBinding) {
        const persisted = await deps.persistBinding(event.pluginId, event.channelId, target, event.botId).catch(() => false);
        if (persisted === false) {
          await deps.sendOutbound(event.botId, event.channelId, `绑定失败：无法持久化 ${target}`, event.replyToId, event.threadId);
          return;
        }
      }
      opts.boundSessions?.set(event.channelId, target);
      await deps.sendOutbound(event.botId, event.channelId, `已绑定到会话：${target}`, event.replyToId, event.threadId);
      return;
    }
    if (cmd === 'unbind') {
      if (deps.removeBinding) {
        const removed = await deps.removeBinding(event.pluginId, event.channelId, event.botId).catch(() => false);
        if (removed === false) {
          await deps.sendOutbound(event.botId, event.channelId, '解绑失败：无法移除服务端绑定。', event.replyToId, event.threadId);
          return;
        }
      }
      opts.boundSessions?.delete(event.channelId);
      await deps.sendOutbound(event.botId, event.channelId, '已解除当前频道绑定。', event.replyToId, event.threadId);
      return;
    }
    if (cmd === 'status') {
      if (!resolvedSession) {
        await deps.sendOutbound(event.botId, event.channelId, '当前频道未绑定会话。请使用 /bind <sessionName>。', event.replyToId, event.threadId);
        return;
      }
      const match = deps.listSessions?.().find((s) => s.name === resolvedSession);
      await deps.sendOutbound(
        event.botId,
        event.channelId,
        `当前绑定：${resolvedSession}（状态：${match?.state ?? 'unknown'}）`,
        event.replyToId,
        event.threadId,
      );
      return;
    }
    if (cmd === 'stop') {
      if (!resolvedSession || !deps.stopSession) {
        await deps.sendOutbound(event.botId, event.channelId, '当前频道未绑定可停止的会话。', event.replyToId, event.threadId);
        return;
      }
      await deps.stopSession(resolvedSession);
      await deps.sendOutbound(event.botId, event.channelId, `已向 ${resolvedSession} 发送停止指令。`, event.replyToId, event.threadId);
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
        threadId: event.threadId,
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
      event.replyToId,
      event.threadId,
    );
    return;
  }

  const savedPaths = await downloadInboundAttachments(event.botId, event.attachments, deps);
  const bodyText = event.text.trim()
    ? event.text
    : (savedPaths.length > 0 ? '用户发送了附件。' : '');
  if (!bodyText && savedPaths.length === 0) return;

  const envelope = buildChannelInboundEnvelope({ ...event, text: bodyText });
  const clientMessageId = `chan_${randomUUID()}`;

  // Serialize per session so two concurrent channel requests never receive the same turn reply,
  // while returning once this message has been dispatched (or queued behind the active turn).
  let dispatchStartedResolve!: () => void;
  let dispatchStartedReject!: (err: unknown) => void;
  const dispatchDone = new Promise<void>((resolve, reject) => {
    dispatchStartedResolve = resolve;
    dispatchStartedReject = reject;
  });
  let startedSettled = false;

  // Check BEFORE enqueueForSession because enqueueForSession synchronously records this entry in sessionQueues.
  const hasQueuedPrior = sessionQueues.has(resolvedSession);
  void enqueueForSession(resolvedSession, async () => {
    const startTs = Date.now();
    // Start in 'preparing' so events emitted during dispatch are buffered and interpreted
    // strictly according to the actual 'sent' vs 'queued' result returned by sendToSession.
    const watcher = watchChannelReply({
      sessionName: resolvedSession,
      clientMessageId,
      initialStatus: 'preparing',
      startTs,
      onReply: async (replyText, timedOut, replyAttachments) => {
        if (replyText || replyAttachments.length > 0) {
          await deps.sendOutbound(
            event.botId,
            event.channelId,
            replyText,
            event.replyToId,
            event.threadId,
            replyAttachments.length > 0 ? replyAttachments : undefined,
          );
        } else if (timedOut) {
          await deps.sendOutbound(event.botId, event.channelId, '等待会话回复超时。', event.replyToId, event.threadId);
        }
      },
    });
    try {
      const dispatchRes = await deps.sendToSession(resolvedSession, envelope, {
        files: savedPaths.length > 0 ? savedPaths : undefined,
        clientMessageId,
        deliveryMode: 'queue',
      });
      if (!startedSettled) {
        startedSettled = true;
        dispatchStartedResolve();
      }
      if (dispatchRes === 'aborted' || dispatchRes === 'capacity_exhausted') {
        watcher?.cancel();
        return;
      }
      watcher?.confirm(dispatchRes === 'queued' ? 'queued' : 'delivered');
      if (watcher) {
        await watcher.done;
      }
    } catch (err) {
      watcher?.cancel();
      if (!startedSettled) {
        startedSettled = true;
        dispatchStartedReject(err);
      }
    }
  });

  // If this session already had an active turn queued, do not block the bot poll loop indefinitely.
  if (!hasQueuedPrior) {
    await dispatchDone;
  } else {
    void dispatchDone.catch(() => {});
  }
}

export function formatApprovalCardFallback(card: ChannelApprovalCard): string {
  return formatChannelApprovalCardText(card);
}
