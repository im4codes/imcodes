import type { Database } from '../db/client.js';
import type {
  BotConfig,
  ChannelApprovalAction,
  ChannelApprovalCard,
  ChannelInboundEvent,
  ChannelOutboundMessage,
  ChannelPluginManifest,
  ChannelTransport,
} from '../../../shared/channel-plugins.js';

export interface ChannelChallengeResult {
  handled: boolean;
  status?: number;
  headers?: Record<string, string>;
  body?: string | Record<string, unknown>;
}

export interface ChannelSendResult {
  ok: boolean;
  externalMessageId?: string;
  error?: string;
}

export interface ChannelTestResult {
  ok: boolean;
  message?: string;
  detail?: Record<string, unknown>;
}

export interface ServerChannelPluginContext {
  bot: BotConfig & {
    transport: ChannelTransport;
    enabled: boolean;
    label: string | null;
    defaultServerId: string | null;
    defaultSessionName: string | null;
    allowedChannels: string[];
    allowedUsers: string[];
    notifyConfig: {
      askQuestion?: boolean;
      workReports?: boolean;
      cronAlerts?: boolean;
      targetChannelId?: string;
    };
  };
  serverUrl: string;
  db?: Database;
  fetchImpl?: typeof fetch;
}

export interface ServerChannelPlugin {
  readonly manifest: ChannelPluginManifest;

  /** Optional GET/POST handshake handler (e.g. Discord PING, WeCom echostr, Custom challenge). */
  handleChallenge?(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelChallengeResult | null>;

  /** Signature / token verification for inbound webhook requests. */
  verifyInbound?(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<boolean>;

  /** Parse an inbound webhook request into a canonical approval action, if applicable. */
  normalizeApprovalAction?(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelApprovalAction | null>;

  /** Parse an inbound webhook request into a canonical message event, or null if non-message event. */
  normalizeInbound?(req: Request, rawBody: string, ctx: ServerChannelPluginContext): Promise<ChannelInboundEvent | null>;

  /** Send a text/markdown/attachment message back to the platform. */
  sendOutbound(msg: ChannelOutboundMessage, ctx: ServerChannelPluginContext): Promise<ChannelSendResult>;

  /** Send an interactive approval card (falls back to formatted numbered text when omitted). */
  sendApprovalCard?(card: ChannelApprovalCard, ctx: ServerChannelPluginContext): Promise<ChannelSendResult>;

  /** Optional callback acknowledgement (e.g. Telegram answerCallbackQuery). */
  acknowledgeAction?(action: ChannelApprovalAction, text: string, ctx: ServerChannelPluginContext): Promise<void>;

  /** Optional connectivity / credential test invoked by POST /api/channel-plugins/bots/:botId/test. */
  testConnection?(ctx: ServerChannelPluginContext): Promise<ChannelTestResult>;
}
