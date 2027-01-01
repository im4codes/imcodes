/**
 * Shared neutral, pluggable contracts, tool schemas, pure helpers, and config
 * validation for Live Control (realtime audio/video AI computer control).
 *
 * Naming invariant: keep every shared identifier and wire constant neutral
 * (`live-control` / `realtime` / `live`) so any realtime multimodal provider
 * can plug in cleanly.
 */
import { maskTtsApiKey } from './tts-config.js';
import {
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  LIVE_CONTROL_P2P_DEFAULT_WS_PATH,
  LIVE_CONTROL_P2P_MAX_HOST_DISPLAY_NAME_CHARS,
  LIVE_CONTROL_P2P_MAX_HOST_SERVER_ID_CHARS,
  buildLiveControlP2pLoopbackUrl,
  isLiveControlTransport,
  validateLiveControlP2pLocalPort,
  validateLiveControlP2pWsPath,
  type LiveControlTransport,
} from './live-control-p2p.js';

export const LIVE_CONTROL_API_PATH = '/api/live-control' as const;
export const LIVE_CONTROL_COMPUTER_USE_PATH = '/api/live-control/computer-use' as const;
export const LIVE_CONTROL_CONFIG_PATH = '/api/live-control/config' as const;
export const LIVE_CONTROL_CONFIG_PREF_KEY = 'live_control_config_v1' as const;
export const LIVE_CONTROL_AUDIT_SOURCE_ID = 'live-control-user' as const;

export const LIVE_CONTROL_MAX_PROFILES = 12;
export const LIVE_CONTROL_MAX_PROFILE_ID_CHARS = 64;
export const LIVE_CONTROL_MAX_PROFILE_NAME_CHARS = 80;
export const LIVE_CONTROL_MAX_MODEL_CHARS = 128;
export const LIVE_CONTROL_MAX_VOICE_CHARS = 80;
export const LIVE_CONTROL_MAX_API_KEY_CHARS = 512;
export const LIVE_CONTROL_MAX_ENDPOINT_URL_CHARS = 2_048;
export const LIVE_CONTROL_NORMALIZED_COORD_MAX = 1_000;
export const LIVE_CONTROL_MIN_SPEED = 0.25;
export const LIVE_CONTROL_MAX_SPEED = 4;
export const LIVE_CONTROL_MAX_EXTRA_CONFIG_BYTES = 4_096;

export const LIVE_CONTROL_PROVIDER_TYPES = [
  'minicpm-o',
  'openai-realtime',
  'gemini-live',
  'custom',
] as const;
export type LiveControlProviderType = (typeof LIVE_CONTROL_PROVIDER_TYPES)[number];

export const LIVE_CONTROL_VIEW_MODES = [
  'local',
  'single',
  'wall_grid',
  'carousel',
  'chat',
] as const;
export type LiveControlViewMode = (typeof LIVE_CONTROL_VIEW_MODES)[number];

export const LIVE_CHAT_MEDIA_MODES = ['audio', 'camera', 'screen'] as const;
export type LiveChatMediaMode = (typeof LIVE_CHAT_MEDIA_MODES)[number];

export const LIVE_CONTROL_TARGET_HIGHLIGHT = [
  'idle',
  'viewing',
  'acting',
] as const;
export type LiveControlTargetHighlight = (typeof LIVE_CONTROL_TARGET_HIGHLIGHT)[number];

export const LIVE_CONTROL_ACTIONS = [
  'click',
  'double_click',
  'right_click',
  'drag',
  'type_text',
  'press_key',
  'scroll',
  'open_url',
] as const;
export type LiveControlAction = (typeof LIVE_CONTROL_ACTIONS)[number];

export const LIVE_CONTROL_FLEET_OS_FILTERS = ['win', 'mac', 'linux'] as const;
export type LiveControlFleetOsFilter = (typeof LIVE_CONTROL_FLEET_OS_FILTERS)[number];

export const LIVE_CONTROL_TOOLS = Object.freeze({
  LIST_MACHINES: 'list_machines',
  SWITCH_VIEW: 'switch_view',
  INSPECT_SCREEN: 'inspect_screen',
  OPERATE_MACHINE: 'operate_machine',
  OPERATE_FLEET: 'operate_fleet',
  STOP_ACTIONS: 'stop_actions',
  DISPATCH_TO_BRAIN: 'dispatch_to_brain',
  QUERY_TASK_STATUS: 'query_task_status',
  STOP_TASK: 'stop_task',
  GET_SESSION_HISTORY: 'get_session_history',
} as const);
export type LiveControlToolName = (typeof LIVE_CONTROL_TOOLS)[keyof typeof LIVE_CONTROL_TOOLS];
export const LIVE_CONTROL_TOOL_LIST: readonly LiveControlToolName[] = Object.values(LIVE_CONTROL_TOOLS);

const CHAT_MODE_TOOLS = new Set<LiveControlToolName>([
  LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN,
  LIVE_CONTROL_TOOLS.QUERY_TASK_STATUS,
  LIVE_CONTROL_TOOLS.STOP_TASK,
  LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY,
  LIVE_CONTROL_TOOLS.LIST_MACHINES,
]);

export const LIVE_CONTROL_CONFIG_ERRORS = Object.freeze({
  INVALID_REQUEST: 'live_control_invalid_request',
  ENCRYPTION_NOT_CONFIGURED: 'live_control_encryption_not_configured',
  SCOPED_AUTH: 'live_control_auth_required',
  FORBIDDEN: 'live_control_forbidden',
  TOO_MANY_PROFILES: 'live_control_too_many_profiles',
} as const);
export type LiveControlConfigErrorCode =
  (typeof LIVE_CONTROL_CONFIG_ERRORS)[keyof typeof LIVE_CONTROL_CONFIG_ERRORS];

export const LIVE_CONTROL_ALLOWED_ENDPOINT_PROTOCOLS = new Set([
  'ws:',
  'wss:',
  'http:',
  'https:',
]);

/** Reuse the shared API-key masking helper across voice/live-control surfaces. */
export const maskLiveControlApiKey = maskTtsApiKey;

export interface LiveControlToolSchema {
  name: LiveControlToolName;
  description: string;
  parameters: Record<string, unknown>;
}

export function buildLiveControlToolSchemas(options?: { mode?: 'chat' | 'desktop' }): LiveControlToolSchema[] {
  const mode = options?.mode === 'chat' ? 'chat' : 'desktop';
  const targetProp = {
    type: 'string',
    description: 'Target machine selector: #0/local, #1..#16, machine name, or canonical nodeId/serverId.',
  };
  const coordProps = {
    x: {
      type: 'number',
      minimum: 0,
      maximum: LIVE_CONTROL_NORMALIZED_COORD_MAX,
      description: 'Normalized horizontal coordinate in [0, 1000].',
    },
    y: {
      type: 'number',
      minimum: 0,
      maximum: LIVE_CONTROL_NORMALIZED_COORD_MAX,
      description: 'Normalized vertical coordinate in [0, 1000].',
    },
    end_x: {
      type: 'number',
      minimum: 0,
      maximum: LIVE_CONTROL_NORMALIZED_COORD_MAX,
      description: 'Normalized drag destination X coordinate in [0, 1000].',
    },
    end_y: {
      type: 'number',
      minimum: 0,
      maximum: LIVE_CONTROL_NORMALIZED_COORD_MAX,
      description: 'Normalized drag destination Y coordinate in [0, 1000].',
    },
  };
  const actionFields = {
    action: {
      type: 'string',
      enum: [...LIVE_CONTROL_ACTIONS],
    },
    ...coordProps,
    text: { type: 'string', description: 'Text payload for type_text.' },
    key: { type: 'string', description: 'Key/hotkey descriptor for press_key.' },
    delta_x: { type: 'number', description: 'Horizontal scroll delta.' },
    delta_y: { type: 'number', description: 'Vertical scroll delta.' },
    url: { type: 'string', description: 'URL for open_url.' },
  };
  return [
    {
      name: LIVE_CONTROL_TOOLS.LIST_MACHINES,
      description: 'List currently available machines (local, single remote, or desktop wall) with selector indices, OS, online status, and control permissions.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.SWITCH_VIEW,
      description: 'Switch the live vision stream view mode and optional focused target machine.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['mode'],
        properties: {
          mode: { type: 'string', enum: [...LIVE_CONTROL_VIEW_MODES] },
          target: targetProp,
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.INSPECT_SCREEN,
      description: 'Inspect the current screen state (and optionally a high-resolution image or accessibility tree) of a target machine.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: targetProp,
          include_image: { type: 'boolean' },
          include_ui_tree: {
            type: 'boolean',
            description: 'When true, also return compact accessibility tree elements for precise targeting.',
          },
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.OPERATE_MACHINE,
      description: 'Execute a single computer-control action on one machine using normalized [0, 1000] coordinates or accessibility tree element targeting.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          target: targetProp,
          ...actionFields,
          target_text: {
            type: 'string',
            description: 'Optional visible UI element label/text to resolve via accessibility tree before pointer action.',
          },
          element_id: {
            type: 'string',
            description: 'Optional UI element id/index returned by inspect_screen(include_ui_tree=true).',
          },
          use_ui_tree: {
            type: 'boolean',
            description: 'When true, resolve the pointer target through the accessibility tree before acting.',
          },
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.OPERATE_FLEET,
      description: 'Execute a single action or batch_steps across multiple machines selected by all, selector array, or OS filter. Supply either action or batch_steps (not both).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['targets'],
        properties: {
          targets: {
            oneOf: [
              { type: 'string', enum: ['all'] },
              { type: 'array', minItems: 1, items: { type: 'string' } },
              {
                type: 'object',
                additionalProperties: false,
                properties: {
                  os: { type: 'string', enum: [...LIVE_CONTROL_FLEET_OS_FILTERS] },
                },
              },
            ],
          },
          ...actionFields,
          batch_steps: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['action'],
              properties: actionFields,
            },
          },
          confirm_token: {
            type: 'string',
            description: 'Optional confirmation token for multi-machine destructive operations.',
          },
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.STOP_ACTIONS,
      description: 'Immediately cancel pending live-control actions on one target machine or all machines.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: targetProp,
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN,
      description: 'Dispatch an asynchronous instruction to the Brain or an authorized coding session and return immediately with a task reference.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['instruction'],
        properties: {
          instruction: {
            type: 'string',
            description: 'Task instruction to send asynchronously to the target session.',
          },
          session_name: {
            type: 'string',
            description: 'Optional canonical session name (e.g. "deck_myapp_brain"). Omit this field when targeting the active session; never invent placeholder names like "terminal-session".',
          },
          project: {
            type: 'string',
            description: 'Optional project name to select a matching session.',
          },
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.QUERY_TASK_STATUS,
      description: 'Query the live status and latest summary of a Brain task dispatched during this live session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task_ref: {
            type: 'string',
            description: 'Task reference returned by dispatch_to_brain.',
          },
          session_name: {
            type: 'string',
            description: 'Session name tracked in this live session whitelist.',
          },
        },
      },
    },
    {
      name: LIVE_CONTROL_TOOLS.STOP_TASK,
      description: 'Immediately stop a running Brain task tracked in this live session.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task_ref: {
            type: 'string',
            description: 'Task reference returned by dispatch_to_brain.',
          },
          session_name: {
            type: 'string',
            description: 'Session name tracked in this live session whitelist.',
          },
        },
      },
    },
    ...(mode === 'chat'
      ? [{
          name: LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY,
          description: 'Read earlier clean user/assistant conversation turns (and prior voice call summaries) from the currently bound chat session.',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              limit: {
                type: 'integer',
                minimum: 1,
                maximum: 20,
                description: 'Maximum number of recent turns to return (default 8).',
              },
              before_ts: {
                type: 'number',
                description: 'Optional Unix millisecond timestamp to read turns strictly earlier than this time.',
              },
            },
          },
        }]
      : []),
  ].filter((schema) => mode === 'chat'
    ? CHAT_MODE_TOOLS.has(schema.name)
    : schema.name !== LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY);
}

// ─── Pluggable Runtime Interfaces ───────────────────────────────────────────

export interface LiveControlTargetDescriptor {
  id: string;
  selector: string;
  name: string;
  serverId?: string;
  nodeId?: string;
  os?: LiveControlFleetOsFilter | string | null;
  online: boolean;
  canView: boolean;
  canExecute: boolean;
  width?: number;
  height?: number;
  highlight?: LiveControlTargetHighlight;
}

export interface LiveVisionFrame {
  targetId: string;
  width: number;
  height: number;
  mimeType: string;
  dataBase64: string;
  capturedAt: number;
  label?: string;
}

export interface LiveVisionSource {
  readonly id: string;
  listTargets(): LiveControlTargetDescriptor[];
  captureFrame(targetId?: string, opts?: { maxWidth?: number; quality?: number }): Promise<LiveVisionFrame | null>;
  subscribeFrames?(listener: (frame: LiveVisionFrame) => void): () => void;
}

export interface LiveControlActionPayload {
  action: LiveControlAction;
  x?: number;
  y?: number;
  end_x?: number;
  end_y?: number;
  text?: string;
  key?: string;
  delta_x?: number;
  delta_y?: number;
  url?: string;
  target_text?: string;
  element_id?: string;
  use_ui_tree?: boolean;
}

export interface LiveControlSessionMetrics {
  unitSeq: number;
  kvCacheLength?: number;
  wallClockMs?: number;
  generateMs?: number;
  reconnectCount?: number;
  timestamp: number;
}

export interface LiveControlExecutionResult {
  ok: boolean;
  targetId: string;
  message?: string;
  error?: string;
  durationMs?: number;
  image?: LiveVisionFrame | null;
}

export interface LiveControlExecutor {
  executeTool(
    tool: LiveControlToolName,
    args: Record<string, unknown>,
  ): Promise<unknown>;
  stopActions(targetId?: string): Promise<void>;
}

export interface LiveControlProviderProfileStored {
  id: string;
  name: string;
  provider: LiveControlProviderType;
  endpointUrl: string;
  model: string;
  voice?: string | null;
  speed?: number | null;
  apiKeyEncrypted?: string | null;
  extraConfig?: Record<string, unknown> | null;
  transport?: LiveControlTransport;
  hostServerId?: string | null;
  hostDisplayName?: string | null;
  localPort?: number | null;
  wsPath?: string | null;
}

export interface LiveControlProviderConfig {
  id: string;
  name: string;
  provider: LiveControlProviderType;
  endpointUrl: string;
  model: string;
  voice: string | null;
  speed: number | null;
  hasApiKey: boolean;
  maskedApiKey: string | null;
  extraConfig: Record<string, unknown> | null;
  transport?: LiveControlTransport;
  hostServerId?: string | null;
  hostDisplayName?: string | null;
  localPort?: number | null;
  wsPath?: string | null;
}

export interface LiveControlStoredConfig {
  activeProfileId: string | null;
  profiles: LiveControlProviderProfileStored[];
}

export interface LiveControlPublicConfig {
  activeProfileId: string | null;
  profiles: LiveControlProviderConfig[];
}

export interface LiveControlProfileUpdatePayload {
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
  transport?: LiveControlTransport;
  hostServerId?: string | null;
  hostDisplayName?: string | null;
  localPort?: number | null;
  wsPath?: string | null;
}

/**
 * Losslessly converts a public profile to a PUT update payload, preserving P2P
 * routing metadata and provider-specific `extraConfig`.
 */
export function liveControlProfileToUpdate(
  profile: LiveControlProviderConfig,
): LiveControlProfileUpdatePayload {
  const transport: LiveControlTransport = profile.transport === 'p2p' ? 'p2p' : 'direct';
  return {
    id: profile.id,
    name: profile.name,
    provider: profile.provider,
    endpointUrl: profile.endpointUrl,
    model: profile.model,
    voice: profile.voice,
    speed: profile.speed,
    extraConfig: profile.extraConfig ?? null,
    transport,
    ...(transport === 'p2p'
      ? {
          hostServerId: profile.hostServerId ?? null,
          hostDisplayName: profile.hostDisplayName ?? null,
          localPort: profile.localPort ?? null,
          wsPath: profile.wsPath ?? null,
        }
      : {}),
  };
}

export interface LiveControlProviderEvents {
  onStateChange?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error', detail?: string) => void;
  onAudioChunk?: (pcmBase64: string, sampleRate: number) => void;
  onTranscript?: (role: 'user' | 'assistant', text: string, final: boolean) => void;
  onToolCall?: (call: {
    id: string;
    name: string;
    args: Record<string, unknown>;
    /** Origin-bound reply closure that drops stale results after connection rollover. */
    reply?: (result: unknown) => Promise<void>;
  }) => void;
  onMetrics?: (metrics: LiveControlSessionMetrics) => void;
  onError?: (error: Error) => void;
}

export interface LiveControlProvider {
  readonly id: string;
  readonly providerType: LiveControlProviderType;
  isReady?(): boolean;
  connect(opts: {
    config: LiveControlProviderConfig;
    apiKey?: string;
    visionSource: LiveVisionSource;
    executor: LiveControlExecutor;
    tools: LiveControlToolSchema[];
    events?: LiveControlProviderEvents;
    getContextSummary?: () => string;
    /** Optional custom WebSocket factory (e.g. WebRTC P2P DataChannel adapter). */
    createWebSocket?: (url: string, protocols?: string | string[]) => WebSocket;
    /** Optional takeover flag for account-shared realtime hosts. */
    takeover?: boolean;
    /** Optional runtime input mode override (e.g. chat starts in 'audio' and switches to 'multimodal' on camera/screen). */
    inputModeOverride?: 'audio' | 'multimodal';
    /** Optional custom system prompt override for chat realtime conversations. */
    systemPromptOverride?: string;
    /** Optional clean initial context summary (e.g. bound chat session history) injected on connect & reconnect. */
    initialContextSummary?: string;
  }): Promise<void>;
  sendAudioChunk(pcmBase64: string, sampleRate: number): Promise<void>;
  sendVisionFrame(frame: LiveVisionFrame): Promise<void>;
  sendToolResult(callId: string, result: unknown): Promise<void>;
  sendText?(text: string): Promise<void>;
  /** Inject a standalone event and request an immediate spoken reply when supported by the provider. */
  sendSpokenEvent?(text: string): Promise<void>;
  /** Update the chat prompt/seed used on subsequent rolling reconnects after an explicit session rebind. */
  updateChatContext?(ctx: { systemPromptOverride?: string; initialContextSummary?: string }): void;
  /** Dynamically switch input mode on an active session (e.g. audio <-> multimodal rolling switch). */
  setInputMode?(mode: 'audio' | 'multimodal'): Promise<void> | void;
  interrupt?(): Promise<void>;
  /** Called when the app returns to foreground or network comes back online. */
  onResume?(): void;
  disconnect(): Promise<void>;
}

export type LiveControlProviderFactory = () => LiveControlProvider;

// ─── Pure Coordinate, Endpoint & Config Helpers ─────────────────────────────

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value <= min) return min;
  if (value >= max) return max;
  return value;
}

/**
 * Convert normalized `[0, 1000]` coordinates to clamped physical pixel coordinates.
 * Non-finite inputs and non-positive screen dimensions safely return `{ x: 0, y: 0 }`.
 */
export function normalizeCoordinateToPhysical(
  normX: number,
  normY: number,
  width: number,
  height: number,
): { x: number; y: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { x: 0, y: 0 };
  }
  const safeW = Math.floor(width);
  const safeH = Math.floor(height);
  if (safeW <= 0 || safeH <= 0) return { x: 0, y: 0 };
  const cx = clampNumber(normX, 0, LIVE_CONTROL_NORMALIZED_COORD_MAX);
  const cy = clampNumber(normY, 0, LIVE_CONTROL_NORMALIZED_COORD_MAX);
  const maxX = Math.max(0, safeW - 1);
  const maxY = Math.max(0, safeH - 1);
  return {
    x: safeW === 1 ? 0 : Math.round((cx / LIVE_CONTROL_NORMALIZED_COORD_MAX) * maxX),
    y: safeH === 1 ? 0 : Math.round((cy / LIVE_CONTROL_NORMALIZED_COORD_MAX) * maxY),
  };
}

/**
 * Convert physical pixel coordinates to normalized `[0, 1000]` integer coordinates.
 * Non-finite inputs and non-positive screen dimensions safely return `{ x: 0, y: 0 }`.
 */
export function physicalToNormalizedCoordinate(
  x: number,
  y: number,
  width: number,
  height: number,
): { x: number; y: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { x: 0, y: 0 };
  }
  const safeW = Math.floor(width);
  const safeH = Math.floor(height);
  if (safeW <= 0 || safeH <= 0) return { x: 0, y: 0 };
  const maxX = Math.max(0, safeW - 1);
  const maxY = Math.max(0, safeH - 1);
  const cx = clampNumber(x, 0, maxX);
  const cy = clampNumber(y, 0, maxY);
  return {
    x: maxX === 0 ? 0 : Math.round((cx / maxX) * LIVE_CONTROL_NORMALIZED_COORD_MAX),
    y: maxY === 0 ? 0 : Math.round((cy / maxY) * LIVE_CONTROL_NORMALIZED_COORD_MAX),
  };
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validate a client-side live-control endpoint URL.
 * Explicitly permits `localhost`, loopback, and RFC1918 LAN endpoints because
 * realtime model connections are established directly by the client without
 * server-side SSRF egress.
 */
export function validateLiveControlEndpointUrl(
  raw: unknown,
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'endpointUrl must be a string' };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: 'endpointUrl must not contain control characters' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'endpointUrl is required' };
  }
  if (trimmed.length > LIVE_CONTROL_MAX_ENDPOINT_URL_CHARS) {
    return { ok: false, error: `endpointUrl must not exceed ${LIVE_CONTROL_MAX_ENDPOINT_URL_CHARS} characters` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'endpointUrl must be a valid URL' };
  }
  if (!LIVE_CONTROL_ALLOWED_ENDPOINT_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, error: 'endpointUrl protocol must be ws, wss, http, or https' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'endpointUrl must include a hostname' };
  }
  return { ok: true, url: trimmed };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidProviderType(value: unknown): value is LiveControlProviderType {
  return typeof value === 'string' && (LIVE_CONTROL_PROVIDER_TYPES as readonly string[]).includes(value);
}

function sanitizeOptionalString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

function sanitizeSpeed(value: unknown): { ok: true; speed: number | null } | { ok: false; error: string } {
  if (value === undefined || value === null) return { ok: true, speed: null };
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, error: 'speed must be a finite number' };
  }
  if (value < LIVE_CONTROL_MIN_SPEED || value > LIVE_CONTROL_MAX_SPEED) {
    return { ok: false, error: `speed must be between ${LIVE_CONTROL_MIN_SPEED} and ${LIVE_CONTROL_MAX_SPEED}` };
  }
  return { ok: true, speed: value };
}

function utf8ByteLen(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Safely parse persisted `user_preferences[LIVE_CONTROL_CONFIG_PREF_KEY]` JSON
 * without throwing on corrupt or legacy entries.
 */
export function parseStoredLiveControlConfig(raw: unknown): LiveControlStoredConfig {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { activeProfileId: null, profiles: [] };
    try {
      obj = JSON.parse(raw);
    } catch {
      return { activeProfileId: null, profiles: [] };
    }
  }
  if (!isPlainRecord(obj)) return { activeProfileId: null, profiles: [] };
  const rawProfiles = Array.isArray(obj.profiles) ? obj.profiles : [];
  const seenIds = new Set<string>();
  const profiles: LiveControlProviderProfileStored[] = [];
  for (const entry of rawProfiles) {
    if (profiles.length >= LIVE_CONTROL_MAX_PROFILES) break;
    if (!isPlainRecord(entry)) continue;
    const id = sanitizeOptionalString(entry.id, LIVE_CONTROL_MAX_PROFILE_ID_CHARS);
    const name = sanitizeOptionalString(entry.name, LIVE_CONTROL_MAX_PROFILE_NAME_CHARS);
    const model = sanitizeOptionalString(entry.model, LIVE_CONTROL_MAX_MODEL_CHARS);
    if (!id || seenIds.has(id) || !name || !model || !isValidProviderType(entry.provider)) {
      continue;
    }
    const transport: LiveControlTransport = isLiveControlTransport(entry.transport) ? entry.transport : 'direct';
    let endpointUrl: string;
    let hostServerId: string | null = null;
    let hostDisplayName: string | null = null;
    let localPort: number | null = null;
    let wsPath: string | null = null;
    if (transport === 'p2p') {
      hostServerId = sanitizeOptionalString(entry.hostServerId, LIVE_CONTROL_P2P_MAX_HOST_SERVER_ID_CHARS);
      if (!hostServerId) continue;
      hostDisplayName = sanitizeOptionalString(entry.hostDisplayName, LIVE_CONTROL_P2P_MAX_HOST_DISPLAY_NAME_CHARS);
      const portRes = entry.localPort === undefined || entry.localPort === null
        ? { ok: true as const, port: LIVE_CONTROL_P2P_DEFAULT_PORT }
        : validateLiveControlP2pLocalPort(entry.localPort);
      const pathRes = entry.wsPath === undefined || entry.wsPath === null
        ? { ok: true as const, path: LIVE_CONTROL_P2P_DEFAULT_WS_PATH }
        : validateLiveControlP2pWsPath(entry.wsPath);
      if (!portRes.ok || !pathRes.ok) continue;
      localPort = portRes.port;
      wsPath = pathRes.path;
      endpointUrl = buildLiveControlP2pLoopbackUrl(localPort, wsPath);
    } else {
      const urlRes = validateLiveControlEndpointUrl(entry.endpointUrl);
      if (!urlRes.ok) continue;
      endpointUrl = urlRes.url;
    }
    const speedRes = sanitizeSpeed(entry.speed);
    const voice = sanitizeOptionalString(entry.voice, LIVE_CONTROL_MAX_VOICE_CHARS);
    const apiKeyEncrypted = typeof entry.apiKeyEncrypted === 'string' && entry.apiKeyEncrypted.trim()
      ? entry.apiKeyEncrypted.trim()
      : null;
    const extraConfig = isPlainRecord(entry.extraConfig)
      && utf8ByteLen(JSON.stringify(entry.extraConfig)) <= LIVE_CONTROL_MAX_EXTRA_CONFIG_BYTES
      ? entry.extraConfig
      : null;
    seenIds.add(id);
    profiles.push({
      id,
      name,
      provider: entry.provider,
      endpointUrl,
      model,
      voice,
      speed: speedRes.ok ? speedRes.speed : null,
      apiKeyEncrypted,
      extraConfig,
      ...(transport === 'p2p'
        ? { transport, hostServerId, hostDisplayName, localPort, wsPath }
        : { transport: 'direct' as const }),
    });
  }
  const activeCandidate = sanitizeOptionalString(obj.activeProfileId, LIVE_CONTROL_MAX_PROFILE_ID_CHARS);
  const activeProfileId = activeCandidate && seenIds.has(activeCandidate)
    ? activeCandidate
    : (profiles[0]?.id ?? null);
  return { activeProfileId, profiles };
}

export interface SanitizedLiveControlProfileUpdate {
  id: string;
  name: string;
  provider: LiveControlProviderType;
  endpointUrl: string;
  model: string;
  voice: string | null;
  speed: number | null;
  extraConfig: Record<string, unknown> | null;
  transport: LiveControlTransport;
  hostServerId: string | null;
  hostDisplayName: string | null;
  localPort: number | null;
  wsPath: string | null;
  /** Non-empty plaintext API key submitted on PUT; caller MUST encrypt before storing. */
  apiKeyToEncrypt?: string;
  /** Explicit removal requested by caller. */
  clearApiKey?: boolean;
  /** Existing ciphertext preserved when `apiKey` is omitted and `clearApiKey` is not true. */
  preservedApiKeyEncrypted: string | null;
}

export type SanitizeLiveControlConfigUpdateResult =
  | {
      ok: true;
      activeProfileId: string | null;
      profiles: SanitizedLiveControlProfileUpdate[];
      hasNewApiKey: boolean;
    }
  | {
      ok: false;
      error: LiveControlConfigErrorCode;
      message: string;
    };

const ALLOWED_CONFIG_TOP_KEYS = new Set(['activeProfileId', 'profiles']);
const ALLOWED_PROFILE_UPDATE_KEYS = new Set([
  'id',
  'name',
  'provider',
  'endpointUrl',
  'model',
  'voice',
  'speed',
  'apiKey',
  'clearApiKey',
  'extraConfig',
  'transport',
  'hostServerId',
  'hostDisplayName',
  'localPort',
  'wsPath',
]);
const PROFILE_ID_RE = /^[A-Za-z0-9._:-]+$/;

/**
 * Validate and normalize an incoming `PUT /api/live-control/config` payload.
 * Preserves existing encrypted keys when `apiKey` is omitted, clears when
 * `clearApiKey === true`, and marks new keys via `apiKeyToEncrypt` so callers
 * fail closed if encryption is unconfigured.
 */
export function sanitizeLiveControlConfigUpdate(
  raw: unknown,
  existing: LiveControlStoredConfig,
): SanitizeLiveControlConfigUpdateResult {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: 'request body must be a JSON object' };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CONFIG_TOP_KEYS.has(key)) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `unknown field: ${key}` };
    }
  }
  if (!Array.isArray(raw.profiles)) {
    return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: 'profiles must be an array' };
  }
  if (raw.profiles.length > LIVE_CONTROL_MAX_PROFILES) {
    return {
      ok: false,
      error: LIVE_CONTROL_CONFIG_ERRORS.TOO_MANY_PROFILES,
      message: `maximum ${LIVE_CONTROL_MAX_PROFILES} live-control profiles allowed`,
    };
  }

  const existingById = new Map(existing.profiles.map((p) => [p.id, p]));
  const seenIds = new Set<string>();
  const profiles: SanitizedLiveControlProfileUpdate[] = [];
  let hasNewApiKey = false;

  for (let i = 0; i < raw.profiles.length; i += 1) {
    const entry = raw.profiles[i];
    if (!isPlainRecord(entry)) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}] must be an object` };
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_PROFILE_UPDATE_KEYS.has(key)) {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `unknown field in profiles[${i}]: ${key}` };
      }
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id || id.length > LIVE_CONTROL_MAX_PROFILE_ID_CHARS || !PROFILE_ID_RE.test(id)) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].id is invalid` };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `duplicate profile id: ${id}` };
    }
    const name = sanitizeOptionalString(entry.name, LIVE_CONTROL_MAX_PROFILE_NAME_CHARS);
    if (!name) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].name is required` };
    }
    if (!isValidProviderType(entry.provider)) {
      return {
        ok: false,
        error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
        message: `profiles[${i}].provider must be one of ${LIVE_CONTROL_PROVIDER_TYPES.join(', ')}`,
      };
    }
    let transport: LiveControlTransport = 'direct';
    if (entry.transport !== undefined && entry.transport !== null) {
      if (!isLiveControlTransport(entry.transport)) {
        return {
          ok: false,
          error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
          message: `profiles[${i}].transport must be direct or p2p`,
        };
      }
      transport = entry.transport;
    }
    let endpointUrl: string;
    let hostServerId: string | null = null;
    let hostDisplayName: string | null = null;
    let localPort: number | null = null;
    let wsPath: string | null = null;
    if (transport === 'p2p') {
      if (typeof entry.hostServerId !== 'string' || CONTROL_CHAR_RE.test(entry.hostServerId)) {
        return {
          ok: false,
          error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
          message: `profiles[${i}].hostServerId is required for p2p transport`,
        };
      }
      hostServerId = sanitizeOptionalString(entry.hostServerId, LIVE_CONTROL_P2P_MAX_HOST_SERVER_ID_CHARS);
      if (!hostServerId) {
        return {
          ok: false,
          error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
          message: `profiles[${i}].hostServerId is required for p2p transport`,
        };
      }
      if (entry.hostDisplayName !== undefined && entry.hostDisplayName !== null && typeof entry.hostDisplayName !== 'string') {
        return {
          ok: false,
          error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
          message: `profiles[${i}].hostDisplayName must be a string or null`,
        };
      }
      hostDisplayName = sanitizeOptionalString(entry.hostDisplayName, LIVE_CONTROL_P2P_MAX_HOST_DISPLAY_NAME_CHARS);
      const portRes = entry.localPort === undefined || entry.localPort === null
        ? { ok: true as const, port: LIVE_CONTROL_P2P_DEFAULT_PORT }
        : validateLiveControlP2pLocalPort(entry.localPort);
      if (!portRes.ok) {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}]: ${portRes.error}` };
      }
      const pathRes = entry.wsPath === undefined || entry.wsPath === null
        ? { ok: true as const, path: LIVE_CONTROL_P2P_DEFAULT_WS_PATH }
        : validateLiveControlP2pWsPath(entry.wsPath);
      if (!pathRes.ok) {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}]: ${pathRes.error}` };
      }
      localPort = portRes.port;
      wsPath = pathRes.path;
      // Always normalize endpointUrl to loopback for P2P profiles so legacy consumers
      // remain compatible and no external host can be smuggled through endpointUrl.
      endpointUrl = buildLiveControlP2pLoopbackUrl(localPort, wsPath);
    } else {
      const urlRes = validateLiveControlEndpointUrl(entry.endpointUrl);
      if (!urlRes.ok) {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}]: ${urlRes.error}` };
      }
      endpointUrl = urlRes.url;
    }
    const model = sanitizeOptionalString(entry.model, LIVE_CONTROL_MAX_MODEL_CHARS);
    if (!model) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].model is required` };
    }
    const speedRes = sanitizeSpeed(entry.speed);
    if (!speedRes.ok) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}]: ${speedRes.error}` };
    }
    if (entry.voice !== undefined && entry.voice !== null && typeof entry.voice !== 'string') {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].voice must be a string or null` };
    }
    const voice = sanitizeOptionalString(entry.voice, LIVE_CONTROL_MAX_VOICE_CHARS);

    if (entry.extraConfig !== undefined && entry.extraConfig !== null && !isPlainRecord(entry.extraConfig)) {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].extraConfig must be an object or null` };
    }
    const extraConfig = isPlainRecord(entry.extraConfig) ? entry.extraConfig : null;
    if (extraConfig && utf8ByteLen(JSON.stringify(extraConfig)) > LIVE_CONTROL_MAX_EXTRA_CONFIG_BYTES) {
      return {
        ok: false,
        error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
        message: `profiles[${i}].extraConfig exceeds ${LIVE_CONTROL_MAX_EXTRA_CONFIG_BYTES} bytes`,
      };
    }

    if (entry.clearApiKey !== undefined && typeof entry.clearApiKey !== 'boolean') {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].clearApiKey must be a boolean` };
    }
    const clearApiKey = entry.clearApiKey === true;

    let apiKeyToEncrypt: string | undefined;
    if (entry.apiKey !== undefined && entry.apiKey !== null) {
      if (typeof entry.apiKey !== 'string') {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].apiKey must be a string` };
      }
      if (CONTROL_CHAR_RE.test(entry.apiKey)) {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: `profiles[${i}].apiKey contains control characters` };
      }
      const trimmedKey = entry.apiKey.trim();
      if (trimmedKey.length > LIVE_CONTROL_MAX_API_KEY_CHARS) {
        return {
          ok: false,
          error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST,
          message: `profiles[${i}].apiKey exceeds ${LIVE_CONTROL_MAX_API_KEY_CHARS} characters`,
        };
      }
      if (trimmedKey && !clearApiKey) {
        apiKeyToEncrypt = trimmedKey;
        hasNewApiKey = true;
      }
    }

    seenIds.add(id);
    profiles.push({
      id,
      name,
      provider: entry.provider,
      endpointUrl,
      model,
      voice,
      speed: speedRes.speed,
      extraConfig,
      transport,
      hostServerId,
      hostDisplayName,
      localPort,
      wsPath,
      ...(apiKeyToEncrypt ? { apiKeyToEncrypt } : {}),
      ...(clearApiKey ? { clearApiKey: true } : {}),
      preservedApiKeyEncrypted: clearApiKey ? null : (existingById.get(id)?.apiKeyEncrypted ?? null),
    });
  }

  let activeProfileId: string | null = null;
  if (raw.activeProfileId !== undefined && raw.activeProfileId !== null) {
    if (typeof raw.activeProfileId !== 'string') {
      return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: 'activeProfileId must be a string or null' };
    }
    const trimmedActive = raw.activeProfileId.trim();
    if (trimmedActive) {
      if (!seenIds.has(trimmedActive)) {
        return { ok: false, error: LIVE_CONTROL_CONFIG_ERRORS.INVALID_REQUEST, message: 'activeProfileId must reference a saved profile' };
      }
      activeProfileId = trimmedActive;
    }
  } else if (profiles.length > 0) {
    activeProfileId = profiles[0]!.id;
  }

  return { ok: true, activeProfileId, profiles, hasNewApiKey };
}
