import {
  QR_AUTH_MODE,
  QR_AUTH_STATUS,
  type QrAuthMode,
  type ServerClaimState,
} from '@shared/anonymous-qr-auth.js';
import type { NodeRole } from '@shared/remote-exec.js';
import { apiFetch } from '../api.js';

export interface CreateQrAuthSessionResponse {
  sessionId: string;
  qrSecret: string;
  pollSecret: string;
  qrUrl: string;
  qrDeepLink: string;
  expiresAt: number;
  mode: QrAuthMode;
}

export interface QrAuthInspectDevice {
  serverId: string;
  nodeId: string | null;
  nodeRole: NodeRole;
  os: string | null;
  arch: string | null;
  name: string;
  claimState: ServerClaimState;
}

export interface QrAuthInspectTeam {
  id: string;
  name: string;
  role: string;
}

export interface QrAuthInspectResponse {
  ok: true;
  sessionId: string;
  mode: QrAuthMode;
  status: typeof QR_AUTH_STATUS.PENDING;
  expiresAt: number;
  device: QrAuthInspectDevice | null;
  teams: QrAuthInspectTeam[];
}

export interface ConfirmQrAuthRequest {
  sessionId: string;
  qrSecret: string;
  teamId?: string | null;
  deviceLabel?: string | null;
}

export interface ConfirmQrAuthResponse {
  ok: true;
  claimed: boolean;
  serverId: string | null;
  nodeId: string | null;
  teamId: string | null;
  mode: QrAuthMode;
}

export type PollQrAuthResponse =
  | { ok: true; status: typeof QR_AUTH_STATUS.PENDING; expiresAt: number }
  | { ok: true; status: typeof QR_AUTH_STATUS.EXPIRED | typeof QR_AUTH_STATUS.CONSUMED | typeof QR_AUTH_STATUS.CANCELLED }
  | {
      ok: true;
      status: typeof QR_AUTH_STATUS.CONFIRMED;
      claimed: boolean;
      serverId: string | null;
      nodeId: string | null;
      teamId: string | null;
      loginExchangeCode?: string;
    };

export interface ExchangeQrAuthRequest {
  sessionId: string;
  pollSecret: string;
  loginExchangeCode: string;
  browserSession?: boolean;
}

export interface ExchangeQrAuthResponse {
  ok: true;
  apiKey?: string | null;
  keyId?: string | null;
  userId: string;
  serverId: string | null;
  nodeId: string | null;
}

/** Create a short-lived `login_and_claim` QR session for Web or Desktop sign-in. */
export async function createQrAuthLogin(): Promise<CreateQrAuthSessionResponse> {
  return apiFetch<CreateQrAuthSessionResponse>('/api/qr-auth/create', {
    method: 'POST',
    expectedUserId: null,
    skipAuthExpired: true,
    body: JSON.stringify({ mode: QR_AUTH_MODE.LOGIN_AND_CLAIM }),
  });
}

/** Inspect a scanned QR session before confirming login/claim. */
export async function inspectQrAuth(sessionId: string, qrSecret: string): Promise<QrAuthInspectResponse> {
  const qs = new URLSearchParams({ s: sessionId, t: qrSecret });
  return apiFetch<QrAuthInspectResponse>(`/api/qr-auth/inspect?${qs.toString()}`);
}

/** Atomically confirm QR login and/or device claim under the authenticated account. */
export async function confirmQrAuth(input: ConfirmQrAuthRequest): Promise<ConfirmQrAuthResponse> {
  const body: ConfirmQrAuthRequest = {
    sessionId: input.sessionId,
    qrSecret: input.qrSecret,
  };
  if (input.teamId) body.teamId = input.teamId;
  if (input.deviceLabel?.trim()) body.deviceLabel = input.deviceLabel.trim();
  return apiFetch<ConfirmQrAuthResponse>('/api/qr-auth/confirm', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** Poll a pending QR session from the login screen. */
export async function pollQrAuth(sessionId: string, pollSecret: string): Promise<PollQrAuthResponse> {
  return apiFetch<PollQrAuthResponse>('/api/qr-auth/poll', {
    method: 'POST',
    expectedUserId: null,
    skipAuthExpired: true,
    body: JSON.stringify({ sessionId, pollSecret }),
  });
}

/** Exchange a one-time `loginExchangeCode` for browser session cookies or a native API key. */
export async function exchangeQrAuth(input: ExchangeQrAuthRequest): Promise<ExchangeQrAuthResponse> {
  return apiFetch<ExchangeQrAuthResponse>('/api/qr-auth/exchange', {
    method: 'POST',
    expectedUserId: null,
    skipAuthExpired: true,
    body: JSON.stringify({
      sessionId: input.sessionId,
      pollSecret: input.pollSecret,
      loginExchangeCode: input.loginExchangeCode,
      ...(input.browserSession !== undefined ? { browserSession: input.browserSession } : {}),
    }),
  });
}

/** Format a 10-digit controlled node ID as `123 456 7890` for confirmation UIs. */
export function formatPublicNodeId(nodeId: string | null | undefined): string {
  if (!nodeId) return '';
  const digits = nodeId.trim();
  if (/^\d{10}$/.test(digits)) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
  }
  return digits;
}
