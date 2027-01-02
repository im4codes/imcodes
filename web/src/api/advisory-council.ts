/**
 * Pod-sticky Web API client for Advisory Council configuration.
 * All daemon-dependent routes carry `?serverId=` per pod-sticky routing rules.
 */
import {
  ADVISORY_COUNCIL_API_PATH,
  type AdoptableSubSessionDto,
  type AdvisoryCouncilConfig,
  type AdvisoryCouncilSlotConfig,
  type AdvisoryCouncilSlotIdentitySnapshot,
  type AdvisoryCouncilTemplate,
  type AdvisoryDriftAlertPayload,
  type AdvisoryDriftWatchdogMode,
} from '@shared/advisory-council.js';
import type { QuickCollabVoteVisibility } from '@shared/quick-collab-votes.js';
import { relayApiFetch } from '../multi-relay.js';

function withQuery(path: string, params: Record<string, string | null | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'string' && v.trim()) {
      qs.set(k, v.trim());
    }
  }
  const encoded = qs.toString();
  if (!encoded) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${encoded}`;
}

export interface AdvisoryCouncilTemplatesResponse {
  maxAdvisors: number;
  templates: readonly AdvisoryCouncilTemplate[];
}

export interface AdvisoryCouncilConfigResponse {
  serverId: string;
  sessionName: string;
  maxAdvisors: number;
  config: AdvisoryCouncilConfig;
  slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>;
}

export interface ApplyAdvisoryCouncilRequest {
  sessionName: string;
  templateId?: string | null;
  slots?: AdvisoryCouncilSlotConfig[];
  sharedIdentity?: string;
  defaultVisibility?: QuickCollabVoteVisibility;
  timeoutSec?: number;
  driftWatchdogMode?: AdvisoryDriftWatchdogMode;
}

export interface UpdateAdvisoryCouncilIdentitiesRequest {
  sessionName: string;
  sharedIdentity?: string;
  slotId?: string;
  roleGuidance?: string;
}

export interface AckAdvisoryCouncilDriftAlertResponse {
  ok?: boolean;
  alert?: AdvisoryDriftAlertPayload;
  error?: string;
  message?: string;
}

export interface ApplyAdvisoryCouncilResponse {
  ok?: boolean;
  config?: AdvisoryCouncilConfig;
  slotIdentities?: Record<string, AdvisoryCouncilSlotIdentitySnapshot>;
  error?: string;
  message?: string;
}

export async function fetchAdvisoryCouncilTemplates(
  relayOrigin?: string | null,
): Promise<AdvisoryCouncilTemplatesResponse> {
  return relayApiFetch<AdvisoryCouncilTemplatesResponse>(
    relayOrigin,
    `${ADVISORY_COUNCIL_API_PATH}/templates`,
  );
}

export async function fetchAdvisoryCouncilConfig(
  serverId: string,
  sessionName: string,
  relayOrigin?: string | null,
  options?: { includeIdentities?: boolean; signal?: AbortSignal },
): Promise<AdvisoryCouncilConfigResponse> {
  const path = withQuery(`${ADVISORY_COUNCIL_API_PATH}/config`, {
    serverId,
    sessionName,
    ...(options?.includeIdentities ? { includeIdentities: '1' } : {}),
  });
  return relayApiFetch<AdvisoryCouncilConfigResponse>(
    relayOrigin,
    path,
    options?.signal ? { signal: options.signal } : undefined,
  );
}

export async function applyAdvisoryCouncilConfig(
  serverId: string,
  body: ApplyAdvisoryCouncilRequest,
  relayOrigin?: string | null,
): Promise<ApplyAdvisoryCouncilResponse> {
  const path = withQuery(`${ADVISORY_COUNCIL_API_PATH}/apply`, { serverId });
  return relayApiFetch<ApplyAdvisoryCouncilResponse>(relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function updateAdvisoryCouncilIdentities(
  serverId: string,
  body: UpdateAdvisoryCouncilIdentitiesRequest,
  relayOrigin?: string | null,
): Promise<ApplyAdvisoryCouncilResponse> {
  const path = withQuery(`${ADVISORY_COUNCIL_API_PATH}/identities`, { serverId });
  return relayApiFetch<ApplyAdvisoryCouncilResponse>(relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function removeAdvisoryCouncilSlot(
  serverId: string,
  sessionName: string,
  slotId: string,
  relayOrigin?: string | null,
): Promise<ApplyAdvisoryCouncilResponse> {
  const path = withQuery(
    `${ADVISORY_COUNCIL_API_PATH}/slots/${encodeURIComponent(slotId)}`,
    { serverId, sessionName },
  );
  return relayApiFetch<ApplyAdvisoryCouncilResponse>(relayOrigin, path, {
    method: 'DELETE',
  });
}

export async function acknowledgeAdvisoryCouncilDriftAlert(
  serverId: string,
  alertId: string,
  sessionName: string,
  relayOrigin?: string | null,
): Promise<AckAdvisoryCouncilDriftAlertResponse> {
  const path = withQuery(
    `${ADVISORY_COUNCIL_API_PATH}/drift-alerts/${encodeURIComponent(alertId)}/ack`,
    { serverId },
  );
  return relayApiFetch<AckAdvisoryCouncilDriftAlertResponse>(relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify({ sessionName }),
  });
}

export interface AdoptableSubSessionsResponse {
  serverId: string;
  sessionName: string;
  adoptableSubSessions: AdoptableSubSessionDto[];
  daemonOffline?: boolean;
}

export interface AdoptAdvisoryCouncilSubSessionRequest {
  sessionName: string;
  subSessionName: string;
  roleLabel?: string;
  slotId?: string;
  roleGuidance?: string;
}

export interface DetachAdvisoryCouncilSlotRequest {
  sessionName: string;
  slotId?: string;
  subSessionName?: string;
}

export async function fetchAdoptableSubSessions(
  serverId: string,
  sessionName: string,
  relayOrigin?: string | null,
): Promise<AdoptableSubSessionsResponse> {
  const path = withQuery(`${ADVISORY_COUNCIL_API_PATH}/adoptable-subsessions`, { serverId, sessionName });
  return relayApiFetch<AdoptableSubSessionsResponse>(relayOrigin, path);
}

export async function adoptAdvisoryCouncilSubSession(
  serverId: string,
  body: AdoptAdvisoryCouncilSubSessionRequest,
  relayOrigin?: string | null,
): Promise<ApplyAdvisoryCouncilResponse> {
  const path = withQuery(`${ADVISORY_COUNCIL_API_PATH}/adopt`, { serverId });
  return relayApiFetch<ApplyAdvisoryCouncilResponse>(relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function detachAdvisoryCouncilSlot(
  serverId: string,
  body: DetachAdvisoryCouncilSlotRequest,
  relayOrigin?: string | null,
): Promise<ApplyAdvisoryCouncilResponse> {
  const path = withQuery(`${ADVISORY_COUNCIL_API_PATH}/detach`, { serverId });
  return relayApiFetch<ApplyAdvisoryCouncilResponse>(relayOrigin, path, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}
