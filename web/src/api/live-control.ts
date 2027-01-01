/**
 * Pod-sticky Web API client for Live Control (realtime audio/video AI control).
 *
 * Every `/computer-use` invocation carries `?serverId=<target>` so multi-pod
 * deployments route straight to the pod holding the target daemon/node socket,
 * and propagates `accountUserId` so companion-account scopes stay isolated.
 */
import {
  LIVE_CONTROL_P2P_SHARED_HOSTS_PATH,
  LIVE_CONTROL_P2P_TICKET_PATH,
  type LiveControlP2pTicketResponse,
  type LiveControlSharedHost,
} from '@shared/live-control-p2p.js';
import {
  LIVE_CONTROL_SETUP_CONTROL_PATH,
  LIVE_CONTROL_SETUP_DEPLOY_PATH,
  LIVE_CONTROL_SETUP_PROBE_PATH,
  type LiveControlSetupAction,
  type LiveControlSetupHealthInfo,
  type LiveControlSetupMirror,
  type LiveControlSetupProbeResult,
  type LiveControlSetupQuant,
} from '@shared/live-control-setup-script.js';
import {
  LIVE_CONTROL_COMPUTER_USE_PATH,
  LIVE_CONTROL_CONFIG_PATH,
  type LiveControlProviderType,
  type LiveControlPublicConfig,
  type LiveControlToolSchema,
} from '@shared/live-control.js';
import type { ComputerUseHttpEnvelope, ComputerUseToolName } from '@shared/computer-use.js';
import { apiFetch } from '../api.js';

export interface LiveControlConfigResponse extends LiveControlPublicConfig {
  ok: boolean;
  tools: LiveControlToolSchema[];
}

export interface LiveControlProfileUpdate {
  id: string;
  name: string;
  provider: LiveControlProviderType;
  endpointUrl?: string;
  model: string;
  voice?: string | null;
  speed?: number | null;
  apiKey?: string | null;
  clearApiKey?: boolean;
  extraConfig?: Record<string, unknown> | null;
  transport?: 'direct' | 'p2p';
  hostServerId?: string | null;
  hostDisplayName?: string | null;
  localPort?: number | null;
  wsPath?: string | null;
}

export interface LiveControlConfigUpdate {
  activeProfileId: string | null;
  profiles: LiveControlProfileUpdate[];
}

export interface LiveControlComputerUsePayload {
  tool: ComputerUseToolName;
  arguments?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface LiveControlComputerUseOptions {
  signal?: AbortSignal;
  accountUserId?: string | null;
}

function withServerId(path: string, targetServerIdOrNodeId: string): string {
  const trimmed = targetServerIdOrNodeId.trim();
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}serverId=${encodeURIComponent(trimmed)}`;
}

export async function getLiveControlConfig(signal?: AbortSignal): Promise<LiveControlConfigResponse> {
  return apiFetch<LiveControlConfigResponse>(LIVE_CONTROL_CONFIG_PATH, {
    method: 'GET',
    signal,
  });
}

export async function saveLiveControlConfig(
  update: LiveControlConfigUpdate,
  signal?: AbortSignal,
): Promise<LiveControlConfigResponse> {
  return apiFetch<LiveControlConfigResponse>(LIVE_CONTROL_CONFIG_PATH, {
    method: 'PUT',
    body: JSON.stringify(update),
    signal,
  });
}

export async function invokeLiveControlComputerUse(
  targetServerIdOrNodeId: string,
  payload: LiveControlComputerUsePayload,
  signalOrOptions?: AbortSignal | LiveControlComputerUseOptions,
): Promise<ComputerUseHttpEnvelope> {
  const target = targetServerIdOrNodeId.trim();
  if (!target) {
    throw new Error('live_control_target_required');
  }
  const opts: LiveControlComputerUseOptions = signalOrOptions instanceof AbortSignal
    ? { signal: signalOrOptions }
    : (signalOrOptions ?? {});
  return apiFetch<ComputerUseHttpEnvelope>(
    withServerId(LIVE_CONTROL_COMPUTER_USE_PATH, target),
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: opts.signal,
      ...(opts.accountUserId !== undefined ? { accountUserId: opts.accountUserId } : {}),
    },
  );
}

export interface LiveControlSharedHostsResponse {
  ok: boolean;
  hosts: LiveControlSharedHost[];
}

export async function listSharedLiveControlHosts(
  signal?: AbortSignal,
): Promise<LiveControlSharedHost[]> {
  const res = await apiFetch<LiveControlSharedHostsResponse>(LIVE_CONTROL_P2P_SHARED_HOSTS_PATH, {
    method: 'GET',
    signal,
  });
  return Array.isArray(res.hosts) ? res.hosts : [];
}

export async function fetchLiveControlP2pTicket(
  hostServerId: string,
  signal?: AbortSignal,
): Promise<LiveControlP2pTicketResponse> {
  const target = hostServerId.trim();
  if (!target) {
    throw new Error('live_control_target_required');
  }
  return apiFetch<LiveControlP2pTicketResponse>(
    withServerId(LIVE_CONTROL_P2P_TICKET_PATH, target),
    {
      method: 'POST',
      signal,
    },
  );
}

export interface LiveControlSetupProbeResponse {
  ok: boolean;
  serverId: string;
  probe: LiveControlSetupProbeResult;
  oneLineCommand: string;
}

export interface LiveControlSetupDeployResponse {
  ok: boolean;
  serverId: string;
  deploy: {
    ok: boolean;
    started: boolean;
    alreadyRunning?: boolean;
    lockBusy?: boolean;
    pid?: number | null;
    installDir?: string;
    port?: number;
    error?: string;
  };
  oneLineCommand: string;
}

export interface LiveControlSetupControlResponse {
  ok: boolean;
  serverId: string;
  control: {
    ok: boolean;
    action: string;
    port: number;
    installDir: string;
    pending?: boolean;
    started?: boolean;
    pid?: number | null;
    error?: string;
    health: LiveControlSetupHealthInfo;
  };
}

export async function probeLiveControlSetup(
  serverId: string,
  opts: { port?: number; installDir?: string; signal?: AbortSignal } = {},
): Promise<LiveControlSetupProbeResponse> {
  return apiFetch<LiveControlSetupProbeResponse>(
    withServerId(LIVE_CONTROL_SETUP_PROBE_PATH, serverId),
    {
      method: 'POST',
      body: JSON.stringify({
        ...(opts.port !== undefined ? { port: opts.port } : {}),
        ...(opts.installDir ? { installDir: opts.installDir } : {}),
      }),
      signal: opts.signal,
    },
  );
}

export async function deployLiveControlSetup(
  serverId: string,
  opts: {
    mirror?: LiveControlSetupMirror;
    quant?: LiveControlSetupQuant;
    installDir?: string;
    port?: number;
    signal?: AbortSignal;
  } = {},
): Promise<LiveControlSetupDeployResponse> {
  return apiFetch<LiveControlSetupDeployResponse>(
    withServerId(LIVE_CONTROL_SETUP_DEPLOY_PATH, serverId),
    {
      method: 'POST',
      body: JSON.stringify({
        ...(opts.mirror ? { mirror: opts.mirror } : {}),
        ...(opts.quant ? { quant: opts.quant } : {}),
        ...(opts.installDir ? { installDir: opts.installDir } : {}),
        ...(opts.port !== undefined ? { port: opts.port } : {}),
      }),
      signal: opts.signal,
    },
  );
}

export async function controlLiveControlSetup(
  serverId: string,
  opts: {
    action: LiveControlSetupAction;
    installDir?: string;
    port?: number;
    signal?: AbortSignal;
  },
): Promise<LiveControlSetupControlResponse> {
  return apiFetch<LiveControlSetupControlResponse>(
    withServerId(LIVE_CONTROL_SETUP_CONTROL_PATH, serverId),
    {
      method: 'POST',
      body: JSON.stringify({
        action: opts.action,
        ...(opts.installDir ? { installDir: opts.installDir } : {}),
        ...(opts.port !== undefined ? { port: opts.port } : {}),
      }),
      signal: opts.signal,
    },
  );
}
