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

export interface DaemonChannelInstance {
  sendOutbound(msg: ChannelOutboundMessage): Promise<DaemonChannelSendResult>;
  sendApprovalCard?(card: ChannelApprovalCard): Promise<DaemonChannelSendResult>;
  acknowledgeAction?(action: ChannelApprovalAction, text: string): Promise<void>;
  stop(): Promise<void>;
}

export interface DaemonChannelPluginDeps {
  fetchImpl?: typeof fetch;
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
