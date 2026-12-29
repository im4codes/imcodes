import { QODER_PROVIDER_ID, type SessionAgentType } from './agent-types.js';
import { CODEBUDDY_PROVIDER_IDS } from './codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from './doubao-cli.js';
import {
  TRAE_AUTH_ACCOUNT_TYPES,
  TRAE_CLI_PROVIDER_ID,
  isTraeAuthAccountType,
  type TraeAuthAccountType,
} from './trae-cli.js';
export { TRAE_AUTH_ACCOUNT_TYPES, isTraeAuthAccountType, type TraeAuthAccountType };

export const PROVIDER_AUTH_MSG = {
  START: 'provider.auth.start',
  SUBMIT_CODE: 'provider.auth.submit_code',
  CANCEL: 'provider.auth.cancel',
  STATE: 'provider.auth.state',
} as const;

export const PROVIDER_AUTH_STATUS = {
  STARTING: 'starting',
  AWAITING_USER: 'awaiting_user',
  COMPLETING: 'completing',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const;

export type ProviderAuthStatus = typeof PROVIDER_AUTH_STATUS[keyof typeof PROVIDER_AUTH_STATUS];

export { QODER_PROVIDER_ID };
export const QODER_CLI_AUTH_PROVIDER_ID = QODER_PROVIDER_ID;

export const AUTO_LOGIN_CAPABLE_AGENT_TYPES = [
  CODEBUDDY_PROVIDER_IDS.CHINA,
  CODEBUDDY_PROVIDER_IDS.INTERNATIONAL,
  DOUBAO_CLI_PROVIDER_ID,
  TRAE_CLI_PROVIDER_ID,
  QODER_CLI_AUTH_PROVIDER_ID,
] as const satisfies readonly SessionAgentType[];

export type AutoLoginCapableAgentType = typeof AUTO_LOGIN_CAPABLE_AGENT_TYPES[number];

const AUTO_LOGIN_CAPABLE_SET: ReadonlySet<string> = new Set(AUTO_LOGIN_CAPABLE_AGENT_TYPES);
const VALID_AUTH_STATUSES: ReadonlySet<string> = new Set(Object.values(PROVIDER_AUTH_STATUS));
const TERMINAL_AUTH_STATUSES: ReadonlySet<ProviderAuthStatus> = new Set([
  PROVIDER_AUTH_STATUS.SUCCEEDED,
  PROVIDER_AUTH_STATUS.FAILED,
  PROVIDER_AUTH_STATUS.CANCELLED,
]);

const FLOW_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
export const PROVIDER_AUTH_MAX_QR_PNG_BYTES = 512 * 1024;
const MAX_QR_DATA_URL_CHARS = Math.ceil((PROVIDER_AUTH_MAX_QR_PNG_BYTES * 4) / 3) + 64;
const MAX_AUTH_URL_CHARS = 2048;
const MAX_CODE_INPUT_CHARS = 4096;
const MAX_DETAIL_CHARS = 240;
const MAX_SESSION_NAME_CHARS = 128;

export function isAutoLoginCapableAgentType(value: unknown): value is AutoLoginCapableAgentType {
  return typeof value === 'string' && AUTO_LOGIN_CAPABLE_SET.has(value);
}

export function isTerminalProviderAuthStatus(status: ProviderAuthStatus): boolean {
  return TERMINAL_AUTH_STATUSES.has(status);
}

export interface ProviderAuthStartMessage {
  type: typeof PROVIDER_AUTH_MSG.START;
  agentId: AutoLoginCapableAgentType;
  sessionName?: string;
  trigger?: 'auto' | 'manual';
  accountType?: TraeAuthAccountType;
}

export interface ProviderAuthSubmitCodeMessage {
  type: typeof PROVIDER_AUTH_MSG.SUBMIT_CODE;
  flowId: string;
  input: string;
}

export interface ProviderAuthCancelMessage {
  type: typeof PROVIDER_AUTH_MSG.CANCEL;
  flowId?: string;
  agentId?: AutoLoginCapableAgentType;
}

export interface ProviderAuthStateMessage {
  type: typeof PROVIDER_AUTH_MSG.STATE;
  flowId: string;
  agentId: AutoLoginCapableAgentType;
  status: ProviderAuthStatus;
  authUrl?: string;
  qrImageDataUrl?: string;
  userCode?: string;
  needsCodeInput?: boolean;
  needsAccountType?: boolean;
  accountType?: TraeAuthAccountType;
  sessionName?: string;
  message?: string;
  error?: string;
  updatedAt: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeBoundedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function validateSafeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_AUTH_URL_CHARS) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function validateSafePngDataUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_QR_DATA_URL_CHARS) return undefined;
  if (!PNG_DATA_URL_RE.test(trimmed)) return undefined;
  return trimmed;
}

export function validateProviderAuthStartMessage(value: unknown): ProviderAuthStartMessage | null {
  if (!isPlainRecord(value)) return null;
  if (value.type !== PROVIDER_AUTH_MSG.START) return null;
  if (!isAutoLoginCapableAgentType(value.agentId)) return null;
  const sessionName = normalizeBoundedString(value.sessionName, MAX_SESSION_NAME_CHARS);
  const trigger = value.trigger === 'auto' || value.trigger === 'manual' ? value.trigger : undefined;
  const accountType = value.agentId === TRAE_CLI_PROVIDER_ID && isTraeAuthAccountType(value.accountType)
    ? value.accountType
    : undefined;
  return {
    type: PROVIDER_AUTH_MSG.START,
    agentId: value.agentId,
    ...(sessionName !== undefined ? { sessionName } : {}),
    ...(trigger !== undefined ? { trigger } : {}),
    ...(accountType !== undefined ? { accountType } : {}),
  };
}

export function validateProviderAuthSubmitCodeMessage(value: unknown): ProviderAuthSubmitCodeMessage | null {
  if (!isPlainRecord(value)) return null;
  if (value.type !== PROVIDER_AUTH_MSG.SUBMIT_CODE) return null;
  if (typeof value.flowId !== 'string' || !FLOW_ID_RE.test(value.flowId)) return null;
  if (typeof value.input !== 'string') return null;
  const trimmed = value.input.trim();
  if (!trimmed || trimmed.length > MAX_CODE_INPUT_CHARS) return null;
  // Disallow control characters / multi-line stdin injection when submitting verification codes or callback URLs.
  if (/[\r\n\0]/.test(trimmed)) return null;
  return {
    type: PROVIDER_AUTH_MSG.SUBMIT_CODE,
    flowId: value.flowId,
    input: trimmed,
  };
}

export function validateProviderAuthCancelMessage(value: unknown): ProviderAuthCancelMessage | null {
  if (!isPlainRecord(value)) return null;
  if (value.type !== PROVIDER_AUTH_MSG.CANCEL) return null;
  if (value.flowId !== undefined && (typeof value.flowId !== 'string' || !FLOW_ID_RE.test(value.flowId))) {
    return null;
  }
  if (value.agentId !== undefined && !isAutoLoginCapableAgentType(value.agentId)) {
    return null;
  }
  const flowId = typeof value.flowId === 'string' ? value.flowId : undefined;
  const agentId = isAutoLoginCapableAgentType(value.agentId) ? value.agentId : undefined;
  if (!flowId && !agentId) return null;
  return {
    type: PROVIDER_AUTH_MSG.CANCEL,
    ...(flowId !== undefined ? { flowId } : {}),
    ...(agentId !== undefined ? { agentId } : {}),
  };
}

export function validateProviderAuthStateMessage(value: unknown): ProviderAuthStateMessage | null {
  if (!isPlainRecord(value)) return null;
  if (value.type !== PROVIDER_AUTH_MSG.STATE) return null;
  if (typeof value.flowId !== 'string' || !FLOW_ID_RE.test(value.flowId)) return null;
  if (!isAutoLoginCapableAgentType(value.agentId)) return null;
  if (typeof value.status !== 'string' || !VALID_AUTH_STATUSES.has(value.status)) return null;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return null;
  const authUrl = validateSafeHttpsUrl(value.authUrl);
  const qrImageDataUrl = validateSafePngDataUrl(value.qrImageDataUrl);
  const userCode = normalizeBoundedString(value.userCode, 64);
  const needsCodeInput = typeof value.needsCodeInput === 'boolean' ? value.needsCodeInput : undefined;
  const needsAccountType = value.agentId === TRAE_CLI_PROVIDER_ID && typeof value.needsAccountType === 'boolean'
    ? value.needsAccountType
    : undefined;
  const accountType = value.agentId === TRAE_CLI_PROVIDER_ID && isTraeAuthAccountType(value.accountType)
    ? value.accountType
    : undefined;
  const sessionName = normalizeBoundedString(value.sessionName, MAX_SESSION_NAME_CHARS);
  const message = normalizeBoundedString(value.message, MAX_DETAIL_CHARS);
  const error = normalizeBoundedString(value.error, MAX_DETAIL_CHARS);
  return {
    type: PROVIDER_AUTH_MSG.STATE,
    flowId: value.flowId,
    agentId: value.agentId,
    status: value.status as ProviderAuthStatus,
    ...(authUrl !== undefined ? { authUrl } : {}),
    ...(qrImageDataUrl !== undefined ? { qrImageDataUrl } : {}),
    ...(userCode !== undefined ? { userCode } : {}),
    ...(needsCodeInput !== undefined ? { needsCodeInput } : {}),
    ...(needsAccountType !== undefined ? { needsAccountType } : {}),
    ...(accountType !== undefined ? { accountType } : {}),
    ...(sessionName !== undefined ? { sessionName } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(error !== undefined ? { error } : {}),
    updatedAt: value.updatedAt,
  };
}
