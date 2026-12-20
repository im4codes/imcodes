/**
 * Shared strict-validation primitives for every remote-desktop contract module.
 *
 * These predicates are deliberately dependency-free so any contract module can
 * import them without creating a cycle back through the message schemas that
 * use them. Keeping one copy matters: a second, subtly different `hasExactKeys`
 * would let unknown keys through on one wire while rejecting them on another,
 * and an inconsistent byte bound would accept a body on the browser edge that
 * the Server later refuses.
 */

/** Opaque identifiers on every remote-desktop wire share one shape. */
export const REMOTE_DESKTOP_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export function isRemoteDesktopRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Exact-key check. Unknown keys are rejected rather than ignored so a caller
 * cannot smuggle an extra field past a validator and have a later consumer
 * read it.
 */
export function hasExactRemoteDesktopKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

export function remoteDesktopUtf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

export function hasValidUtf16Surrogates(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xDC00 || next > 0xDFFF) return false;
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      return false;
    }
  }
  return true;
}

/** Bounds are UTF-8 bytes, not UTF-16 code units, so CJK cannot exceed a cap. */
export function isBoundedRemoteDesktopString(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string'
    && value.length > 0
    && hasValidUtf16Surrogates(value)
    && remoteDesktopUtf8Bytes(value) <= maxBytes;
}

export function isSafeNonNegativeRemoteDesktopInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isRemoteDesktopId(value: unknown): value is string {
  return typeof value === 'string' && REMOTE_DESKTOP_ID_PATTERN.test(value);
}

/**
 * Target OS identifiers shared by AIKVM and remote-desktop wire contracts.
 * Kept in this dependency-free primitives module so `shared/remote-desktop.ts`
 * does not pull in `shared/kvm.ts` (which initializes a top-level `TextEncoder`
 * and would break bare VM bundles that evaluate `shared/remote-desktop.ts`).
 */
export const KVM_TARGET_OS = {
  WINDOWS: 'windows',
  MACOS: 'macos',
  LINUX: 'linux',
} as const;

export type KvmTargetOs = typeof KVM_TARGET_OS[keyof typeof KVM_TARGET_OS];

export const KVM_TARGET_OS_VALUES = [
  KVM_TARGET_OS.WINDOWS,
  KVM_TARGET_OS.MACOS,
  KVM_TARGET_OS.LINUX,
] as const;

const VALID_KVM_TARGET_OS: ReadonlySet<string> = new Set(KVM_TARGET_OS_VALUES);

export function isKvmTargetOs(value: unknown): value is KvmTargetOs {
  return typeof value === 'string' && VALID_KVM_TARGET_OS.has(value);
}
