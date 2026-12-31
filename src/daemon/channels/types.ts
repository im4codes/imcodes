import type {
  ChannelApprovalAction,
  ChannelApprovalCard,
  ChannelInboundEvent,
  ChannelOutboundMessage,
  ChannelRuntimeStatus,
  DaemonChannelBotRecord,
} from '../../../shared/channel-plugins.js';

export interface DaemonChannelSendResult {
  ok: boolean;
  externalMessageId?: string;
  error?: string;
}

export interface DaemonChannelRuntimeCallbacks {
  onInbound(event: ChannelInboundEvent): Promise<void>;
  onApprovalAction(action: ChannelApprovalAction): Promise<void>;
  onStatus(status: ChannelRuntimeStatus, error?: string | null): void;
}

export interface DaemonChannelTestResult {
  ok: boolean;
  message?: string;
  detail?: Record<string, unknown>;
}

export interface DaemonChannelInstance {
  sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult>;
  sendApprovalCard?(card: ChannelApprovalCard): Promise<DaemonChannelSendResult>;
  acknowledgeAction?(action: ChannelApprovalAction, text: string): Promise<void>;
  testConnection?(): Promise<DaemonChannelTestResult>;
  stop(): Promise<void>;
}

export interface DaemonChannelPluginDeps {
  fetchImpl?: typeof fetch;
  /** Optional gateway override for deterministic local mock Gateway tests. */
  gatewayUrl?: string;
  /** Public server base URL used to build authorized CloudDoc links. */
  serverUrl?: string;
}

export interface DaemonChannelPlugin {
  readonly id: string;
  readonly maxMessageLength: number;
  readonly supportsApprovalCards?: boolean;
  start(
    bot: DaemonChannelBotRecord,
    callbacks: DaemonChannelRuntimeCallbacks,
    deps?: DaemonChannelPluginDeps,
  ): Promise<DaemonChannelInstance>;
}
