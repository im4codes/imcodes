/**
 * Canonical unified channel plugin contract shared across server and daemon.
 * Pure runtime-neutral TypeScript (constants, types, and pure helpers only — no Node built-ins).
 */

export const CHANNEL_PLUGINS_API_PATH = '/api/channel-plugins' as const;
export const CHANNEL_WEBHOOK_SUBPATH = '/channel' as const;
export const CHANNEL_DAEMON_BOTS_SUBPATH = '/channel-bots' as const;
export const CHANNEL_SIGNATURE_HEADER = 'X-IMCodes-Signature-256' as const;

export const CHANNEL_TRANSPORTS = {
  LONG_CONN: 'long_conn',
  WEBHOOK: 'webhook',
  OUTBOUND_ONLY: 'outbound_only',
} as const;

export type ChannelTransport = (typeof CHANNEL_TRANSPORTS)[keyof typeof CHANNEL_TRANSPORTS];

export const CHANNEL_CATEGORIES = {
  IM: 'im',
  EMAIL: 'email',
  NOTIFY: 'notify',
  BRIDGE: 'bridge',
} as const;

export type ChannelCategory = (typeof CHANNEL_CATEGORIES)[keyof typeof CHANNEL_CATEGORIES];

export const CHANNEL_BUILTIN_IDS = {
  FEISHU: 'feishu',
  DINGTALK: 'dingtalk',
  WECOM: 'wecom',
  SLACK: 'slack',
  TELEGRAM: 'telegram',
  DISCORD: 'discord',
  TEAMS: 'teams',
  MATTERMOST: 'mattermost',
  MATRIX: 'matrix',
  EMAIL: 'email',
  CUSTOM_BRIDGE: 'custom_bridge',
  GENERIC_WEBHOOK: 'generic_webhook',
} as const;

export type ChannelBuiltinId = (typeof CHANNEL_BUILTIN_IDS)[keyof typeof CHANNEL_BUILTIN_IDS];

export const CHANNEL_RUNTIME_STATUSES = {
  IDLE: 'idle',
  CONNECTING: 'connecting',
  ONLINE: 'online',
  ERROR: 'error',
  STOPPED: 'stopped',
} as const;

export type ChannelRuntimeStatus = (typeof CHANNEL_RUNTIME_STATUSES)[keyof typeof CHANNEL_RUNTIME_STATUSES];

export const CHANNEL_WS_TYPES = {
  BOTS_SYNC: 'channel.bots.sync',
  INBOUND: 'channel.inbound',
  OUTBOUND: 'channel.outbound',
  STATUS: 'channel.status',
  ASK_CARD: 'channel.ask_card',
  APPROVAL_ACTION: 'channel.approval_action',
  TEST_BOT: 'channel.bot.test',
  TEST_RESULT: 'channel.bot.test_result',
} as const;

export type ChannelWsType = (typeof CHANNEL_WS_TYPES)[keyof typeof CHANNEL_WS_TYPES];

export const CHANNEL_LIMITS = {
  MAX_WEBHOOK_BODY_BYTES: 256 * 1024,
  MAX_ATTACHMENT_BYTES: 10 * 1024 * 1024,
  MAX_ATTACHMENTS: 10,
  MAX_MESSAGE_CHARS: 32_000,
  MAX_CONFIG_KEY_CHARS: 128,
  MAX_CONFIG_VALUE_CHARS: 8_192,
  MAX_ALLOWLIST_ENTRIES: 200,
  APPROVAL_TOKEN_TTL_MS: 30 * 60_000,
  DEDUP_TTL_MS: 24 * 60 * 60_000,
  RATE_LIMIT_PER_MIN: 30,
  MAX_REPLY_WATCHERS: 64,
  REPLY_WATCHER_TIMEOUT_MS: 10 * 60_000,
  MAX_PLUGIN_ID_CHARS: 64,
  CLEANUP_INTERVAL_MS: 60 * 60_000,
  RPC_TIMEOUT_MS: 12_000,
} as const;

export const CHANNEL_FIELD_TYPES = {
  STRING: 'string',
  SECRET: 'secret',
  URL: 'url',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
  SELECT: 'select',
} as const;

export type ChannelFieldType = (typeof CHANNEL_FIELD_TYPES)[keyof typeof CHANNEL_FIELD_TYPES];

export interface ChannelFieldOption {
  value: string;
  labelKey: string;
  labelFallback: string;
}

export interface ChannelFieldSchema {
  key: string;
  labelKey: string;
  labelFallback: string;
  type: ChannelFieldType;
  required?: boolean;
  requiredForTransports?: ChannelTransport[];
  placeholder?: string;
  helpKey?: string;
  helpFallback?: string;
  defaultValue?: string;
  options?: ChannelFieldOption[];
}

export interface ChannelPluginManifest {
  id: string;
  name: string;
  category: ChannelCategory;
  transports: ChannelTransport[];
  defaultTransport: ChannelTransport;
  builtin: boolean;
  maxMessageLength: number;
  supportsThreadedReplies: boolean;
  supportsMarkdown: boolean;
  supportsApprovalCards: boolean;
  supportsAttachments: boolean;
  configFields: ChannelFieldSchema[];
  docsHint?: string;
}

export interface ChannelAttachment {
  name: string;
  url?: string;
  localPath?: string;
  cloudDocId?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Optional raw file payload for server-side multipart upload (webhook relay; never logged/persisted). */
  contentBase64?: string;
  /** Optional download auth header (never serialized to client DTOs or logs). */
  authHeader?: string;
}

export interface ChannelInboundEvent {
  pluginId: string;
  botId: string;
  channelId: string;
  channelName?: string;
  senderId: string;
  senderName?: string;
  messageId?: string;
  threadId?: string;
  replyToId?: string;
  text: string;
  attachments?: ChannelAttachment[];
  isCommand: boolean;
  command?: string;
  args?: string[];
  raw?: unknown;
}

export interface ChannelOutboundMessage {
  pluginId: string;
  botId: string;
  channelId: string;
  text: string;
  markdown?: string;
  threadId?: string;
  replyToId?: string;
  attachments?: ChannelAttachment[];
}

export interface ChannelApprovalCard {
  token: string;
  pluginId: string;
  botId: string;
  channelId: string;
  replyToId?: string;
  threadId?: string;
  question: string;
  options: string[];
  recommendedIndex?: number;
  sessionLabel?: string;
  projectName?: string;
  expiresAt: number;
}

export interface ChannelApprovalAction {
  pluginId: string;
  botId: string;
  channelId: string;
  senderId: string;
  senderName?: string;
  messageId?: string;
  replyToId?: string;
  threadId?: string;
  token?: string;
  optionIndex?: number;
  answerText?: string;
  raw?: unknown;
}

export interface ChannelNotifyConfig {
  askQuestion?: boolean;
  workReports?: boolean;
  cronAlerts?: boolean;
  targetChannelId?: string;
}

export interface ChannelBotDto {
  botId: string;
  pluginId: string;
  label: string | null;
  transport: ChannelTransport;
  enabled: boolean;
  defaultServerId: string | null;
  defaultSessionName: string | null;
  allowedChannels: string[];
  allowedUsers: string[];
  notifyConfig: ChannelNotifyConfig;
  configuredKeys: string[];
  runtimeStatus: ChannelRuntimeStatus;
  runtimeError: string | null;
  lastEventAt: number | null;
  webhookUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelBindingDto {
  id: string;
  serverId: string;
  platform: string;
  channelId: string;
  bindingType: string;
  target: string;
  botId: string | null;
  createdAt: number;
}

export interface DaemonChannelBotRecord {
  botId: string;
  pluginId: string;
  label: string | null;
  transport: ChannelTransport;
  enabled: boolean;
  defaultServerId: string | null;
  defaultSessionName: string | null;
  allowedChannels: string[];
  allowedUsers: string[];
  notifyConfig: ChannelNotifyConfig;
  config: Record<string, string>;
  bindings: ChannelBindingDto[];
  configHash: string;
  updatedAt: number;
}

// ── Legacy platform handler compatibility types ─────────────────────────────

export interface BotConfig {
  botId: string;
  userId: string;
  platform: string;
  config: Record<string, string>;
}

export interface InboundMessage {
  platform: string;
  botId: string;
  channelId: string;
  userId: string;
  content: string;
  messageId?: string;
  isCommand: boolean;
  command?: string;
  args?: string[];
  raw: unknown;
}

export interface OutboundMessage {
  platform: string;
  botId: string;
  channelId: string;
  content: string;
  replyToId?: string;
  formatting?: 'plain' | 'markdown' | 'code';
}

export interface PlatformCapabilities {
  maxMessageLength: number;
  supportsThreadedReplies: boolean;
  supportsMarkdown: boolean;
  supportsCodeBlocks: boolean;
  rateLimitPerMin: number;
  requiredConfigKeys: string[];
}

export interface PlatformHandler {
  verifyInbound(req: Request, config: BotConfig): Promise<boolean>;
  normalizeInbound(req: Request, config: BotConfig): Promise<InboundMessage>;
  sendOutbound(msg: OutboundMessage, config: BotConfig): Promise<void>;
  getCapabilities(): PlatformCapabilities;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

const TRANSPORT_SET = new Set<string>(Object.values(CHANNEL_TRANSPORTS));
const CATEGORY_SET = new Set<string>(Object.values(CHANNEL_CATEGORIES));
const STATUS_SET = new Set<string>(Object.values(CHANNEL_RUNTIME_STATUSES));
const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{1,63}$/;

export function isChannelTransport(value: unknown): value is ChannelTransport {
  return typeof value === 'string' && TRANSPORT_SET.has(value);
}

export function isChannelCategory(value: unknown): value is ChannelCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value);
}

export function isChannelRuntimeStatus(value: unknown): value is ChannelRuntimeStatus {
  return typeof value === 'string' && STATUS_SET.has(value);
}

export function isValidChannelPluginId(value: unknown): value is string {
  return typeof value === 'string' && PLUGIN_ID_RE.test(value);
}

export function parseChannelCommand(text: string): { isCommand: boolean; command?: string; args?: string[]; rest: string } {
  const trimmed = text.trim();
  const match = trimmed.match(/^\/([a-z0-9_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/i);
  if (!match) return { isCommand: false, rest: trimmed };
  const command = match[1]!.toLowerCase();
  const rest = (match[2] ?? '').trim();
  const args = rest ? rest.split(/\s+/) : [];
  return { isCommand: true, command, args, rest };
}

export function splitChannelMessage(text: string, maxLength: number): string[] {
  const limit = Math.max(64, Math.floor(maxLength));
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf('\n', limit);
    if (splitAt < Math.floor(limit * 0.4)) {
      splitAt = remaining.lastIndexOf(' ', limit);
    }
    if (splitAt < Math.floor(limit * 0.4)) {
      splitAt = limit;
      // Avoid splitting a UTF-16 surrogate pair
      const code = remaining.charCodeAt(splitAt - 1);
      if (code >= 0xd800 && code <= 0xdbff) splitAt -= 1;
    }
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function formatChannelApprovalCardText(card: ChannelApprovalCard): string {
  const headerParts = ['[IM.codes 审批确认]'];
  if (card.projectName || card.sessionLabel) {
    headerParts.push([card.projectName, card.sessionLabel].filter(Boolean).join(' · '));
  }
  const lines = [headerParts.join(' '), '', card.question];
  if (card.options.length > 0) {
    lines.push('');
    card.options.forEach((opt, idx) => {
      const suffix = card.recommendedIndex === idx ? ' (推荐)' : '';
      lines.push(`${idx + 1}. ${opt}${suffix}`);
    });
    lines.push('', '请直接回复选项序号（如 1）完成确认。');
  }
  return lines.join('\n');
}

export function parseChannelNumericReply(text: string, optionCount: number): number | null {
  if (optionCount <= 0) return null;
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > optionCount) return null;
  return num - 1;
}

export function sanitizeChannelInboundTagValue(value: string | undefined, maxLen = 80): string {
  if (!value) return '';
  return value.replace(/[\r\n\t"<>]/g, ' ').trim().slice(0, maxLen);
}

export function resolveChannelCloudDocUrl(cloudDocId: string, serverUrl?: string): string | null {
  const base = (serverUrl ?? '').trim().replace(/\/+$/, '');
  if (!base || (!base.startsWith('http://') && !base.startsWith('https://'))) return null;
  return `${base}/api/cloud-docs/${encodeURIComponent(cloudDocId)}/download`;
}

export function formatChannelAttachmentLines(
  attachments?: readonly ChannelAttachment[],
  opts?: { serverUrl?: string },
): string {
  if (!attachments || attachments.length === 0) return '';
  return attachments
    .map((a) => {
      if (a.url && (a.url.startsWith('http://') || a.url.startsWith('https://'))) {
        return `- ${a.name}: ${a.url}`;
      }
      if (a.cloudDocId) {
        const docUrl = resolveChannelCloudDocUrl(a.cloudDocId, opts?.serverUrl);
        return docUrl ? `- ${a.name}: ${docUrl}` : '';
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function buildChannelInboundEnvelope(event: ChannelInboundEvent): string {
  const attrs = [
    `platform="${sanitizeChannelInboundTagValue(event.pluginId, 40)}"`,
    `channel="${sanitizeChannelInboundTagValue(event.channelName || event.channelId, 80)}"`,
    `sender="${sanitizeChannelInboundTagValue(event.senderName || event.senderId, 80)}"`,
  ];
  return `<imcodes-channel-inbound ${attrs.join(' ')}>\n${event.text}\n</imcodes-channel-inbound>`;
}
