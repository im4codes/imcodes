/**
 * Canonical offline Phone Unlocked-State Verification contract shared by:
 * - Rust desktop engine (`crates/imcodes-local-automation`)
 * - iOS Capacitor plugin (`web/ios/App/App/ProximityPresencePlugin.swift`)
 * - Android Capacitor plugin (`web/android/app/src/main/java/com/im/codes/ProximityPresencePlugin.java`)
 * - PC App & Web UI (`apps/pc-app`, `web`)
 *
 * Strictly zero server secret storage. The 32-byte per-PC secret is delivered
 * directly from the PC to the phone via an offline QR code and stored in
 * OS-protected storage (Keychain / Android Keystore / safeStorage).
 *
 * Wire format (binary, big-endian integers):
 * - Challenge (PC -> Phone, 25 bytes):
 *     version(1B = 0x01) || nonce(16B) || timestampMsBE(8B)
 * - Proof (Phone -> PC, 58 bytes):
 *     version(1B = 0x01) || unlocked(1B: 0x00=locked, 0x01=unlocked)
 *     || nonce(16B) || timestampMsBE(8B) || hmacSha256(32B)
 * - HMAC-SHA256 input (26 bytes):
 *     version(1B) || unlocked(1B) || nonce(16B) || timestampMsBE(8B)
 */

export const PROXIMITY_PRESENCE_SERVICE_UUID = '8c4b6a10-3e2d-4f81-9a55-1c0de5000001' as const;
export const PROXIMITY_PRESENCE_CHAR_UUID = '8c4b6a10-3e2d-4f81-9a55-1c0de5000002' as const;

export const PROXIMITY_PROOF_VERSION = 0x01 as const;
export const PROXIMITY_NONCE_LEN = 16 as const;
export const PROXIMITY_TIMESTAMP_LEN = 8 as const;
export const PROXIMITY_HMAC_LEN = 32 as const;
export const PROXIMITY_SECRET_LEN = 32 as const;
export const PROXIMITY_CHALLENGE_LEN = 25 as const; // 1 + 16 + 8
export const PROXIMITY_PROOF_SIGNED_LEN = 26 as const; // 1 + 1 + 16 + 8
export const PROXIMITY_PROOF_LEN = 58 as const; // 26 + 32

export const PROXIMITY_PROOF_MAX_SKEW_MS = 30_000 as const;
export const PROXIMITY_PROOF_DEFAULT_TIMEOUT_MS = 4_000 as const;
export const PROXIMITY_PROOF_MIN_TIMEOUT_MS = 1_000 as const;
export const PROXIMITY_PROOF_MAX_TIMEOUT_MS = 10_000 as const;

export const PROXIMITY_PAIR_SCHEME = 'imcodes:' as const;
export const PROXIMITY_PAIR_HOST = 'proximity-pair' as const;
export const PROXIMITY_PAIR_VERSION = '1' as const;
export const PROXIMITY_PAIR_MAX_PC_ID_LEN = 128 as const;
export const PROXIMITY_PAIR_MAX_PC_NAME_LEN = 128 as const;

export const PROXIMITY_UNLOCK_BLOCKED_REASONS = Object.freeze({
  phoneLocked: 'phone_locked',
  proofFailed: 'proof_failed',
} as const);

export type ProximityUnlockBlockedReason =
  (typeof PROXIMITY_UNLOCK_BLOCKED_REASONS)[keyof typeof PROXIMITY_UNLOCK_BLOCKED_REASONS];

/**
 * Deterministic cross-language test vector verified byte-for-byte in
 * TypeScript, Rust, Swift, and Java.
 *
 * - secret: 0x00, 0x01, ..., 0x1f (32 bytes)
 * - nonce:  0x10, 0x11, ..., 0x1f (16 bytes)
 * - timestampMs: 1_700_000_000_000 (0x0000018bcfe56800)
 */
export const PROXIMITY_PROOF_TEST_VECTOR = Object.freeze({
  secretHex: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
  nonceHex: '101112131415161718191a1b1c1d1e1f',
  timestampMs: 1_700_000_000_000,
  challengeHex: '01101112131415161718191a1b1c1d1e1f0000018bcfe56800',
  unlockedPayloadHex: '0101101112131415161718191a1b1c1d1e1f0000018bcfe56800',
  lockedPayloadHex: '0100101112131415161718191a1b1c1d1e1f0000018bcfe56800',
} as const);

export interface ParsedProximityChallenge {
  version: number;
  nonce: Uint8Array;
  timestampMs: number;
}

export interface ParsedProximityProof {
  version: number;
  unlocked: boolean;
  nonce: Uint8Array;
  timestampMs: number;
  hmac: Uint8Array;
}

export interface ParsedProximityPairPayload {
  version: number;
  pcId: string;
  pcName: string;
  secretBase64Url: string;
  secretBytes: Uint8Array;
}

export type VerifyProximityProofResult =
  | { ok: true; unlocked: true; timestampMs: number }
  | { ok: false; reason: 'phone_locked' | 'invalid_length' | 'invalid_version' | 'invalid_state' | 'invalid_hmac' | 'nonce_mismatch' | 'timestamp_skew' };

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_PC_ID_RE = /^[A-Za-z0-9._:-]+$/;

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    return null;
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(raw: string): Uint8Array | null {
  if (!raw || !BASE64URL_RE.test(raw)) return null;
  const mod = raw.length % 4;
  if (mod === 1) return null;
  const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - mod) % 4);
  try {
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const binary = atob(padded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else {
      bytes = new Uint8Array(Buffer.from(padded, 'base64'));
    }
    // Enforce canonical unpadded base64url encoding.
    return base64UrlEncode(bytes) === raw ? bytes : null;
  } catch {
    return null;
  }
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function writeUint64BE(target: Uint8Array, offset: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('timestampMs must be a non-negative safe integer');
  }
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  view.setBigUint64(offset, BigInt(value), false);
}

function readUint64BE(source: Uint8Array, offset: number): number | null {
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  const big = view.getBigUint64(offset, false);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(big);
}

export function buildProximityChallengeBytes(nonce: Uint8Array, timestampMs: number): Uint8Array {
  if (nonce.length !== PROXIMITY_NONCE_LEN) {
    throw new RangeError(`nonce must be ${PROXIMITY_NONCE_LEN} bytes`);
  }
  const out = new Uint8Array(PROXIMITY_CHALLENGE_LEN);
  out[0] = PROXIMITY_PROOF_VERSION;
  out.set(nonce, 1);
  writeUint64BE(out, 1 + PROXIMITY_NONCE_LEN, timestampMs);
  return out;
}

export function parseProximityChallengeBytes(bytes: Uint8Array): ParsedProximityChallenge | null {
  if (bytes.length !== PROXIMITY_CHALLENGE_LEN) return null;
  if (bytes[0] !== PROXIMITY_PROOF_VERSION) return null;
  const timestampMs = readUint64BE(bytes, 1 + PROXIMITY_NONCE_LEN);
  if (timestampMs === null) return null;
  return {
    version: bytes[0]!,
    nonce: bytes.slice(1, 1 + PROXIMITY_NONCE_LEN),
    timestampMs,
  };
}

export function buildProximityProofSignedPayload(
  unlocked: boolean,
  nonce: Uint8Array,
  timestampMs: number,
): Uint8Array {
  if (nonce.length !== PROXIMITY_NONCE_LEN) {
    throw new RangeError(`nonce must be ${PROXIMITY_NONCE_LEN} bytes`);
  }
  const out = new Uint8Array(PROXIMITY_PROOF_SIGNED_LEN);
  out[0] = PROXIMITY_PROOF_VERSION;
  out[1] = unlocked ? 0x01 : 0x00;
  out.set(nonce, 2);
  writeUint64BE(out, 2 + PROXIMITY_NONCE_LEN, timestampMs);
  return out;
}

export function parseProximityProofBytes(bytes: Uint8Array): ParsedProximityProof | null {
  if (bytes.length !== PROXIMITY_PROOF_LEN) return null;
  if (bytes[0] !== PROXIMITY_PROOF_VERSION) return null;
  const stateByte = bytes[1];
  if (stateByte !== 0x00 && stateByte !== 0x01) return null;
  const timestampMs = readUint64BE(bytes, 2 + PROXIMITY_NONCE_LEN);
  if (timestampMs === null) return null;
  return {
    version: bytes[0]!,
    unlocked: stateByte === 0x01,
    nonce: bytes.slice(2, 2 + PROXIMITY_NONCE_LEN),
    timestampMs,
    hmac: bytes.slice(PROXIMITY_PROOF_SIGNED_LEN, PROXIMITY_PROOF_LEN),
  };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

export async function computeProximityHmacSha256(
  secret: Uint8Array,
  payload: Uint8Array,
): Promise<Uint8Array> {
  if (secret.length !== PROXIMITY_SECRET_LEN) {
    throw new RangeError(`secret must be ${PROXIMITY_SECRET_LEN} bytes`);
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto subtle API unavailable');
  }
  const key = await subtle.importKey(
    'raw',
    toArrayBuffer(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await subtle.sign('HMAC', key, toArrayBuffer(payload));
  return new Uint8Array(sig);
}

export async function buildProximityProofBytes(
  secret: Uint8Array,
  unlocked: boolean,
  nonce: Uint8Array,
  timestampMs: number,
): Promise<Uint8Array> {
  const payload = buildProximityProofSignedPayload(unlocked, nonce, timestampMs);
  const hmac = await computeProximityHmacSha256(secret, payload);
  const out = new Uint8Array(PROXIMITY_PROOF_LEN);
  out.set(payload, 0);
  out.set(hmac, PROXIMITY_PROOF_SIGNED_LEN);
  return out;
}

export async function verifyProximityProofBytes(
  secret: Uint8Array,
  proofBytes: Uint8Array,
  expectedNonce: Uint8Array,
  nowMs: number,
  maxSkewMs: number = PROXIMITY_PROOF_MAX_SKEW_MS,
): Promise<VerifyProximityProofResult> {
  if (proofBytes.length !== PROXIMITY_PROOF_LEN) {
    return { ok: false, reason: 'invalid_length' };
  }
  if (proofBytes[0] !== PROXIMITY_PROOF_VERSION) {
    return { ok: false, reason: 'invalid_version' };
  }
  const stateByte = proofBytes[1];
  if (stateByte !== 0x00 && stateByte !== 0x01) {
    return { ok: false, reason: 'invalid_state' };
  }
  const signedPayload = proofBytes.slice(0, PROXIMITY_PROOF_SIGNED_LEN);
  const providedHmac = proofBytes.slice(PROXIMITY_PROOF_SIGNED_LEN, PROXIMITY_PROOF_LEN);
  const expectedHmac = await computeProximityHmacSha256(secret, signedPayload);
  if (!constantTimeEqual(providedHmac, expectedHmac)) {
    return { ok: false, reason: 'invalid_hmac' };
  }
  const nonce = proofBytes.slice(2, 2 + PROXIMITY_NONCE_LEN);
  if (!constantTimeEqual(nonce, expectedNonce)) {
    return { ok: false, reason: 'nonce_mismatch' };
  }
  const timestampMs = readUint64BE(proofBytes, 2 + PROXIMITY_NONCE_LEN);
  if (timestampMs === null || Math.abs(nowMs - timestampMs) > maxSkewMs) {
    return { ok: false, reason: 'timestamp_skew' };
  }
  if (stateByte !== 0x01) {
    return { ok: false, reason: 'phone_locked' };
  }
  return { ok: true, unlocked: true, timestampMs };
}

export function buildProximityPairUri(input: {
  pcId: string;
  secret: Uint8Array;
  pcName?: string;
}): string {
  const pcId = input.pcId.trim();
  if (!pcId || pcId.length > PROXIMITY_PAIR_MAX_PC_ID_LEN || !SAFE_PC_ID_RE.test(pcId)) {
    throw new RangeError('invalid pcId for proximity pairing URI');
  }
  if (input.secret.length !== PROXIMITY_SECRET_LEN) {
    throw new RangeError(`secret must be ${PROXIMITY_SECRET_LEN} bytes`);
  }
  const pcName = (input.pcName ?? '').trim().slice(0, PROXIMITY_PAIR_MAX_PC_NAME_LEN);
  const params = new URLSearchParams();
  params.set('v', PROXIMITY_PAIR_VERSION);
  params.set('pc', pcId);
  params.set('k', base64UrlEncode(input.secret));
  if (pcName) {
    params.set('n', pcName);
  }
  return `${PROXIMITY_PAIR_SCHEME}//${PROXIMITY_PAIR_HOST}?${params.toString()}`;
}

/**
 * Strictly parse an offline `imcodes://proximity-pair?v=1&pc=<pcId>&k=<base64url-32B>&n=<name>` URI.
 * Completely isolated from `qr-auth` login/claim URI parsing.
 */
export function parseProximityPairUri(raw: string): ParsedProximityPairPayload | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol.toLowerCase() !== PROXIMITY_PAIR_SCHEME) return null;
  if (url.hostname.toLowerCase() !== PROXIMITY_PAIR_HOST) return null;
  if (url.pathname && url.pathname !== '/') return null;
  if (url.username || url.password || url.port || url.hash) return null;

  const keysSeen = new Set<string>();
  for (const [k] of url.searchParams.entries()) {
    if (keysSeen.has(k)) return null;
    if (k !== 'v' && k !== 'pc' && k !== 'k' && k !== 'n') return null;
    keysSeen.add(k);
  }

  const version = url.searchParams.get('v');
  if (version !== PROXIMITY_PAIR_VERSION) return null;

  const pcId = (url.searchParams.get('pc') ?? '').trim();
  if (!pcId || pcId.length > PROXIMITY_PAIR_MAX_PC_ID_LEN || !SAFE_PC_ID_RE.test(pcId)) {
    return null;
  }

  const secretBase64Url = (url.searchParams.get('k') ?? '').trim();
  const secretBytes = base64UrlDecode(secretBase64Url);
  if (!secretBytes || secretBytes.length !== PROXIMITY_SECRET_LEN) {
    return null;
  }

  const rawName = (url.searchParams.get('n') ?? '').trim();
  if (rawName.length > PROXIMITY_PAIR_MAX_PC_NAME_LEN) {
    return null;
  }

  return {
    version: 1,
    pcId,
    pcName: rawName || pcId,
    secretBase64Url,
    secretBytes,
  };
}
