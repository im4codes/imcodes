/**
 * Shared contract for server-managed mobile assistant geofence triggers.
 *
 * Evaluates incoming phone location updates (enter / exit / both) with
 * Haversine distance, hysteresis anti-flap, accuracy filtering, and cooldowns
 * to wake an owner-authorized IM.codes session across pods.
 */

import {
  AUTOMATION_WEBHOOK_CLUSTER_MAX_ENVELOPE_BYTES,
  AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN,
  AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD,
} from './automation-webhook-providers.js';
import {
  MOBILE_ASSISTANT_API_PREFIX,
  normalizeDeviceId,
} from './mobile-assistant.js';
import { SHARE_BROWSER_COMMANDS } from './tab-sharing.js';

export const MOBILE_ASSISTANT_GEOFENCE_EVENT = Object.freeze({
  ENTER: 'enter',
  EXIT: 'exit',
  BOTH: 'both',
} as const);

export type MobileAssistantGeofenceEvent =
  (typeof MOBILE_ASSISTANT_GEOFENCE_EVENT)[keyof typeof MOBILE_ASSISTANT_GEOFENCE_EVENT];

export const MOBILE_ASSISTANT_GEOFENCE_EVENT_LIST: readonly MobileAssistantGeofenceEvent[] = Object.freeze([
  MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER,
  MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT,
  MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH,
]);

export const MOBILE_ASSISTANT_GEOFENCE_STATE = Object.freeze({
  UNKNOWN: 'unknown',
  INSIDE: 'inside',
  OUTSIDE: 'outside',
} as const);

export type MobileAssistantGeofenceState =
  (typeof MOBILE_ASSISTANT_GEOFENCE_STATE)[keyof typeof MOBILE_ASSISTANT_GEOFENCE_STATE];

export const MOBILE_ASSISTANT_GEOFENCE_STATE_LIST: readonly MobileAssistantGeofenceState[] = Object.freeze([
  MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN,
  MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
  MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE,
]);

export const MOBILE_ASSISTANT_GEOFENCE_STATUS = Object.freeze({
  DISPATCHED: 'dispatched',
  DAEMON_OFFLINE: 'daemon_offline',
} as const);

export type MobileAssistantGeofenceStatus =
  (typeof MOBILE_ASSISTANT_GEOFENCE_STATUS)[keyof typeof MOBILE_ASSISTANT_GEOFENCE_STATUS];

export const MOBILE_ASSISTANT_GEOFENCE_SUBPATH = Object.freeze({
  ROOT: '/geofences',
  BY_ID: '/geofences/:id',
} as const);

export const MOBILE_ASSISTANT_GEOFENCE_API_PATH = Object.freeze({
  ROOT: `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_GEOFENCE_SUBPATH.ROOT}`,
  byId: (id: string): string =>
    `${MOBILE_ASSISTANT_API_PREFIX}${MOBILE_ASSISTANT_GEOFENCE_SUBPATH.ROOT}/${encodeURIComponent(id)}`,
} as const);

export const MOBILE_ASSISTANT_GEOFENCE_SOURCE = 'mobile_assistant_geofence' as const;
export const MOBILE_ASSISTANT_GEOFENCE_DAEMON_SEND_TYPE = SHARE_BROWSER_COMMANDS.SESSION_SEND;
export const MOBILE_ASSISTANT_GEOFENCE_SKIP_INLINE_ROUTING_FIELD = AUTOMATION_WEBHOOK_SKIP_INLINE_ROUTING_FIELD;
export const MOBILE_ASSISTANT_GEOFENCE_CLUSTER_MAX_ENVELOPE_BYTES = AUTOMATION_WEBHOOK_CLUSTER_MAX_ENVELOPE_BYTES;
export const MOBILE_ASSISTANT_GEOFENCE_SESSION_NAME_PATTERN = AUTOMATION_WEBHOOK_SESSION_NAME_PATTERN;

export const MOBILE_ASSISTANT_GEOFENCE_LIMITS = Object.freeze({
  MAX_RULES_PER_USER: 32,
  MIN_RADIUS_METERS: 50,
  MAX_RADIUS_METERS: 50_000,
  DEFAULT_RADIUS_METERS: 300,
  MIN_COOLDOWN_SECONDS: 60,
  MAX_COOLDOWN_SECONDS: 86_400,
  DEFAULT_COOLDOWN_SECONDS: 900,
  MAX_NAME_CHARS: 80,
  MAX_PROMPT_CHARS: 1_000,
  MAX_ID_CHARS: 128,
  MAX_SERVER_ID_CHARS: 128,
  MAX_SESSION_NAME_CHARS: 128,
  MIN_HYSTERESIS_METERS: 50,
  HYSTERESIS_RATIO: 0.15,
  MIN_MAX_ACCURACY_METERS: 500,
  ACCURACY_RADIUS_MULTIPLIER: 2,
} as const);

export const MOBILE_ASSISTANT_GEOFENCE_RADIUS_PRESETS: readonly number[] = Object.freeze([
  200,
  500,
  1_000,
  2_000,
]);

export interface MobileAssistantGeofenceRule {
  id: string;
  name: string;
  deviceId: string | null;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  eventType: MobileAssistantGeofenceEvent;
  targetServerId: string;
  targetSessionName: string;
  prompt: string;
  cooldownSeconds: number;
  enabled: boolean;
  lastState: MobileAssistantGeofenceState;
  lastTriggeredAt: number | null;
  lastStatus: MobileAssistantGeofenceStatus | string | null;
  triggerCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateMobileAssistantGeofenceInput {
  name: string;
  deviceId?: string | null;
  latitude: number;
  longitude: number;
  radiusMeters?: number;
  eventType: MobileAssistantGeofenceEvent;
  targetServerId: string;
  targetSessionName: string;
  prompt: string;
  cooldownSeconds?: number;
  enabled?: boolean;
}

export interface UpdateMobileAssistantGeofenceInput {
  name?: string;
  deviceId?: string | null;
  latitude?: number;
  longitude?: number;
  radiusMeters?: number;
  eventType?: MobileAssistantGeofenceEvent;
  targetServerId?: string;
  targetSessionName?: string;
  prompt?: string;
  cooldownSeconds?: number;
  enabled?: boolean;
}

export interface GeofenceEvaluationInput {
  fenceLatitude: number;
  fenceLongitude: number;
  radiusMeters: number;
  eventType: MobileAssistantGeofenceEvent;
  cooldownSeconds: number;
  lastState: MobileAssistantGeofenceState;
  lastTriggeredAt: number | null;
  fixLatitude: number;
  fixLongitude: number;
  accuracyMeters?: number | null;
  now: number;
}

export type GeofenceEvaluationAction =
  | 'ignore_accuracy'
  | 'init'
  | 'noop'
  | 'state_only'
  | 'trigger';

export type GeofenceTransitionDirection = 'enter' | 'exit';

export interface GeofenceEvaluationResult {
  action: GeofenceEvaluationAction;
  distanceMeters: number;
  exitRadiusMeters: number;
  nextState: MobileAssistantGeofenceState;
  transition: GeofenceTransitionDirection | null;
}

const EARTH_RADIUS_METERS = 6_371_000;
const EVENT_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_GEOFENCE_EVENT_LIST);
const STATE_SET: ReadonlySet<string> = new Set(MOBILE_ASSISTANT_GEOFENCE_STATE_LIST);
const SAFE_GEOFENCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const utf8Encoder = new TextEncoder();

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/**
 * Compute great-circle distance in meters using the Haversine formula.
 */
export function computeGeofenceDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const rLat1 = toRadians(lat1);
  const rLat2 = toRadians(lat2);
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const a = sinHalfLat * sinHalfLat + Math.cos(rLat1) * Math.cos(rLat2) * sinHalfLon * sinHalfLon;
  const clamped = Math.min(1, Math.max(0, a));
  const c = 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
  return EARTH_RADIUS_METERS * c;
}

export function formatGeofenceDistanceLabel(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '';
  const roundedMeters = Math.round(meters);
  if (roundedMeters < 1_000) return `${roundedMeters}m`;
  const km = meters / 1_000;
  if (km < 100) return `${km.toFixed(1)}km`;
  return `${Math.round(km)}km`;
}

export function computeGeofenceExitRadiusMeters(radiusMeters: number): number {
  const buffer = Math.max(
    MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_HYSTERESIS_METERS,
    Math.round(radiusMeters * MOBILE_ASSISTANT_GEOFENCE_LIMITS.HYSTERESIS_RATIO),
  );
  return radiusMeters + buffer;
}

export function computeGeofenceMaxAccuracyMeters(radiusMeters: number): number {
  return Math.max(
    MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_MAX_ACCURACY_METERS,
    radiusMeters * MOBILE_ASSISTANT_GEOFENCE_LIMITS.ACCURACY_RADIUS_MULTIPLIER,
  );
}

export function isGeofenceLocationAccuracyAcceptable(
  accuracyMeters: number | null | undefined,
  radiusMeters: number,
): boolean {
  if (accuracyMeters === undefined || accuracyMeters === null) return true;
  if (typeof accuracyMeters !== 'number' || !Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
    return false;
  }
  return accuracyMeters <= computeGeofenceMaxAccuracyMeters(radiusMeters);
}

/**
 * Pure state-transition evaluator with hysteresis anti-flap, poor-accuracy
 * rejection, silent initial-state establishment, and cooldown gating.
 */
export function evaluateGeofenceTransition(input: GeofenceEvaluationInput): GeofenceEvaluationResult {
  const distanceMeters = computeGeofenceDistanceMeters(
    input.fenceLatitude,
    input.fenceLongitude,
    input.fixLatitude,
    input.fixLongitude,
  );
  const exitRadiusMeters = computeGeofenceExitRadiusMeters(input.radiusMeters);

  if (!isGeofenceLocationAccuracyAcceptable(input.accuracyMeters, input.radiusMeters)) {
    return {
      action: 'ignore_accuracy',
      distanceMeters,
      exitRadiusMeters,
      nextState: input.lastState,
      transition: null,
    };
  }

  if (input.lastState === MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN) {
    return {
      action: 'init',
      distanceMeters,
      exitRadiusMeters,
      nextState: distanceMeters <= input.radiusMeters
        ? MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE
        : MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE,
      transition: null,
    };
  }

  const cooldownMs = input.cooldownSeconds * 1_000;
  const cooldownElapsed = input.lastTriggeredAt === null
    || input.lastTriggeredAt === undefined
    || (input.now - input.lastTriggeredAt) >= cooldownMs;

  if (input.lastState === MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE) {
    if (distanceMeters <= input.radiusMeters) {
      const eventMatches = input.eventType === MOBILE_ASSISTANT_GEOFENCE_EVENT.ENTER
        || input.eventType === MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH;
      return {
        action: eventMatches && cooldownElapsed ? 'trigger' : 'state_only',
        distanceMeters,
        exitRadiusMeters,
        nextState: MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
        transition: 'enter',
      };
    }
    return {
      action: 'noop',
      distanceMeters,
      exitRadiusMeters,
      nextState: MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE,
      transition: null,
    };
  }

  if (distanceMeters >= exitRadiusMeters) {
    const eventMatches = input.eventType === MOBILE_ASSISTANT_GEOFENCE_EVENT.EXIT
      || input.eventType === MOBILE_ASSISTANT_GEOFENCE_EVENT.BOTH;
    return {
      action: eventMatches && cooldownElapsed ? 'trigger' : 'state_only',
      distanceMeters,
      exitRadiusMeters,
      nextState: MOBILE_ASSISTANT_GEOFENCE_STATE.OUTSIDE,
      transition: 'exit',
    };
  }

  return {
    action: 'noop',
    distanceMeters,
    exitRadiusMeters,
    nextState: MOBILE_ASSISTANT_GEOFENCE_STATE.INSIDE,
    transition: null,
  };
}

export function normalizeGeofenceId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_ID_CHARS) return null;
  return SAFE_GEOFENCE_ID_RE.test(trimmed) ? trimmed : null;
}

export function normalizeGeofenceName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_NAME_CHARS) return null;
  return trimmed;
}

export function normalizeGeofencePrompt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_PROMPT_CHARS) return null;
  return trimmed;
}

export function normalizeGeofenceLatitude(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -90 || value > 90) return null;
  return value;
}

export function normalizeGeofenceLongitude(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -180 || value > 180) return null;
  return value;
}

export function normalizeGeofenceRadiusMeters(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (
    rounded < MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_RADIUS_METERS
    || rounded > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_RADIUS_METERS
  ) {
    return null;
  }
  return rounded;
}

export function normalizeGeofenceCooldownSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (
    rounded < MOBILE_ASSISTANT_GEOFENCE_LIMITS.MIN_COOLDOWN_SECONDS
    || rounded > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_COOLDOWN_SECONDS
  ) {
    return null;
  }
  return rounded;
}

export function normalizeGeofenceEventType(value: unknown): MobileAssistantGeofenceEvent | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return EVENT_SET.has(trimmed) ? (trimmed as MobileAssistantGeofenceEvent) : null;
}

export function normalizeGeofenceState(value: unknown): MobileAssistantGeofenceState {
  if (typeof value !== 'string') return MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN;
  const trimmed = value.trim().toLowerCase();
  return STATE_SET.has(trimmed)
    ? (trimmed as MobileAssistantGeofenceState)
    : MOBILE_ASSISTANT_GEOFENCE_STATE.UNKNOWN;
}

export function normalizeGeofenceServerId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_SERVER_ID_CHARS) return null;
  return trimmed;
}

export function normalizeGeofenceSessionName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MOBILE_ASSISTANT_GEOFENCE_LIMITS.MAX_SESSION_NAME_CHARS) return null;
  return MOBILE_ASSISTANT_GEOFENCE_SESSION_NAME_PATTERN.test(trimmed) ? trimmed : null;
}

export function normalizeOptionalGeofenceDeviceId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return normalizeDeviceId(value) ?? undefined;
}

export interface GeofenceTriggerMessageInput {
  ruleName: string;
  transition: GeofenceTransitionDirection;
  deviceName: string;
  distanceMeters: number;
  radiusMeters: number;
  timestampMs: number;
  prompt: string;
}

export function formatGeofenceTriggerMessage(input: GeofenceTriggerMessageInput): string {
  const iso = new Date(input.timestampMs).toISOString();
  const dist = Math.round(input.distanceMeters);
  const actionLabel = input.transition === 'enter' ? 'ENTER' : 'EXIT';
  return [
    `[Geofence Trigger: ${actionLabel}]`,
    `Place: ${input.ruleName}`,
    `Device: ${input.deviceName}`,
    `Distance: ${dist}m (radius ${input.radiusMeters}m)`,
    `Time: ${iso}`,
    '',
    input.prompt,
  ].join('\n');
}

function geofenceUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * Build the daemon `session.send` JSON wire payload for a geofence trigger while
 * staying safely inside the PostgreSQL cluster NOTIFY payload budget.
 */
export function buildBoundedGeofenceDaemonPayload(input: {
  serverId: string;
  sessionName: string;
  commandId: string;
  message: GeofenceTriggerMessageInput;
  maxEnvelopeBytes?: number;
}): { payload: string; text: string; envelopeBytes: number } {
  const maxBytes = input.maxEnvelopeBytes ?? MOBILE_ASSISTANT_GEOFENCE_CLUSTER_MAX_ENVELOPE_BYTES;
  const encodeEnvelope = (msg: GeofenceTriggerMessageInput) => {
    const text = formatGeofenceTriggerMessage(msg);
    const payload = JSON.stringify({
      type: MOBILE_ASSISTANT_GEOFENCE_DAEMON_SEND_TYPE,
      session: input.sessionName,
      sessionName: input.sessionName,
      text,
      commandId: input.commandId,
      [MOBILE_ASSISTANT_GEOFENCE_SKIP_INLINE_ROUTING_FIELD]: true,
      externalEventSource: MOBILE_ASSISTANT_GEOFENCE_SOURCE,
    });
    const envelopeJson = JSON.stringify({
      originPodId: 'x'.repeat(64),
      serverId: input.serverId,
      requestId: '0'.repeat(36),
      payload,
    });
    return { payload, text, envelopeBytes: geofenceUtf8ByteLength(envelopeJson) };
  };

  const full = encodeEnvelope(input.message);
  if (full.envelopeBytes <= maxBytes) return full;

  let lo = 0;
  let hi = input.message.prompt.length;
  let best: typeof full | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = encodeEnvelope({
      ...input.message,
      prompt: input.message.prompt.slice(0, mid),
    });
    if (candidate.envelopeBytes <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best ?? encodeEnvelope({ ...input.message, prompt: '' });
}
