import { normalizeControlledNodeAbiProfile, CONTROLLED_NODE_ABI_MODERN, type ControlledNodeAbiProfile } from './controlled-node-abi.js';
import { DAEMON_MSG } from './daemon-events.js';
import { DAEMON_COMMAND_TYPES } from './daemon-command-types.js';
import type { ControlledNodeCapability } from './controlled-node-capabilities.js';
import type { WindowsAuthenticodeEnrollmentRestore } from './windows-authenticode-enrollment.js';
import type { ControlledNodeUpgradeStatus } from './daemon-upgrade.js';

// Remote-exec / controlled-node protocol shared by daemon (source + controlled
// node), server relay, and the exe build pipeline.
//
// Model: a bound machine ("server" row) is either a FULL daemon (runs local
// agents, can CONTROL other machines) or a passive CONTROLLED node. A controlled
// node can ONLY be controlled and return data — it can never control anything.
// This capability is enforced server-side on the credential's `node_role`, so a
// leaked/extracted controlled-node token is inert for control: the server
// rejects any control API (e.g. /api/machine/exec) from a controlled credential.
//
// Command surface is intentionally minimal: a single one-shot shell command that
// returns captured stdout/stderr/exit code. No interactive PTY, so the controlled
// node needs only child_process (no node-pty) and packages cleanly into a
// self-contained exe.

/** Role of a bound machine. Enforced authoritatively on the server credential. */
export const NODE_ROLE = {
  /** Standard daemon: runs local agents and may control CONTROLLED nodes. */
  FULL: 'full',
  /** Passive node: may only be controlled and return data; controls nothing. */
  CONTROLLED: 'controlled',
} as const;
export type NodeRole = (typeof NODE_ROLE)[keyof typeof NODE_ROLE];

export function isNodeRole(value: unknown): value is NodeRole {
  return value === NODE_ROLE.FULL || value === NODE_ROLE.CONTROLLED;
}

/**
 * Refusal reason when a controlled-node credential reaches a surface reserved
 * for full daemons.
 *
 * Named once because the daemon, the browser and every server guard compare it:
 * a controlled node that starts seeing this is misconfigured, not broken, and
 * the client needs to tell those two apart.
 */
export const NODE_ROLE_REFUSAL = {
  CONTROLLED_NODE: 'controlled_node',
} as const;
export type NodeRoleRefusal = (typeof NODE_ROLE_REFUSAL)[keyof typeof NODE_ROLE_REFUSAL];

/** Shell used to run a one-shot remote command. Default per-OS resolved by node. */
export const REMOTE_EXEC_SHELLS = ['powershell', 'cmd', 'bash', 'sh'] as const;
export type RemoteExecShell = (typeof REMOTE_EXEC_SHELLS)[number];

/** Default one-shot remote exec shell for an enrolled OS (`powershell` on Windows, `sh` elsewhere). */
export function defaultRemoteExecShellForOs(os?: EnrollmentOs): RemoteExecShell {
  return os === 'win' ? 'powershell' : 'sh';
}

/** Default one-shot command timeout: 30 minutes. */
export const REMOTE_EXEC_DEFAULT_TIMEOUT_MS = 1_800_000;
export const REMOTE_EXEC_MIN_TIMEOUT_MS = 1_000;
/** Hard ceiling accepted by every remote-exec boundary: 1 hour. */
export const REMOTE_EXEC_MAX_TIMEOUT_MS = 3_600_000;
/** Hard cap on captured stdout/stderr each; excess is truncated (flagged). */
export const REMOTE_EXEC_MAX_OUTPUT_BYTES = 1_000_000;
/** Per-frame stdout/stderr payload cap; large process chunks are split before WS dispatch. */
export const REMOTE_EXEC_MAX_CHUNK_BYTES = 64 * 1024;
/**
 * A controlled node is considered "online" in DB-backed listings when its last
 * heartbeat is within this window (F1: list presence reads the DB, not per-pod
 * WsBridge). Kept > the daemon heartbeat interval so a healthy node never flaps.
 */
export const MACHINE_PRESENCE_STALENESS_MS = 90_000;
/** Durable server-presence values shared by DB-backed availability readers. */
export const MACHINE_PRESENCE_STATUS = {
  ONLINE: 'online',
  OFFLINE: 'offline',
} as const;
/** Default explicit maximum returned by list_machines / GET /api/machines. */
export const MACHINE_LIST_MAX_ITEMS = 200;
/** Environment variable overriding the machine-list maximum at runtime. */
export const MACHINE_LIST_MAX_ITEMS_ENV = 'IMCODES_MACHINE_LIST_MAX_ITEMS';
/** Query parameter allowing a daemon to declare the maximum machine-list items it can accept. */
export const MACHINE_LIST_MAX_ITEMS_QUERY = 'maxItems' as const;
/** Absolute upper ceiling accepted from IMCODES_MACHINE_LIST_MAX_ITEMS. */
export const MACHINE_LIST_MAX_ITEMS_HARD_CAP = 50_000;

/**
 * Resolve the effective machine-list maximum from `env` (defaults to `process.env`).
 * Strict positive integer only; unset, empty, malformed, zero, or negative values
 * fall back to `MACHINE_LIST_MAX_ITEMS`, and huge valid integers clamp to
 * `MACHINE_LIST_MAX_ITEMS_HARD_CAP`.
 */
export function resolveMachineListMaxItems(env?: Readonly<Record<string, string | undefined>>): number {
  const source = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const raw = source?.[MACHINE_LIST_MAX_ITEMS_ENV];
  if (typeof raw !== 'string') return MACHINE_LIST_MAX_ITEMS;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return MACHINE_LIST_MAX_ITEMS;
  const normalized = trimmed.replace(/^0+/, '');
  if (normalized.length === 0) return MACHINE_LIST_MAX_ITEMS;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed > MACHINE_LIST_MAX_ITEMS_HARD_CAP) {
    return MACHINE_LIST_MAX_ITEMS_HARD_CAP;
  }
  return parsed;
}
/**
 * Every key a strict daemon accepts on a machine-list item.
 *
 * This lives in shared/ because BOTH ends depend on it and they used to depend
 * on it separately: the daemon rejects the whole list on any unknown key, and
 * the Server strips the keys daemons do not know before answering one. Those
 * two lists were maintained by hand, drifted on `hostServerId`, and the control
 * plane went down with `malformed` for every account owning a machine with a
 * canonical host. One list, asserted by test, so the next additive field fails
 * CI instead of production.
 */
/**
 * The keys the Server actually SENDS to an authenticated daemon.
 *
 * `teamIds`/`teamNames` are deliberately NOT here. Group membership is browser
 * presentation; no daemon reads it (`toSummary` maps nodeId/displayName/os/
 * online/execEnabled/role and nothing else). Sending it took the control plane
 * down: the multi-group change started emitting those keys, every daemon built
 * before the matching allow-list entry rejected the WHOLE list as malformed,
 * and an account lost control of every machine the moment ONE of them joined a
 * group. Not sending it fixes every already-deployed daemon without upgrading
 * any of them.
 *
 * Strictly smaller than the tolerated set above: a daemon is told nothing it
 * does not act on, and every action is re-admitted against the DB anyway. The
 * response is built by PICKING these, never by omitting known-unwanted ones --
 * an omit list silently ships each new field to strict daemons the moment
 * someone forgets to extend it, which is exactly how `hostServerId` took the
 * control plane down.
 */
export const DAEMON_MACHINE_LIST_SENT_KEYS: readonly string[] = [
  'serverId', 'nodeId', 'name', 'refName', 'displayName',
  'online', 'nodeRole', 'execEnabled', 'os', 'lastSeenMs',
];

export const MACHINE_LIST_INCLUDE_CAPABILITIES_QUERY = 'includeCapabilities' as const;
export const MACHINE_LIST_INCLUDE_CAPABILITIES_VALUE = '1' as const;
export const MACHINE_LIST_INCLUDE_EXTERNAL_MCP_QUERY = 'includeExternalMcp' as const;
export const MACHINE_LIST_INCLUDE_EXTERNAL_MCP_VALUE = '1' as const;

export const MACHINE_EXTERNAL_MCP_GROUP_MAX_ITEMS = 16;
export const MACHINE_EXTERNAL_MCP_GROUP_MAX_ID_LENGTH = 48;
export const MACHINE_EXTERNAL_MCP_GROUP_MAX_SUMMARY_LENGTH = 240;

export interface MachineExternalMcpGroupSummary {
  id: string;
  summary: string;
  toolCount: number;
}

export function isValidMachineExternalMcpGroups(value: unknown): value is MachineExternalMcpGroupSummary[] {
  if (!Array.isArray(value) || value.length > MACHINE_EXTERNAL_MCP_GROUP_MAX_ITEMS) return false;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    for (const key in record) {
      if (key !== 'id' && key !== 'summary' && key !== 'toolCount') return false;
    }
    if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > MACHINE_EXTERNAL_MCP_GROUP_MAX_ID_LENGTH) {
      return false;
    }
    if (typeof record.summary !== 'string' || record.summary.length === 0 || record.summary.length > MACHINE_EXTERNAL_MCP_GROUP_MAX_SUMMARY_LENGTH) {
      return false;
    }
    if (typeof record.toolCount !== 'number' || !Number.isInteger(record.toolCount) || record.toolCount < 1) {
      return false;
    }
  }
  return true;
}

/** Build the daemon-facing machine DTO by picking, so new fields cannot leak into it. */
export function pickDaemonMachineListItem<T extends object>(
  machine: T,
  options?: { includeCapabilities?: boolean; includeExternalMcp?: boolean },
): Partial<T> {
  const source = machine as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of DAEMON_MACHINE_LIST_SENT_KEYS) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  if (options?.includeCapabilities && source.capabilities !== undefined) {
    picked.capabilities = source.capabilities;
  }
  if (options?.includeExternalMcp && source.externalMcpGroups !== undefined) {
    picked.externalMcpGroups = source.externalMcpGroups;
  }
  return picked as Partial<T>;
}

export const DAEMON_MACHINE_LIST_ITEM_KEYS: ReadonlySet<string> = new Set([
  'serverId', 'nodeId', 'name', 'refName', 'displayName', 'online', 'nodeRole', 'execEnabled', 'os', 'lastSeenMs',
  'accessRole', 'daemonVersion', 'updateAvailable', 'autoUnlockConfigured', 'teamIds', 'teamNames', 'hostServerId',
  'upgradeStatus', 'upgradeTargetVersion', 'upgradeReason', 'capabilities', 'externalMcpGroups',
]);
/** Envelope input bounds (server is the trust boundary; both ends validate). */
export const REMOTE_EXEC_MAX_COMMAND_BYTES = 64 * 1024;
export const REMOTE_EXEC_MAX_CWD_BYTES = 4096;
export const REMOTE_EXEC_CORRELATION_ID_MAX = 128;
export const REMOTE_EXEC_IDEMPOTENCY_KEY_MAX = 128;
/** Diagnostic error returned by the node; bounded independently from stdout/stderr. */
export const REMOTE_EXEC_MAX_ERROR_BYTES = 4096;
/** Worst-case JSON string escaping can expand each UTF-8 byte to a six-byte \\uXXXX sequence. */
export const MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES =
  (REMOTE_EXEC_MAX_OUTPUT_BYTES * 2 + REMOTE_EXEC_MAX_ERROR_BYTES) * 6 + 4096;
/** Streaming duplicates bounded chunks in the terminal result, so allow two escaped result bodies. */
export const MACHINE_EXEC_HTTP_STREAM_MAX_BYTES = MACHINE_EXEC_HTTP_RESPONSE_MAX_BYTES * 2 + 128 * 1024;

/**
 * End-to-end exec outcome, preserved from node → relay → MCP (never collapsed to
 * `{stdout, stderr, exitCode}`). Only `not_dispatched` is retry-safe;
 * `dispatched_no_result` is INDETERMINATE (the command MAY have run as SYSTEM/root).
 */
export const REMOTE_EXEC_OUTCOMES = [
  'not_dispatched',
  'dispatched_no_result',
  'completed',
  'node_timeout',
  'spawn_error',
] as const;
export type RemoteExecOutcome = (typeof REMOTE_EXEC_OUTCOMES)[number];

/** True for outcomes where the command definitively did NOT run (safe to retry). */
export function isRetrySafeOutcome(outcome: RemoteExecOutcome): boolean {
  return outcome === 'not_dispatched';
}

/** Server → controlled node: run one command locally and return the result. */
export interface RemoteExecRequest {
  /** Correlation id for the pending-RPC round trip. */
  requestId: string;
  command: string;
  /** Omit to use the node's OS default (powershell on Windows, sh elsewhere). */
  shell?: RemoteExecShell;
  cwd?: string;
  timeoutMs?: number;
}

/** Controlled node → server: outcome of a RemoteExecRequest. */
export interface RemoteExecResult {
  requestId: string;
  /** True when the process spawned AND exited (any exit code); false on spawn error/timeout. */
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when stdout/stderr hit REMOTE_EXEC_MAX_OUTPUT_BYTES and were cut. */
  truncated?: boolean;
  /** True when the command was killed for exceeding its timeout. */
  timedOut?: boolean;
  durationMs: number;
  /** Populated when ok === false (spawn failure, timeout, unsupported shell). */
  error?: string;
}

/** A controllable machine as surfaced to the source agent (list_machines). */
export interface MachineSummary {
  serverId: string;
  /** Canonical public identity. Present for every controlled-node projection. */
  nodeId?: string;
  name: string;
  os?: EnrollmentOs;
  online: boolean;
  nodeRole: NodeRole;
  lastSeenMs?: number;
  /** Optional for compatibility with owner-only Servers released before machine sharing. */
  accessRole?: MachineAccessRole;
  /** Optional for pre-capability nodes and old Servers. Exact versions only. */
  capabilities?: ControlledNodeCapability[];
  /**
   * The node's own reported release, echoed back only when it parses as an
   * IM.codes version. Absent for a node that has never reported one.
   */
  daemonVersion?: string;
  /** Present only when that reported release is older than the Server's target. */
  updateAvailable?: boolean;
  /** Server-observed controlled-node upgrade lifecycle. */
  upgradeStatus?: ControlledNodeUpgradeStatus;
  upgradeTargetVersion?: string;
  upgradeReason?: string;
  /**
   * Present only when the node confirmed it holds a sign-in secret for auto
   * unlock. The secret itself is never readable from anywhere.
   */
  autoUnlockConfigured?: boolean;
}

export const MACHINE_ACCESS_ROLES = ['owner', 'viewer', 'participant'] as const;
export type MachineAccessRole = (typeof MACHINE_ACCESS_ROLES)[number];

export function isMachineAccessRole(value: unknown): value is MachineAccessRole {
  return typeof value === 'string' && (MACHINE_ACCESS_ROLES as readonly string[]).includes(value);
}

export function canonicalMachineOs(value: unknown): EnrollmentOs | undefined {
  return (typeof value === 'string' && (ENROLLMENT_OSES as readonly string[]).includes(value))
    ? value as EnrollmentOs
    : undefined;
}

// ── Enrollment (pre-paired exe) ──────────────────────────────────────────────
//
// The prebuilt controlled-node exe is generic. At download time the server
// appends a small blob to the exe tail carrying the server URL and a one-time,
// short-TTL enrollment token. On first run the exe reads its own tail, redeems
// the token for a persistent controlled-node credential (server_id + token),
// then burns the enrollment token. A leaked installer is therefore only useful
// within the TTL and only for a single claim.

/** Hard bound on the rendered owner name; also caps the trailer body growth. */
export const ENROLLMENT_OWNER_NAME_MAX_CHARS = 64;

/** Marker delimiting the appended enrollment blob at the exe tail. */
export const ENROLLMENT_BLOB_MAGIC = 'IMCODESENROLLv1';

export interface EnrollmentBlob {
  abiProfile?: ControlledNodeAbiProfile;
  serverUrl: string;
  enrollToken: string;
  /**
   * Display name of the person this installer binds the machine to, so the
   * pre-install consent screen can say whose account it is joining rather than
   * only the product label. The nickname, never the username: the screen is
   * read by someone deciding whether to trust an install, and a login handle is
   * not what they recognise.
   *
   * Optional and additive on purpose: the trailer is JSON, so an older daemon
   * reading a newer installer simply ignores this key, and a newer daemon
   * reading an older installer degrades to the unnamed wording. It is also
   * length-bounded where it is written, because the trailer body has a hard
   * byte ceiling.
   */
  ownerName?: string;
  /**
   * Linux x64 only: opt into installing/enabling the Remote Desktop worker
   * alongside the controlled-node daemon during enrollment.
   *
   * Additive-safe JSON field: older nodes ignore unknown keys cleanly, and
   * omitted / false preserves default headless Linux behavior.
   */
  withRemoteDesktop?: boolean;
}

/** D-A v2 redeem protocol version — explicit, not inferred from optional fields. */
export const ENROLLMENT_REDEEM_VERSION_V2 = 2 as const;

/** Canonical OS vocabulary used by v2 enrollment and artifact selection. */
export const ENROLLMENT_OSES = ['win', 'mac', 'linux'] as const;
export type EnrollmentOs = (typeof ENROLLMENT_OSES)[number];

/**
 * Convert Node's `process.platform` vocabulary to the enrollment wire vocabulary.
 * Unsupported platforms fail closed rather than leaking a value the server cannot
 * bind to a verified artifact.
 */
export function enrollmentOsFromNodePlatform(platform: string): EnrollmentOs {
  if (platform === 'win32') return 'win';
  if (platform === 'darwin') return 'mac';
  if (platform === 'linux') return 'linux';
  throw new Error(`unsupported_enrollment_platform:${platform}`);
}

/** sha256(nodeToken) hex length (lowercase hex, no prefix). */
export const ENROLLMENT_NODE_TOKEN_HASH_HEX_LEN = 64;

/** Node POST body for D-A v2 redeem — all identity fields required. */
export interface EnrollRedeemV2Request {
  version: typeof ENROLLMENT_REDEEM_VERSION_V2;
  enrollToken: string;
  installId: string;
  nodeTokenHash: string;
  hostname: string;
  os: EnrollmentOs;
  arch: string;
  abiProfile?: ControlledNodeAbiProfile;
}

/** Server response for D-A v2 — MUST NOT include a recoverable raw token. */
export interface EnrollRedeemV2Response {
  abiProfile?: ControlledNodeAbiProfile;
  serverId: string;
  nodeId: string;
  nodeRole: typeof NODE_ROLE.CONTROLLED;
  refName?: string;
  displayName?: string;
}

export interface EnrollmentTrailerRange {
  blob: EnrollmentBlob;
  /** Absolute byte offset in the executable where the trailer begins. */
  trailerStart: number;
  /** Trailer byte length (JSON body + footer). */
  trailerLength: number;
  /** Present for signed Windows downloads personalized inside the PE certificate table. */
  windowsAuthenticode?: WindowsAuthenticodeEnrollmentRestore;
}

/** Validate a normalized lowercase hex sha256 nodeTokenHash. */
export function isEnrollmentNodeTokenHash(value: unknown): value is string {
  return typeof value === 'string'
    && value.length === ENROLLMENT_NODE_TOKEN_HASH_HEX_LEN
    && /^[0-9a-f]{64}$/.test(value);
}

// ── Enrollment blob fixed-footer framing (D-A / 10.4) ────────────────────────
//
// Layout appended to the prebuilt executable tail:
//   [ body (JSON) | uint32LE bodyLength | MAGIC | uint8 version ]
// The reader takes a bounded tail, checks the trailing version + MAGIC, reads the
// 4-byte length, and slices the body — random-access, no full-file load, and no
// unclosed boundary (the encoder rejects a body the reader could not locate).

export const ENROLLMENT_BLOB_VERSION = 1;
/** Max JSON body bytes the encoder accepts (and the reader can locate). */
export const ENROLLMENT_BLOB_MAX_BODY_BYTES = 32 * 1024;
// ENROLLMENT_BLOB_MAGIC is ASCII, so byte length === code-unit length (avoids a
// top-level Buffer reference so this module stays importable in the browser).
const ENROLLMENT_MAGIC_BYTE_LENGTH = ENROLLMENT_BLOB_MAGIC.length;
/** Bytes to read from the executable tail to locate the blob. */
export const ENROLLMENT_MAX_TRAILER_BYTES =
  ENROLLMENT_BLOB_MAX_BODY_BYTES + ENROLLMENT_MAGIC_BYTE_LENGTH + 4 + 1;

// The bootstrap page embeds this factory as inline JS, so it has no free variables.
export function createEnrollmentTrailerEncoder(magic: string, version: number, maxBodyBytes: number) {
  return (blob: EnrollmentBlob): Uint8Array<ArrayBuffer> => {
    const encoder = new TextEncoder();
    const body = encoder.encode(JSON.stringify(blob));
    if (body.length > maxBodyBytes) throw new Error('enrollment_blob_too_large');
    const trailer = new Uint8Array(body.length + 4 + magic.length + 1);
    trailer.set(body);
    new DataView(trailer.buffer).setUint32(body.length, body.length, true);
    trailer.set(encoder.encode(magic), body.length + 4);
    trailer[trailer.length - 1] = version;
    return trailer;
  };
}

const encodeEnrollmentTrailerBytes = createEnrollmentTrailerEncoder(
  ENROLLMENT_BLOB_MAGIC, ENROLLMENT_BLOB_VERSION, ENROLLMENT_BLOB_MAX_BODY_BYTES,
);

/** Encode the fixed-footer trailer to append to a prebuilt executable. */
export function encodeEnrollmentTrailer(blob: EnrollmentBlob): Buffer {
  return Buffer.from(encodeEnrollmentTrailerBytes(blob).buffer);
}

/**
 * Decode the enrollment blob from a bounded executable tail (the last
 * `<= ENROLLMENT_MAX_TRAILER_BYTES` bytes). Returns null if absent/malformed.
 */
export function decodeEnrollmentTrailer(tail: Buffer): EnrollmentBlob | null {
  const decoded = decodeEnrollmentTrailerWithRange(tail);
  return decoded?.blob ?? null;
}

/**
 * Sanitize a human-authored owner/desk name into a bounded single line without
 * control characters so it cannot forge extra lines in pre-install warnings.
 */
export function sanitizeEnrollmentOwnerName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, ' ').trim().slice(0, ENROLLMENT_OWNER_NAME_MAX_CHARS);
}

/** Decode the enrollment blob and its exact byte range within the executable.
 * `tailFileOffset` is the absolute file offset of `tail[0]` (defaults to 0 for
 * buffers that start at file origin). Never reads beyond the bounded tail window.
 */
export function decodeEnrollmentTrailerWithRange(
  tail: Buffer,
  tailFileOffset = 0,
): EnrollmentTrailerRange | null {
  const magicLen = ENROLLMENT_MAGIC_BYTE_LENGTH;
  const footerLen = 4 + magicLen + 1;
  if (tail.length < footerLen) return null;
  const version = tail[tail.length - 1];
  if (version !== ENROLLMENT_BLOB_VERSION) return null;
  const magicStart = tail.length - 1 - magicLen;
  if (tail.toString('ascii', magicStart, magicStart + magicLen) !== ENROLLMENT_BLOB_MAGIC) return null;
  const bodyLen = tail.readUInt32LE(magicStart - 4);
  const bodyEnd = magicStart - 4;
  const bodyStart = bodyEnd - bodyLen;
  if (bodyStart < 0 || bodyLen <= 0 || bodyLen > ENROLLMENT_BLOB_MAX_BODY_BYTES) return null;
  const trailerLength = bodyLen + footerLen;
  const trailerStartInTail = bodyStart;
  const trailerStart = tailFileOffset + trailerStartInTail;
  try {
    const parsed = JSON.parse(tail.toString('utf8', bodyStart, bodyEnd)) as Partial<EnrollmentBlob>;
    const abiProfile = normalizeControlledNodeAbiProfile(parsed?.abiProfile);
    if (abiProfile && typeof parsed?.serverUrl === 'string' && typeof parsed?.enrollToken === 'string'
      && /^https?:\/\//.test(parsed.serverUrl) && parsed.enrollToken.length > 0) {
      // The Desk name is the only human-authored field here, and it is rendered
      // into the pre-install scam warning. A display name is chosen by a user, so
      // treat it as hostile input: keep it to a single bounded line with no
      // control characters, otherwise a name containing newlines could forge
      // extra lines inside the very block that warns about being scammed.
      const ownerName = typeof parsed.ownerName === 'string'
        ? sanitizeEnrollmentOwnerName(parsed.ownerName)
        : '';
      return {
        blob: {
          serverUrl: parsed.serverUrl.replace(/\/+$/, ''),
          enrollToken: parsed.enrollToken,
          ...(abiProfile !== CONTROLLED_NODE_ABI_MODERN ? { abiProfile } : {}),
          ...(ownerName ? { ownerName } : {}),
          ...(parsed.withRemoteDesktop === true ? { withRemoteDesktop: true } : {}),
        },
        trailerStart,
        trailerLength,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// ── MACHINE_EXEC / MACHINE_EXEC_RESULT flat wire envelope + validator (10.5) ──
//
// The wire frame is FLAT: `type` and business fields at the same level. Any
// identity/role field in the frame is IGNORED (the server derives authority from
// the DB). The server is the trust boundary and MUST validate before dispatch.

export interface MachineExecFrame {
  correlationId: string;
  /**
   * Reserved wire-compatibility nonce. The relay owns this value and currently
   * sets it to `correlationId`; it is not a durable deduplication key and MUST
   * NOT be interpreted as an exactly-once or retry guarantee.
   */
  idempotencyKey: string;
  command: string;
  shell?: RemoteExecShell;
  cwd?: string;
  timeoutMs?: number;
}

export const REMOTE_EXEC_OUTPUT_STREAMS = ['stdout', 'stderr'] as const;
export type RemoteExecOutputStream = (typeof REMOTE_EXEC_OUTPUT_STREAMS)[number];

/** One ordered, bounded fragment emitted while a command is still running. */
export interface RemoteExecOutputChunk {
  seq: number;
  stream: RemoteExecOutputStream;
  chunk: string;
}

/** Controlled node → server flat output fragment envelope. */
export interface MachineExecChunkFrame extends RemoteExecOutputChunk {
  correlationId: string;
}

/** Controlled node → server flat result envelope (without transport identity). */
export interface MachineExecResultFrame {
  correlationId: string;
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated?: boolean;
  timedOut?: boolean;
  durationMs: number;
  error?: string;
}

export type EnvelopeValidation<T> = { ok: true; value: T } | { ok: false; error: string };

export function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

const MACHINE_EXEC_REQUEST_KEYS = new Set([
  'type',
  'correlationId',
  'idempotencyKey',
  'command',
  'shell',
  'cwd',
  'timeoutMs',
]);

/** Validate an inbound MACHINE_EXEC frame (used by BOTH node and server). */
export function validateMachineExecFrame(raw: unknown): EnvelopeValidation<MachineExecFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_REQUEST_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_COMMAND_TYPES.MACHINE_EXEC) {
    return { ok: false, error: 'invalid_type' };
  }
  const correlationId = r.correlationId;
  if (typeof correlationId !== 'string' || correlationId.length < 1 || correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  const idempotencyKey = r.idempotencyKey;
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > REMOTE_EXEC_IDEMPOTENCY_KEY_MAX) {
    return { ok: false, error: 'invalid_idempotencyKey' };
  }
  const command = r.command;
  if (typeof command !== 'string' || command.length === 0 || utf8ByteLength(command) > REMOTE_EXEC_MAX_COMMAND_BYTES) {
    return { ok: false, error: 'invalid_command' };
  }
  let shell: RemoteExecShell | undefined;
  if (r.shell !== undefined) {
    if (typeof r.shell !== 'string' || !(REMOTE_EXEC_SHELLS as readonly string[]).includes(r.shell)) {
      return { ok: false, error: 'invalid_shell' };
    }
    shell = r.shell as RemoteExecShell;
  }
  let cwd: string | undefined;
  if (r.cwd !== undefined) {
    if (typeof r.cwd !== 'string' || utf8ByteLength(r.cwd) > REMOTE_EXEC_MAX_CWD_BYTES) {
      return { ok: false, error: 'invalid_cwd' };
    }
    cwd = r.cwd;
  }
  let timeoutMs: number | undefined;
  if (r.timeoutMs !== undefined) {
    if (typeof r.timeoutMs !== 'number' || !Number.isInteger(r.timeoutMs) || r.timeoutMs < REMOTE_EXEC_MIN_TIMEOUT_MS || r.timeoutMs > REMOTE_EXEC_MAX_TIMEOUT_MS) {
      return { ok: false, error: 'invalid_timeoutMs' };
    }
    timeoutMs = r.timeoutMs;
  }
  return { ok: true, value: { correlationId, idempotencyKey, command, shell, cwd, timeoutMs } };
}

const MACHINE_EXEC_CHUNK_KEYS = new Set([
  'type',
  'correlationId',
  'seq',
  'stream',
  'chunk',
]);

/** Strictly validate a live output fragment at the controlled-node WS boundary. */
export function validateMachineExecChunkFrame(raw: unknown): EnvelopeValidation<MachineExecChunkFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'not_an_object' };
  }
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_CHUNK_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_MSG.MACHINE_EXEC_CHUNK) return { ok: false, error: 'invalid_type' };
  if (typeof r.correlationId !== 'string'
    || r.correlationId.length < 1
    || r.correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  if (typeof r.seq !== 'number' || !Number.isSafeInteger(r.seq) || r.seq < 0) {
    return { ok: false, error: 'invalid_seq' };
  }
  if (typeof r.stream !== 'string' || !(REMOTE_EXEC_OUTPUT_STREAMS as readonly string[]).includes(r.stream)) {
    return { ok: false, error: 'invalid_stream' };
  }
  if (typeof r.chunk !== 'string' || r.chunk.length === 0 || utf8ByteLength(r.chunk) > REMOTE_EXEC_MAX_CHUNK_BYTES) {
    return { ok: false, error: 'invalid_chunk' };
  }
  return {
    ok: true,
    value: {
      correlationId: r.correlationId,
      seq: r.seq,
      stream: r.stream as RemoteExecOutputStream,
      chunk: r.chunk,
    },
  };
}

const MACHINE_EXEC_RESULT_KEYS = new Set([
  'type',
  'correlationId',
  'ok',
  'exitCode',
  'stdout',
  'stderr',
  'truncated',
  'timedOut',
  'durationMs',
  'error',
]);

/**
 * Strictly validate an inbound MACHINE_EXEC_RESULT frame. The canonical `type`
 * is required at the WS boundary; synthetic callers must inject it before using
 * this validator. Identity and unknown fields are rejected rather than silently
 * trusted or relayed.
 */
export function validateMachineExecResultFrame(raw: unknown): EnvelopeValidation<MachineExecResultFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'not_an_object' };
  }
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_RESULT_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_MSG.MACHINE_EXEC_RESULT) {
    return { ok: false, error: 'invalid_type' };
  }
  const correlationId = r.correlationId;
  if (typeof correlationId !== 'string' || correlationId.length < 1 || correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  if (typeof r.ok !== 'boolean') return { ok: false, error: 'invalid_ok' };
  if (r.exitCode !== null && (typeof r.exitCode !== 'number' || !Number.isSafeInteger(r.exitCode))) {
    return { ok: false, error: 'invalid_exitCode' };
  }
  if (typeof r.stdout !== 'string' || utf8ByteLength(r.stdout) > REMOTE_EXEC_MAX_OUTPUT_BYTES) {
    return { ok: false, error: 'invalid_stdout' };
  }
  if (typeof r.stderr !== 'string' || utf8ByteLength(r.stderr) > REMOTE_EXEC_MAX_OUTPUT_BYTES) {
    return { ok: false, error: 'invalid_stderr' };
  }
  if (r.truncated !== undefined && typeof r.truncated !== 'boolean') {
    return { ok: false, error: 'invalid_truncated' };
  }
  if (r.timedOut !== undefined && typeof r.timedOut !== 'boolean') {
    return { ok: false, error: 'invalid_timedOut' };
  }
  if (typeof r.durationMs !== 'number' || !Number.isSafeInteger(r.durationMs) || r.durationMs < 0) {
    return { ok: false, error: 'invalid_durationMs' };
  }
  if (r.error !== undefined && (typeof r.error !== 'string' || utf8ByteLength(r.error) > REMOTE_EXEC_MAX_ERROR_BYTES)) {
    return { ok: false, error: 'invalid_error' };
  }
  const timedOut = r.timedOut === true;
  const hasErrorField = r.error !== undefined;
  const hasNonEmptyError = typeof r.error === 'string' && r.error.length > 0;
  if (r.ok) {
    if (r.exitCode === null) return { ok: false, error: 'ok_requires_exitCode' };
    if (timedOut) return { ok: false, error: 'ok_forbids_timeout' };
    if (hasErrorField) return { ok: false, error: 'ok_forbids_error' };
  } else {
    if (r.exitCode !== null) return { ok: false, error: 'failure_requires_null_exitCode' };
    if (!hasNonEmptyError) return { ok: false, error: 'failure_requires_error' };
  }
  return {
    ok: true,
    value: {
      correlationId,
      ok: r.ok,
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      ...(r.truncated !== undefined ? { truncated: r.truncated } : {}),
      ...(r.timedOut !== undefined ? { timedOut: r.timedOut } : {}),
      durationMs: r.durationMs,
      ...(r.error !== undefined ? { error: r.error } : {}),
    },
  };
}

export const MACHINE_EXEC_HTTP_PROTOCOL = 'imcodes.machine_exec.http' as const;
export const MACHINE_EXEC_HTTP_ENVELOPE_VERSION = 1 as const;
export const MACHINE_EXEC_HTTP_STREAM_CONTENT_TYPE = 'application/x-ndjson' as const;
export const MACHINE_EXEC_HTTP_STREAM_PROTOCOL = 'imcodes.machine_exec.http_stream' as const;
export const MACHINE_EXEC_HTTP_STREAM_VERSION = 1 as const;

export const MACHINE_EXEC_HTTP_REASONS = [
  'completed',
  'scoped_auth',
  'invalid_request',
  'target_forbidden',
  'exec_disabled',
  'intent_unavailable',
  'target_unavailable',
  'relay_deadline',
  'node_timeout',
  'spawn_error',
  'invalid_result',
] as const;
export type MachineExecHttpReason = (typeof MACHINE_EXEC_HTTP_REASONS)[number];

export interface MachineExecHttpEnvelope {
  protocol: typeof MACHINE_EXEC_HTTP_PROTOCOL;
  version: typeof MACHINE_EXEC_HTTP_ENVELOPE_VERSION;
  outcome: RemoteExecOutcome;
  reason: MachineExecHttpReason;
  ok?: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  timedOut?: boolean;
  durationMs?: number;
  error?: string;
}

const MACHINE_EXEC_HTTP_RESULT_KEYS = [
  'ok',
  'exitCode',
  'stdout',
  'stderr',
  'truncated',
  'timedOut',
  'durationMs',
  'error',
] as const;

export function reasonForRemoteExecOutcome(outcome: RemoteExecOutcome): MachineExecHttpReason {
  if (outcome === 'not_dispatched') return 'target_unavailable';
  if (outcome === 'dispatched_no_result') return 'relay_deadline';
  if (outcome === 'node_timeout') return 'node_timeout';
  if (outcome === 'spawn_error') return 'spawn_error';
  return 'completed';
}

const MACHINE_EXEC_HTTP_PRE_DISPATCH_REASONS = new Set<MachineExecHttpReason>([
  'scoped_auth',
  'invalid_request',
  'target_forbidden',
  'exec_disabled',
  'intent_unavailable',
  'target_unavailable',
]);

function isMachineExecHttpReason(value: unknown): value is MachineExecHttpReason {
  return typeof value === 'string' && (MACHINE_EXEC_HTTP_REASONS as readonly string[]).includes(value);
}

function isRemoteExecOutcome(value: unknown): value is RemoteExecOutcome {
  return typeof value === 'string' && (REMOTE_EXEC_OUTCOMES as readonly string[]).includes(value);
}

function validateMachineExecHttpReasonForOutcome(outcome: RemoteExecOutcome, reason: MachineExecHttpReason): boolean {
  if (outcome === 'not_dispatched') return MACHINE_EXEC_HTTP_PRE_DISPATCH_REASONS.has(reason);
  if (outcome === 'dispatched_no_result') return reason === 'relay_deadline' || reason === 'invalid_result';
  if (outcome === 'node_timeout') return reason === 'node_timeout';
  if (outcome === 'spawn_error') return reason === 'spawn_error';
  return reason === 'completed';
}

function validateMachineExecHttpResultForOutcome(outcome: RemoteExecOutcome, result: MachineExecResultFrame): boolean {
  if (outcome === 'completed') return result.ok === true && result.exitCode !== null && result.timedOut === false && result.error === undefined;
  if (outcome === 'node_timeout') return result.ok === false && result.exitCode === null && result.timedOut === true && typeof result.error === 'string' && result.error.length > 0;
  if (outcome === 'spawn_error') return result.ok === false && result.exitCode === null && result.timedOut === false && typeof result.error === 'string' && result.error.length > 0;
  return false;
}

export function encodeMachineExecHttpEnvelope(
  outcome: RemoteExecOutcome,
  result?: RemoteExecResult,
  reason: MachineExecHttpReason = reasonForRemoteExecOutcome(outcome),
): MachineExecHttpEnvelope {
  if (!validateMachineExecHttpReasonForOutcome(outcome, reason)) {
    throw new Error(`invalid_machine_exec_http_reason:${outcome}:${reason}`);
  }
  const normalized = result ? validateMachineExecResultFrame({
    type: DAEMON_MSG.MACHINE_EXEC_RESULT,
    correlationId: 'http-envelope',
    ok: result.ok,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated ?? false,
    timedOut: result.timedOut ?? false,
    durationMs: result.durationMs,
    error: result.error,
  }) : undefined;
  if (result && !normalized?.ok) throw new Error(`invalid_machine_exec_http_result:${normalized?.error}`);
  if (outcome === 'completed' || outcome === 'node_timeout' || outcome === 'spawn_error') {
    if (!normalized?.ok) throw new Error(`missing_machine_exec_http_result:${outcome}`);
    if (!validateMachineExecHttpResultForOutcome(outcome, normalized.value)) {
      throw new Error(`machine_exec_http_result_outcome_mismatch:${outcome}`);
    }
  } else if (result) {
    throw new Error(`forbidden_machine_exec_http_result:${outcome}`);
  }
  return {
    protocol: MACHINE_EXEC_HTTP_PROTOCOL,
    version: MACHINE_EXEC_HTTP_ENVELOPE_VERSION,
    outcome,
    reason,
    ...(result
      ? {
          ok: result.ok,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: result.timedOut ?? false,
          truncated: result.truncated ?? false,
          durationMs: result.durationMs,
          ...(result.error ? { error: result.error } : {}),
        }
      : {}),
  };
}

const MACHINE_EXEC_HTTP_ENVELOPE_KEYS = new Set([
  'protocol',
  'version',
  'outcome',
  'reason',
  'ok',
  'exitCode',
  'stdout',
  'stderr',
  'truncated',
  'timedOut',
  'durationMs',
  'error',
]);

export function decodeMachineExecHttpEnvelope(raw: unknown): EnvelopeValidation<MachineExecHttpEnvelope> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_HTTP_ENVELOPE_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.protocol !== MACHINE_EXEC_HTTP_PROTOCOL) return { ok: false, error: 'invalid_protocol' };
  if (r.version !== MACHINE_EXEC_HTTP_ENVELOPE_VERSION) return { ok: false, error: 'invalid_version' };
  if (!isRemoteExecOutcome(r.outcome)) return { ok: false, error: 'invalid_outcome' };
  if (!isMachineExecHttpReason(r.reason)) return { ok: false, error: 'invalid_reason' };
  if (!validateMachineExecHttpReasonForOutcome(r.outcome, r.reason)) return { ok: false, error: 'reason_outcome_mismatch' };
  const hasResult = r.ok !== undefined || r.exitCode !== undefined || r.stdout !== undefined || r.stderr !== undefined
    || r.truncated !== undefined || r.timedOut !== undefined || r.durationMs !== undefined || r.error !== undefined;
  const resultRequired = r.outcome === 'completed' || r.outcome === 'node_timeout' || r.outcome === 'spawn_error';
  if (!resultRequired && hasResult) return { ok: false, error: 'forbidden_result_fields' };
  if (resultRequired && !hasResult) return { ok: false, error: 'missing_result_fields' };
  if (hasResult) {
    for (const key of MACHINE_EXEC_HTTP_RESULT_KEYS) {
      if (r[key] === undefined && key !== 'error') {
        return { ok: false, error: `missing_result_field:${key}` };
      }
    }
    const frame = validateMachineExecResultFrame({
      type: DAEMON_MSG.MACHINE_EXEC_RESULT,
      correlationId: 'http-envelope',
      ok: r.ok,
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      truncated: r.truncated,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      error: r.error,
    });
    if (!frame.ok) return { ok: false, error: frame.error };
    if (!validateMachineExecHttpResultForOutcome(r.outcome, frame.value)) {
      return { ok: false, error: 'result_outcome_mismatch' };
    }
  }
  return { ok: true, value: r as unknown as MachineExecHttpEnvelope };
}

export interface MachineExecHttpStreamChunkFrame extends RemoteExecOutputChunk {
  protocol: typeof MACHINE_EXEC_HTTP_STREAM_PROTOCOL;
  version: typeof MACHINE_EXEC_HTTP_STREAM_VERSION;
  kind: 'chunk';
}

export interface MachineExecHttpStreamResultFrame {
  protocol: typeof MACHINE_EXEC_HTTP_STREAM_PROTOCOL;
  version: typeof MACHINE_EXEC_HTTP_STREAM_VERSION;
  kind: 'result';
  result: MachineExecHttpEnvelope;
}

export type MachineExecHttpStreamFrame = MachineExecHttpStreamChunkFrame | MachineExecHttpStreamResultFrame;

const MACHINE_EXEC_HTTP_STREAM_CHUNK_KEYS = new Set(['protocol', 'version', 'kind', 'seq', 'stream', 'chunk']);
const MACHINE_EXEC_HTTP_STREAM_RESULT_KEYS = new Set(['protocol', 'version', 'kind', 'result']);

/** Strict decoder for each negotiated NDJSON line. */
export function decodeMachineExecHttpStreamFrame(raw: unknown): EnvelopeValidation<MachineExecHttpStreamFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  if (r.protocol !== MACHINE_EXEC_HTTP_STREAM_PROTOCOL) return { ok: false, error: 'invalid_protocol' };
  if (r.version !== MACHINE_EXEC_HTTP_STREAM_VERSION) return { ok: false, error: 'invalid_version' };
  if (r.kind === 'chunk') {
    for (const key of Object.keys(r)) {
      if (!MACHINE_EXEC_HTTP_STREAM_CHUNK_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
    }
    const validated = validateMachineExecChunkFrame({
      type: DAEMON_MSG.MACHINE_EXEC_CHUNK,
      correlationId: 'http-stream',
      seq: r.seq,
      stream: r.stream,
      chunk: r.chunk,
    });
    if (!validated.ok) return { ok: false, error: validated.error };
    return {
      ok: true,
      value: {
        protocol: MACHINE_EXEC_HTTP_STREAM_PROTOCOL,
        version: MACHINE_EXEC_HTTP_STREAM_VERSION,
        kind: 'chunk',
        seq: validated.value.seq,
        stream: validated.value.stream,
        chunk: validated.value.chunk,
      },
    };
  }
  if (r.kind === 'result') {
    for (const key of Object.keys(r)) {
      if (!MACHINE_EXEC_HTTP_STREAM_RESULT_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
    }
    const decoded = decodeMachineExecHttpEnvelope(r.result);
    if (!decoded.ok) return { ok: false, error: `invalid_result:${decoded.error}` };
    return {
      ok: true,
      value: {
        protocol: MACHINE_EXEC_HTTP_STREAM_PROTOCOL,
        version: MACHINE_EXEC_HTTP_STREAM_VERSION,
        kind: 'result',
        result: decoded.value,
      },
    };
  }
  return { ok: false, error: 'invalid_kind' };
}

export function encodeMachineExecHttpStreamChunk(chunk: RemoteExecOutputChunk): MachineExecHttpStreamChunkFrame {
  const decoded = decodeMachineExecHttpStreamFrame({
    protocol: MACHINE_EXEC_HTTP_STREAM_PROTOCOL,
    version: MACHINE_EXEC_HTTP_STREAM_VERSION,
    kind: 'chunk',
    ...chunk,
  });
  if (!decoded.ok) throw new Error(`invalid_machine_exec_http_stream_chunk:${decoded.error}`);
  if (decoded.value.kind !== 'chunk') throw new Error('invalid_machine_exec_http_stream_chunk:wrong_kind');
  return decoded.value;
}

export function encodeMachineExecHttpStreamResult(result: MachineExecHttpEnvelope): MachineExecHttpStreamResultFrame {
  const decoded = decodeMachineExecHttpStreamFrame({
    protocol: MACHINE_EXEC_HTTP_STREAM_PROTOCOL,
    version: MACHINE_EXEC_HTTP_STREAM_VERSION,
    kind: 'result',
    result,
  });
  if (!decoded.ok) throw new Error(`invalid_machine_exec_http_stream_result:${decoded.error}`);
  if (decoded.value.kind !== 'result') throw new Error('invalid_machine_exec_http_stream_result:wrong_kind');
  return decoded.value;
}

// ── Live exec workload inspection & scoped stop (exec_remote_list / stop) ──

export const REMOTE_EXEC_MAX_LIVE_SCOPES = 16;
export const REMOTE_EXEC_LIST_MAX_WORKLOADS = 64;
export const REMOTE_EXEC_WORKLOAD_STATES = ['running', 'stopping', 'orphaned_scope'] as const;
export type RemoteExecWorkloadState = (typeof REMOTE_EXEC_WORKLOAD_STATES)[number];

export interface ExecWorkloadSummary {
  id: string;
  unit?: string;
  shell?: string;
  commandPreview: string;
  pid?: number;
  rssBytes?: number;
  elapsedMs?: number;
  state: RemoteExecWorkloadState;
  tracked: boolean;
}

export interface MachineExecListFrame {
  correlationId: string;
}

export interface MachineExecListResultFrame {
  correlationId: string;
  ok: boolean;
  workloads: ExecWorkloadSummary[];
  liveScopeCount?: number;
  maxLiveScopes?: number;
  sliceMemoryBytes?: number;
  hostTotalRamBytes?: number;
  hostAvailableRamBytes?: number;
  error?: string;
}

export interface MachineExecStopFrame {
  correlationId: string;
  workload?: string;
  all?: boolean;
}

export interface MachineExecStopResultFrame {
  correlationId: string;
  ok: boolean;
  stopped: string[];
  notFound: string[];
  error?: string;
}

export function isValidExecWorkloadTarget(target: string): boolean {
  if (typeof target !== 'string' || target.length === 0 || target.length > 128) return false;
  if (target.includes('..') || target.includes('/')) return false;
  if (/^[A-Za-z0-9_-]{1,128}$/.test(target)) return true;
  return /^imcodes-exec-[A-Za-z0-9_-]{1,110}\.scope$/.test(target);
}

const MACHINE_EXEC_LIST_KEYS = new Set(['type', 'correlationId']);
const MACHINE_EXEC_LIST_RESULT_KEYS = new Set([
  'type',
  'correlationId',
  'ok',
  'workloads',
  'liveScopeCount',
  'maxLiveScopes',
  'sliceMemoryBytes',
  'hostTotalRamBytes',
  'hostAvailableRamBytes',
  'error',
]);
const EXEC_WORKLOAD_SUMMARY_KEYS = new Set([
  'id',
  'unit',
  'shell',
  'commandPreview',
  'pid',
  'rssBytes',
  'elapsedMs',
  'state',
  'tracked',
]);

export function validateMachineExecListFrame(raw: unknown): EnvelopeValidation<MachineExecListFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_LIST_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_COMMAND_TYPES.MACHINE_EXEC_LIST) return { ok: false, error: 'invalid_type' };
  if (typeof r.correlationId !== 'string' || r.correlationId.length < 1 || r.correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  return { ok: true, value: { correlationId: r.correlationId } };
}

function validateExecWorkloadSummary(raw: unknown): EnvelopeValidation<ExecWorkloadSummary> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'workload_not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!EXEC_WORKLOAD_SUMMARY_KEYS.has(key)) return { ok: false, error: `unknown_workload_field:${key}` };
  }
  if (typeof r.id !== 'string' || r.id.length < 1 || r.id.length > 128) return { ok: false, error: 'invalid_workload_id' };
  if (r.unit !== undefined && (typeof r.unit !== 'string' || r.unit.length < 1 || r.unit.length > 128)) {
    return { ok: false, error: 'invalid_workload_unit' };
  }
  if (r.shell !== undefined && (typeof r.shell !== 'string' || r.shell.length < 1 || r.shell.length > 32)) {
    return { ok: false, error: 'invalid_workload_shell' };
  }
  if (typeof r.commandPreview !== 'string' || r.commandPreview.length > 512) {
    return { ok: false, error: 'invalid_commandPreview' };
  }
  if (r.pid !== undefined && (typeof r.pid !== 'number' || !Number.isSafeInteger(r.pid) || r.pid < 1)) {
    return { ok: false, error: 'invalid_pid' };
  }
  if (r.rssBytes !== undefined && (typeof r.rssBytes !== 'number' || !Number.isSafeInteger(r.rssBytes) || r.rssBytes < 0)) {
    return { ok: false, error: 'invalid_rssBytes' };
  }
  if (r.elapsedMs !== undefined && (typeof r.elapsedMs !== 'number' || !Number.isSafeInteger(r.elapsedMs) || r.elapsedMs < 0)) {
    return { ok: false, error: 'invalid_elapsedMs' };
  }
  if (typeof r.state !== 'string' || !(REMOTE_EXEC_WORKLOAD_STATES as readonly string[]).includes(r.state)) {
    return { ok: false, error: 'invalid_state' };
  }
  if (typeof r.tracked !== 'boolean') return { ok: false, error: 'invalid_tracked' };
  return {
    ok: true,
    value: {
      id: r.id,
      ...(r.unit !== undefined ? { unit: r.unit } : {}),
      ...(r.shell !== undefined ? { shell: r.shell } : {}),
      commandPreview: r.commandPreview,
      ...(r.pid !== undefined ? { pid: r.pid } : {}),
      ...(r.rssBytes !== undefined ? { rssBytes: r.rssBytes } : {}),
      ...(r.elapsedMs !== undefined ? { elapsedMs: r.elapsedMs } : {}),
      state: r.state as RemoteExecWorkloadState,
      tracked: r.tracked,
    },
  };
}

export function validateMachineExecListResultFrame(raw: unknown): EnvelopeValidation<MachineExecListResultFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_LIST_RESULT_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_MSG.MACHINE_EXEC_LIST_RESULT) return { ok: false, error: 'invalid_type' };
  if (typeof r.correlationId !== 'string' || r.correlationId.length < 1 || r.correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  if (typeof r.ok !== 'boolean') return { ok: false, error: 'invalid_ok' };
  if (!Array.isArray(r.workloads) || r.workloads.length > REMOTE_EXEC_LIST_MAX_WORKLOADS) {
    return { ok: false, error: 'invalid_workloads' };
  }
  const workloads: ExecWorkloadSummary[] = [];
  for (const item of r.workloads) {
    const v = validateExecWorkloadSummary(item);
    if (!v.ok) return v;
    workloads.push(v.value);
  }
  const nonNegIntFields = ['liveScopeCount', 'maxLiveScopes', 'sliceMemoryBytes', 'hostTotalRamBytes', 'hostAvailableRamBytes'] as const;
  for (const field of nonNegIntFields) {
    const val = r[field];
    if (val !== undefined && (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0)) {
      return { ok: false, error: `invalid_${field}` };
    }
  }
  if (r.error !== undefined && (typeof r.error !== 'string' || utf8ByteLength(r.error) > REMOTE_EXEC_MAX_ERROR_BYTES)) {
    return { ok: false, error: 'invalid_error' };
  }
  return {
    ok: true,
    value: {
      correlationId: r.correlationId,
      ok: r.ok,
      workloads,
      ...(r.liveScopeCount !== undefined ? { liveScopeCount: r.liveScopeCount as number } : {}),
      ...(r.maxLiveScopes !== undefined ? { maxLiveScopes: r.maxLiveScopes as number } : {}),
      ...(r.sliceMemoryBytes !== undefined ? { sliceMemoryBytes: r.sliceMemoryBytes as number } : {}),
      ...(r.hostTotalRamBytes !== undefined ? { hostTotalRamBytes: r.hostTotalRamBytes as number } : {}),
      ...(r.hostAvailableRamBytes !== undefined ? { hostAvailableRamBytes: r.hostAvailableRamBytes as number } : {}),
      ...(r.error !== undefined ? { error: r.error } : {}),
    },
  };
}

const MACHINE_EXEC_STOP_KEYS = new Set(['type', 'correlationId', 'workload', 'all']);
const MACHINE_EXEC_STOP_RESULT_KEYS = new Set(['type', 'correlationId', 'ok', 'stopped', 'notFound', 'error']);

export function validateMachineExecStopFrame(raw: unknown): EnvelopeValidation<MachineExecStopFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_STOP_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_COMMAND_TYPES.MACHINE_EXEC_STOP) return { ok: false, error: 'invalid_type' };
  if (typeof r.correlationId !== 'string' || r.correlationId.length < 1 || r.correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  let all: boolean | undefined;
  if (r.all !== undefined) {
    if (typeof r.all !== 'boolean') return { ok: false, error: 'invalid_all' };
    all = r.all;
  }
  let workload: string | undefined;
  if (r.workload !== undefined) {
    if (typeof r.workload !== 'string' || !isValidExecWorkloadTarget(r.workload)) {
      return { ok: false, error: 'invalid_workload' };
    }
    workload = r.workload;
  }
  if (!all && !workload) {
    return { ok: false, error: 'missing_workload' };
  }
  return {
    ok: true,
    value: {
      correlationId: r.correlationId,
      ...(workload !== undefined ? { workload } : {}),
      ...(all !== undefined ? { all } : {}),
    },
  };
}

export function validateMachineExecStopResultFrame(raw: unknown): EnvelopeValidation<MachineExecStopResultFrame> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'not_an_object' };
  const r = raw as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (!MACHINE_EXEC_STOP_RESULT_KEYS.has(key)) return { ok: false, error: `unknown_field:${key}` };
  }
  if (r.type !== DAEMON_MSG.MACHINE_EXEC_STOP_RESULT) return { ok: false, error: 'invalid_type' };
  if (typeof r.correlationId !== 'string' || r.correlationId.length < 1 || r.correlationId.length > REMOTE_EXEC_CORRELATION_ID_MAX) {
    return { ok: false, error: 'invalid_correlationId' };
  }
  if (typeof r.ok !== 'boolean') return { ok: false, error: 'invalid_ok' };
  if (!Array.isArray(r.stopped) || r.stopped.length > REMOTE_EXEC_LIST_MAX_WORKLOADS
    || !r.stopped.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 128)) {
    return { ok: false, error: 'invalid_stopped' };
  }
  if (!Array.isArray(r.notFound) || r.notFound.length > REMOTE_EXEC_LIST_MAX_WORKLOADS
    || !r.notFound.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 128)) {
    return { ok: false, error: 'invalid_notFound' };
  }
  if (r.error !== undefined && (typeof r.error !== 'string' || utf8ByteLength(r.error) > REMOTE_EXEC_MAX_ERROR_BYTES)) {
    return { ok: false, error: 'invalid_error' };
  }
  return {
    ok: true,
    value: {
      correlationId: r.correlationId,
      ok: r.ok,
      stopped: [...r.stopped] as string[],
      notFound: [...r.notFound] as string[],
      ...(r.error !== undefined ? { error: r.error } : {}),
    },
  };
}

// ── Direct controlled-node enrollment (Desktop Phase 2B) ───────────────────

export const ENROLL_DIRECT_V2_PATH = '/api/enroll/v2/direct' as const;

export interface EnrollDirectV2Request {
  installId: string;
  nodeTokenHash: string;
  hostname: string;
  os: EnrollmentOs;
  arch: string;
  abiProfile?: ControlledNodeAbiProfile;
  hostServerId?: string;
}

export interface EnrollDirectV2Response {
  ok: true;
  serverId: string;
  nodeId: string;
  nodeRole: typeof NODE_ROLE.CONTROLLED;
  refName?: string;
  displayName?: string;
  idempotent: boolean;
  hostServerId: string | null;
}
