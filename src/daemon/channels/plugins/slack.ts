import WebSocket from 'ws';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_RUNTIME_STATUSES,
  formatChannelApprovalCardText,
  formatChannelAttachmentLines,
  parseChannelCommand,
  splitChannelMessage,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelAttachment,
  type ChannelOutboundMessage,
  type DaemonChannelBotRecord,
} from '../../../../shared/channel-plugins.js';
import type {
  DaemonChannelInstance,
  DaemonChannelPlugin,
  DaemonChannelPluginDeps,
  DaemonChannelRuntimeCallbacks,
  DaemonChannelSendResult,
} from '../types.js';
import { prepareChannelAttachments } from '../upload-helper.js';

const SLACK_API_DEFAULT = 'https://slack.com/api';
const SLACK_ACTION_PREFIX = 'imcodes_approve:';

function resolveApiBase(config: Record<string, string>): string {
  const override = (config.apiBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (override && (override.startsWith('http://') || override.startsWith('https://'))) return override;
  return SLACK_API_DEFAULT;
}

function redact(err: unknown, secrets: string[]): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'slack_error');
  for (const s of secrets) {
    if (s && s.length >= 6 && msg.includes(s)) msg = msg.split(s).join('[redacted]');
  }
  return msg.slice(0, 300);
}

function buildBlocks(card: ChannelApprovalCard): Array<Record<string, unknown>> {
  const header = [card.projectName, card.sessionLabel].filter(Boolean).join(' · ');
  const text = header ? `*IM.codes 审批确认 · ${header}*\n${card.question}` : `*IM.codes 审批确认*\n${card.question}`;
  const blocks: Array<Record<string, unknown>> = [
    { type: 'section', text: { type: 'mrkdwn', text } },
  ];
  if (card.options.length > 0) {
    blocks.push({
      type: 'actions',
      elements: card.options.slice(0, 5).map((opt, idx) => ({
        type: 'button',
        text: { type: 'plain_text', text: `${card.recommendedIndex === idx ? '★ ' : ''}${opt}`.slice(0, 75) },
        action_id: `${SLACK_ACTION_PREFIX}${card.token}:${idx}`.slice(0, 255),
        value: JSON.stringify({ token: card.token, optionIndex: idx }),
        ...(card.recommendedIndex === idx ? { style: 'primary' } : {}),
      })),
    });
  }
  return blocks;
}

export const slackLongConnPlugin: DaemonChannelPlugin = {
  id: CHANNEL_BUILTIN_IDS.SLACK,
  maxMessageLength: 3900,
  supportsApprovalCards: true,

  async start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance> {
    const appToken = (bot.config.appToken ?? '').trim();
    const botToken = (bot.config.botToken ?? '').trim();
    const apiBase = resolveApiBase(bot.config);
    const secrets = [appToken, botToken, bot.config.signingSecret].filter((v): v is string => Boolean(v));
    if (!appToken || !botToken) {
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, 'Missing Slack appToken/botToken');
      throw new Error('missing_slack_credentials');
    }

    const fetchImpl = deps?.fetchImpl ?? fetch;
    let stopped = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1000;

    const scheduleReconnect = () => {
      if (stopped || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!stopped) void connect();
      }, backoffMs);
      reconnectTimer.unref?.();
      backoffMs = Math.min(30_000, backoffMs * 2);
    };

    const ackEnvelope = (envelopeId: string | undefined, payload?: Record<string, unknown>) => {
      if (!ws || ws.readyState !== WebSocket.OPEN || !envelopeId) return;
      try {
        ws.send(JSON.stringify({ envelope_id: envelopeId, ...(payload ? { payload } : {}) }));
      } catch { /* ignore */ }
    };

    const connect = async () => {
      if (stopped) return;
      callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.CONNECTING);
      let wsUrl = deps?.gatewayUrl ?? '';
      if (!wsUrl) {
        try {
          const res = await fetchImpl(`${apiBase}/apps.connections.open`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${appToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            signal: AbortSignal.timeout(10_000),
          });
          const data = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
          if (!res.ok || !data.ok || !data.url) {
            throw new Error(`slack_socket_open_failed_${data.error ?? res.status}`);
          }
          wsUrl = data.url;
        } catch (err) {
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
          scheduleReconnect();
          return;
        }
      }

      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
        scheduleReconnect();
        return;
      }

      ws.on('message', (raw) => {
        let frame: { envelope_id?: string; type?: string; payload?: Record<string, unknown> };
        try {
          frame = JSON.parse(String(raw)) as typeof frame;
        } catch {
          return;
        }

        if (frame.type === 'hello') {
          backoffMs = 1000;
          callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ONLINE);
          return;
        }

        if (frame.type === 'disconnect') {
          ackEnvelope(frame.envelope_id);
          try { ws?.close(); } catch { /* ignore */ }
          return;
        }

        // Socket Mode requires immediate ACK with envelope_id.
        ackEnvelope(frame.envelope_id);

        const payload = frame.payload;
        if (!payload) return;

        if (frame.type === 'events_api') {
          const event = payload.event as Record<string, unknown> | undefined;
          if (!event || (event.type !== 'message' && event.type !== 'app_mention')) return;
          if (event.bot_id || event.subtype === 'bot_message' || event.app_id) return;
          const channelId = typeof event.channel === 'string' ? event.channel : '';
          const senderId = typeof event.user === 'string' ? event.user : '';
          const ts = typeof event.ts === 'string' ? event.ts : '';
          if (!channelId || !senderId) return;
          const text = typeof event.text === 'string' ? event.text.replace(/<@[A-Z0-9]+>\s*/g, '').trim() : '';
          const rawFiles = Array.isArray(event.files) ? event.files as Array<Record<string, unknown>> : [];
          const attachments: ChannelAttachment[] = rawFiles
            .filter((f) => typeof f.url_private_download === 'string' || typeof f.url_private === 'string')
            .map((f) => ({
              name: typeof f.name === 'string' ? f.name : 'slack-file',
              url: (typeof f.url_private_download === 'string' ? f.url_private_download : f.url_private) as string,
              ...(typeof f.mimetype === 'string' ? { mimeType: f.mimetype } : {}),
              ...(typeof f.size === 'number' ? { sizeBytes: f.size } : {}),
              authHeader: `Bearer ${botToken}`,
            }));
          if (!text && attachments.length === 0) return;
          const cmd = parseChannelCommand(text);
          void callbacks.onInbound({
            pluginId: CHANNEL_BUILTIN_IDS.SLACK,
            botId: bot.botId,
            channelId,
            senderId,
            ...(ts ? { messageId: `sl:${channelId}:${ts}`, replyToId: ts } : {}),
            ...(typeof event.thread_ts === 'string' && event.thread_ts ? { threadId: event.thread_ts } : {}),
            text: cmd.isCommand ? cmd.rest : text,
            ...(attachments.length > 0 ? { attachments } : {}),
            isCommand: cmd.isCommand,
            command: cmd.command,
            args: cmd.args,
          }).catch(() => {});
          return;
        }

        if (frame.type === 'interactive' && payload.type === 'block_actions') {
          const actions = Array.isArray(payload.actions) ? payload.actions : [];
          const first = actions[0] as Record<string, unknown> | undefined;
          const actionId = typeof first?.action_id === 'string' ? first.action_id : '';
          if (!actionId.startsWith(SLACK_ACTION_PREFIX)) return;
          const parts = actionId.slice(SLACK_ACTION_PREFIX.length).split(':');
          const token = parts[0]?.trim() ?? '';
          const optionIndex = parts[1] !== undefined ? Number(parts[1]) : NaN;
          const channel = payload.channel as { id?: string } | undefined;
          const user = payload.user as { id?: string; username?: string; name?: string } | undefined;
          const msg = payload.message as { ts?: string; thread_ts?: string } | undefined;
          if (!token || !Number.isInteger(optionIndex) || optionIndex < 0 || !channel?.id || !user?.id) return;
          const action: ChannelApprovalAction = {
            pluginId: CHANNEL_BUILTIN_IDS.SLACK,
            botId: bot.botId,
            channelId: channel.id,
            senderId: user.id,
            ...(user.username || user.name ? { senderName: user.username ?? user.name } : {}),
            ...(msg?.ts ? { replyToId: msg.ts } : {}),
            ...(msg?.thread_ts ? { threadId: msg.thread_ts } : {}),
            token,
            optionIndex,
            raw: payload,
          };
          void callbacks.onApprovalAction(action).catch(() => {});
          return;
        }

        if (frame.type === 'slash_commands') {
          const channelId = typeof payload.channel_id === 'string' ? payload.channel_id : '';
          const senderId = typeof payload.user_id === 'string' ? payload.user_id : '';
          const command = typeof payload.command === 'string' ? payload.command.replace(/^\//, '').toLowerCase() : '';
          const text = typeof payload.text === 'string' ? payload.text.trim() : '';
          if (!channelId || !senderId || !command) return;
          void callbacks.onInbound({
            pluginId: CHANNEL_BUILTIN_IDS.SLACK,
            botId: bot.botId,
            channelId,
            senderId,
            senderName: typeof payload.user_name === 'string' ? payload.user_name : undefined,
            text,
            isCommand: true,
            command,
            args: text ? text.split(/\s+/) : [],
          }).catch(() => {});
        }
      });

      ws.on('error', (err) => {
        if (!stopped) callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.ERROR, redact(err, secrets));
      });

      ws.on('close', () => {
        ws = null;
        if (!stopped) scheduleReconnect();
      });
    };

    await connect();

    return {
      async sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult> {
        const prepared = prepareChannelAttachments(msg.attachments);
        const lines = formatChannelAttachmentLines(prepared.links, { serverUrl: deps?.serverUrl });
        const fullText = lines ? `${msg.text || ''}\n\n${lines}`.trim() : (msg.text || '').trim();
        const threadTs = msg.threadId || msg.replyToId;
        let lastId: string | undefined;
        try {
          for (const f of prepared.uploads) {
            const qs = new URLSearchParams({ filename: f.name, length: String(f.bytes.byteLength) });
            const initRes = await fetchImpl(`${apiBase}/files.getUploadURLExternal?${qs.toString()}`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${botToken}` },
              signal: AbortSignal.timeout(10_000),
            });
            const initJson = (await initRes.json().catch(() => ({}))) as { ok?: boolean; upload_url?: string; file_id?: string };
            if (initJson.ok && initJson.upload_url && initJson.file_id) {
              await fetchImpl(initJson.upload_url, {
                method: 'POST',
                headers: { 'Content-Type': f.mimeType },
                body: new Uint8Array(f.bytes),
                signal: AbortSignal.timeout(20_000),
              });
              await fetchImpl(`${apiBase}/files.completeUploadExternal`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  files: [{ id: initJson.file_id, title: f.name }],
                  channel_id: msg.channelId,
                  ...(threadTs ? { thread_ts: threadTs } : {}),
                }),
                signal: AbortSignal.timeout(10_000),
              });
              lastId = initJson.file_id;
            }
          }
          if (!fullText) return prepared.uploads.length > 0 ? { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) } : { ok: false, error: 'empty_outbound_message' };
          for (const chunk of splitChannelMessage(fullText, 3900)) {
            const res = await fetchImpl(`${apiBase}/chat.postMessage`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                channel: msg.channelId,
                text: chunk,
                ...(threadTs ? { thread_ts: threadTs } : {}),
              }),
              signal: AbortSignal.timeout(10_000),
            });
            const json = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string; error?: string };
            if (!res.ok || !json.ok) return { ok: false, error: `slack_api_${json.error ?? res.status}` };
            if (json.ts) lastId = json.ts;
          }
          return { ok: true, ...(lastId ? { externalMessageId: lastId } : {}) };
        } catch (err) {
          return { ok: false, error: redact(err, secrets) };
        }
      },

      async sendApprovalCard(card: ChannelApprovalCard): Promise<DaemonChannelSendResult> {
        try {
          const res = await fetchImpl(`${apiBase}/chat.postMessage`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              channel: card.channelId,
              text: formatChannelApprovalCardText(card),
              blocks: buildBlocks(card),
              ...(card.threadId || card.replyToId ? { thread_ts: card.threadId || card.replyToId } : {}),
            }),
            signal: AbortSignal.timeout(10_000),
          });
          const json = (await res.json().catch(() => ({}))) as { ok?: boolean; ts?: string; error?: string };
          if (!res.ok || !json.ok) return { ok: false, error: `slack_api_${json.error ?? res.status}` };
          return { ok: true, ...(json.ts ? { externalMessageId: json.ts } : {}) };
        } catch (err) {
          return { ok: false, error: redact(err, secrets) };
        }
      },

      async testConnection() {
        try {
          const res = await fetchImpl(`${apiBase}/auth.test`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${botToken}` },
            signal: AbortSignal.timeout(10_000),
          });
          const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
          if (!res.ok || !json.ok) return { ok: false, message: `slack_auth_${json.error ?? res.status}` };
          return { ok: true, message: 'Slack Socket Mode auth verified' };
        } catch (err) {
          return { ok: false, message: redact(err, secrets) };
        }
      },

      async stop() {
        stopped = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (ws) {
          try { ws.close(); } catch { /* ignore */ }
          ws = null;
        }
        callbacks.onStatus(CHANNEL_RUNTIME_STATUSES.STOPPED);
      },
    };
  },
};
