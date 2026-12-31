import {
  CHANNEL_DAEMON_BOTS_SUBPATH,
  CHANNEL_RUNTIME_STATUSES,
  CHANNEL_WS_TYPES,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelInboundEvent,
  type ChannelOutboundMessage,
  type ChannelRuntimeStatus,
  type DaemonChannelBotRecord,
} from '../../../shared/channel-plugins.js';
import { daemonServerAuthHeaders } from '../../../shared/daemon-server-auth.js';
import { getSession as getStoredSession } from '../../store/session-store.js';
import { createSendDispatchId, type SendMessageId } from '../../../shared/send-message-id.js';
import { buildSessionDispatchMessage, dispatchSessionMessage } from '../session-dispatch.js';
import logger from '../../util/logger.js';
import {
  formatApprovalCardFallback,
  handleChannelInboundEvent,
  rememberChannelApprovalCard,
  type ChannelBridgeDeps,
  type ChannelSendToSessionOptions,
} from './bridge.js';
import { getDaemonChannelPlugin, loadExternalDaemonChannelPlugins } from './loader.js';
import { attachBase64ToLocalAttachments } from './upload-helper.js';
import type { DaemonChannelInstance, DaemonChannelPluginDeps } from './types.js';

export interface ChannelPluginManagerConfig {
  workerUrl: string;
  serverId: string;
  token: string;
  sendWs(msg: Record<string, unknown>): void;
  sendToSession(
    sessionName: string,
    text: string,
    opts?: ChannelSendToSessionOptions,
  ): Promise<'sent' | 'queued' | 'aborted' | 'capacity_exhausted' | void>;
  stopSession?(sessionName: string): Promise<boolean | void>;
  listSessions?(): Array<{ name: string; label?: string; state?: string }>;
  persistBinding?(platform: string, channelId: string, target: string, botId: string): Promise<boolean | void>;
  removeBinding?(platform: string, channelId: string, botId: string): Promise<boolean | void>;
  fetchImpl?: typeof fetch;
  pluginDeps?: DaemonChannelPluginDeps;
}

interface RunningBot {
  record: DaemonChannelBotRecord;
  instance: DaemonChannelInstance;
  boundSessions: Map<string, string>;
}

export class ChannelPluginManager {
  private readonly running = new Map<string, RunningBot>();
  private readonly fetchImpl: typeof fetch;
  private readonly bridgeDeps: ChannelBridgeDeps;
  private syncInFlight = false;
  private syncPending = false;
  private stopped = false;

  constructor(private readonly cfg: ChannelPluginManagerConfig) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.bridgeDeps = {
      sendToSession: cfg.sendToSession,
      stopSession: cfg.stopSession,
      listSessions: cfg.listSessions,
      persistBinding: cfg.persistBinding,
      removeBinding: cfg.removeBinding,
      fetchImpl: this.fetchImpl,
      sendOutbound: async (botId, channelId, text, replyToId, threadId, attachments) => {
        await this.sendOutbound({
          pluginId: this.running.get(botId)?.record.pluginId ?? '',
          botId,
          channelId,
          text,
          replyToId,
          threadId,
          attachments,
        });
      },
      sendApprovalAction: (botId, action) => {
        this.cfg.sendWs({
          type: CHANNEL_WS_TYPES.APPROVAL_ACTION,
          botId,
          action,
        });
      },
    };
  }

  private reportStatus(botId: string, status: ChannelRuntimeStatus, error?: string | null): void {
    try {
      this.cfg.sendWs({
        type: CHANNEL_WS_TYPES.STATUS,
        botId,
        status,
        ...(error ? { error } : {}),
        ...(status === CHANNEL_RUNTIME_STATUSES.ONLINE ? { lastEventAt: Date.now() } : {}),
      });
    } catch { /* ignore when disconnected */ }
  }

  async start(): Promise<void> {
    this.stopped = false;
    await loadExternalDaemonChannelPlugins();
    await this.sync();
  }

  async sync(): Promise<void> {
    if (this.stopped) return;
    if (this.syncInFlight) {
      this.syncPending = true;
      return;
    }
    this.syncInFlight = true;
    try {
      const res = await this.fetchImpl(
        `${this.cfg.workerUrl.replace(/\/+$/, '')}/api/server/${this.cfg.serverId}${CHANNEL_DAEMON_BOTS_SUBPATH}`,
        {
          headers: daemonServerAuthHeaders({ serverId: this.cfg.serverId, token: this.cfg.token }),
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!res.ok) {
        logger.debug({ status: res.status }, 'channel-bots sync returned non-OK');
        return;
      }
      const data = (await res.json().catch(() => null)) as { bots?: DaemonChannelBotRecord[] } | null;
      const desired = Array.isArray(data?.bots) ? data.bots : [];
      await this.reconcile(desired);
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'channel-bots sync failed');
    } finally {
      this.syncInFlight = false;
      if (this.syncPending && !this.stopped) {
        this.syncPending = false;
        void this.sync();
      }
    }
  }

  async reconcile(desired: DaemonChannelBotRecord[]): Promise<void> {
    const desiredIds = new Set(desired.map((b) => b.botId));

    // Stop removed bots
    for (const [botId, entry] of [...this.running.entries()]) {
      if (!desiredIds.has(botId)) {
        this.running.delete(botId);
        await entry.instance.stop().catch(() => {});
      }
    }

    for (const bot of desired) {
      const boundSessions = new Map<string, string>();
      for (const binding of bot.bindings) {
        // Strictly ignore bindings belonging to a different server.
        if (binding.serverId !== this.cfg.serverId) continue;
        boundSessions.set(binding.channelId, binding.target);
      }

      const existing = this.running.get(bot.botId);
      if (existing && existing.record.configHash === bot.configHash) {
        existing.record = bot;
        existing.boundSessions = boundSessions;
        continue;
      }
      if (existing) {
        this.running.delete(bot.botId);
        await existing.instance.stop().catch(() => {});
      }

      const plugin = getDaemonChannelPlugin(bot.pluginId);
      if (!plugin) {
        this.reportStatus(bot.botId, CHANNEL_RUNTIME_STATUSES.ERROR, `No daemon plugin for ${bot.pluginId}`);
        continue;
      }

      try {
        const instance = await plugin.start(
          bot,
          {
            onInbound: async (event: ChannelInboundEvent) => {
              const live = this.running.get(bot.botId);
              await handleChannelInboundEvent(event, {
                defaultSessionName: live?.record.defaultSessionName ?? bot.defaultSessionName,
                allowedChannels: live?.record.allowedChannels ?? bot.allowedChannels,
                allowedUsers: live?.record.allowedUsers ?? bot.allowedUsers,
                boundSessions: live?.boundSessions ?? boundSessions,
              }, this.bridgeDeps);
            },
            onApprovalAction: async (action: ChannelApprovalAction) => {
              this.cfg.sendWs({
                type: CHANNEL_WS_TYPES.APPROVAL_ACTION,
                botId: bot.botId,
                action,
              });
            },
            onStatus: (status, error) => this.reportStatus(bot.botId, status, error),
          },
          { serverUrl: this.cfg.workerUrl, ...this.cfg.pluginDeps },
        );
        this.running.set(bot.botId, { record: bot, instance, boundSessions });
      } catch (err) {
        this.reportStatus(
          bot.botId,
          CHANNEL_RUNTIME_STATUSES.ERROR,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  async sendOutbound(msg: ChannelOutboundMessage): Promise<void> {
    const live = this.running.get(msg.botId);
    if (live) {
      const res = await live.instance.sendOutbound(msg);
      if (!res.ok) {
        logger.warn({ botId: msg.botId, err: res.error }, 'Daemon channel sendOutbound failed');
      }
      return;
    }
    // Fallback for webhook-transport plugins: relay through server daemon outbound endpoint.
    const relayAttachments = attachBase64ToLocalAttachments(msg.attachments);
    await this.fetchImpl(
      `${this.cfg.workerUrl.replace(/\/+$/, '')}/api/server/${this.cfg.serverId}${CHANNEL_DAEMON_BOTS_SUBPATH}/${encodeURIComponent(msg.botId)}/outbound`,
      {
        method: 'POST',
        headers: daemonServerAuthHeaders({ serverId: this.cfg.serverId, token: this.cfg.token }, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          channelId: msg.channelId,
          text: msg.text,
          markdown: msg.markdown,
          threadId: msg.threadId,
          replyToId: msg.replyToId,
          ...(relayAttachments?.length ? { attachments: relayAttachments } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      },
    ).catch((err) => {
      logger.warn({ botId: msg.botId, err: err instanceof Error ? err.message : String(err) }, 'Relay channel outbound failed');
    });
  }

  handleCommand(cmd: Record<string, unknown>): boolean {
    const type = cmd.type;
    if (type === CHANNEL_WS_TYPES.BOTS_SYNC) {
      void this.sync();
      return true;
    }
    if (type === CHANNEL_WS_TYPES.INBOUND) {
      const event = cmd.event as ChannelInboundEvent | undefined;
      if (!event) return true;
      const live = this.running.get(event.botId);
      void handleChannelInboundEvent(event, {
        defaultSessionName: typeof cmd.defaultSessionName === 'string' ? cmd.defaultSessionName : null,
        allowedChannels: Array.isArray(cmd.allowedChannels) ? cmd.allowedChannels as string[] : [],
        allowedUsers: Array.isArray(cmd.allowedUsers) ? cmd.allowedUsers as string[] : [],
        boundSessions: live?.boundSessions,
      }, this.bridgeDeps).catch((err) => {
        logger.warn({ botId: event.botId, err: err instanceof Error ? err.message : String(err) }, 'Channel inbound handling failed');
      });
      return true;
    }
    if (type === CHANNEL_WS_TYPES.ASK_CARD) {
      const card = cmd.card as ChannelApprovalCard | undefined;
      if (!card) return true;
      rememberChannelApprovalCard(card);
      const live = this.running.get(card.botId);
      if (!live) return true;
      const sendPromise = live.instance.sendApprovalCard
        ? live.instance.sendApprovalCard(card)
        : live.instance.sendOutbound({
            pluginId: card.pluginId,
            botId: card.botId,
            channelId: card.channelId,
            text: formatApprovalCardFallback(card),
            replyToId: card.replyToId,
          });
      void sendPromise.catch((err) => {
        logger.warn({ botId: card.botId, err: err instanceof Error ? err.message : String(err) }, 'Channel ask_card send failed');
      });
      return true;
    }
    if (type === CHANNEL_WS_TYPES.OUTBOUND) {
      const msg = cmd.msg as ChannelOutboundMessage | undefined;
      if (!msg) return true;
      void this.sendOutbound(msg);
      return true;
    }
    if (type === CHANNEL_WS_TYPES.TEST_BOT) {
      const botId = typeof cmd.botId === 'string' ? cmd.botId : '';
      const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : '';
      if (!botId || !requestId) return true;
      const live = this.running.get(botId);
      if (!live) {
        this.cfg.sendWs({
          type: CHANNEL_WS_TYPES.TEST_RESULT,
          botId,
          requestId,
          ok: false,
          message: 'bot_not_running_on_daemon',
        });
        return true;
      }
      void (async () => {
        try {
          const res = live.instance.testConnection
            ? await live.instance.testConnection()
            : { ok: true, message: 'running' };
          this.cfg.sendWs({
            type: CHANNEL_WS_TYPES.TEST_RESULT,
            botId,
            requestId,
            ok: res.ok,
            ...(res.message ? { message: res.message } : {}),
            ...(res.detail ? { detail: res.detail } : {}),
          });
        } catch (err) {
          this.cfg.sendWs({
            type: CHANNEL_WS_TYPES.TEST_RESULT,
            botId,
            requestId,
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return true;
    }
    return false;
  }

  getRunningBotIds(): string[] {
    return [...this.running.keys()];
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    const entries = [...this.running.values()];
    this.running.clear();
    await Promise.all(entries.map((e) => e.instance.stop().catch(() => {})));
  }
}

let activeChannelManager: ChannelPluginManager | null = null;

export function setActiveChannelPluginManager(mgr: ChannelPluginManager | null): void {
  activeChannelManager = mgr;
}

export function getActiveChannelPluginManager(): ChannelPluginManager | null {
  return activeChannelManager;
}

export function startLifecycleChannelPluginManager(deps: {
  workerUrl: string;
  serverId: string;
  token: string;
  sendWs(msg: Record<string, unknown>): void;
  fallbackSendToSession(sessionName: string, text: string): Promise<void>;
  listSessions(): Array<{ name: string; label?: string; state?: string }>;
  persistBinding(platform: string, channelId: string, botId: string, bindingType: string, target: string): Promise<boolean>;
  removeBinding(platform: string, channelId: string, botId: string): Promise<boolean>;
}): ChannelPluginManager {
  const mgr = new ChannelPluginManager({
    workerUrl: deps.workerUrl,
    serverId: deps.serverId,
    token: deps.token,
    sendWs: deps.sendWs,
    sendToSession: (sessionName, text, opts) => {
      const body = opts?.files?.length ? buildSessionDispatchMessage(text, { files: opts.files }) : text;
      const target = getStoredSession(sessionName);
      if (target && opts?.clientMessageId) {
        return dispatchSessionMessage(target, body, {
          dispatchId: createSendDispatchId(),
          messageId: opts.clientMessageId as SendMessageId,
          deliveryMode: opts.deliveryMode ?? 'queue',
        });
      }
      return deps.fallbackSendToSession(sessionName, body);
    },
    stopSession: async (sessionName) => {
      const { stopSessionNow } = await import('../command-handler.js');
      return stopSessionNow(sessionName);
    },
    listSessions: deps.listSessions,
    persistBinding: (platform, channelId, target, botId) => deps.persistBinding(platform, channelId, botId, 'session', target),
    removeBinding: (platform, channelId, botId) => deps.removeBinding(platform, channelId, botId),
  });
  setActiveChannelPluginManager(mgr);
  void mgr.start().catch(() => {});
  return mgr;
}
