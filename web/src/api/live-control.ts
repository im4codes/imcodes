/**
 * Pod-sticky Web API client for Live Control (realtime audio/video AI control).
 *
 * Every `/computer-use` invocation carries `?serverId=<target>` so multi-pod
 * deployments route straight to the pod holding the target daemon/node socket,
 * and propagates `accountUserId` so companion-account scopes stay isolated.
 */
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
  endpointUrl: string;
  model: string;
  voice?: string | null;
  speed?: number | null;
  apiKey?: string | null;
  clearApiKey?: boolean;
  extraConfig?: Record<string, unknown> | null;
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
