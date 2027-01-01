/**
 * Ensure `globalThis.crypto.randomUUID` exists in non-secure HTTP contexts
 * (for example self-hosted LAN IP origins where browsers omit `randomUUID`
 * even though `crypto.getRandomValues` is available).
 */

type UuidString = `${string}-${string}-${string}-${string}-${string}`;

interface CryptoLike {
  getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
  randomUUID?: () => UuidString;
}

interface GlobalWithCrypto {
  crypto?: CryptoLike;
}

function formatUuidV4(bytes: Uint8Array): UuidString {
  // RFC 4122 section 4.4: set version (4) and variant (10xxxxxx).
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}` as UuidString;
}

export function generateFallbackRandomUUID(cryptoObj?: Partial<CryptoLike>): UuidString {
  const bytes = new Uint8Array(16);
  if (typeof cryptoObj?.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
    return formatUuidV4(bytes);
  }
  // Fallback when getRandomValues is unavailable (non-standard runtimes).
  let timeSeed = Date.now();
  for (let i = 0; i < 16; i += 1) {
    const rand = Math.floor(Math.random() * 256);
    bytes[i] = i < 6 ? (rand ^ (timeSeed & 0xff)) : rand;
    timeSeed = Math.floor(timeSeed / 256);
  }
  return formatUuidV4(bytes);
}

export function safeRandomUUID(): string {
  const cryptoObj = (globalThis as GlobalWithCrypto).crypto;
  if (typeof cryptoObj?.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return generateFallbackRandomUUID(cryptoObj);
}

export function installRandomUUIDPolyfill(targetGlobal: GlobalWithCrypto = globalThis as GlobalWithCrypto): boolean {
  const cryptoObj = targetGlobal?.crypto;
  if (typeof cryptoObj?.randomUUID === 'function') {
    return false;
  }

  const impl = function randomUUID(this: CryptoLike | undefined): UuidString {
    const receiver = (this && typeof this.getRandomValues === 'function') ? this : cryptoObj;
    return generateFallbackRandomUUID(receiver);
  };

  if (cryptoObj && typeof cryptoObj === 'object') {
    try {
      Object.defineProperty(cryptoObj, 'randomUUID', {
        value: impl,
        configurable: true,
        writable: true,
      });
      return typeof cryptoObj.randomUUID === 'function';
    } catch {
      // Some non-secure browser contexts expose non-extensible Crypto instances;
      // fall back to installing on the prototype.
    }
    try {
      const proto = Object.getPrototypeOf(cryptoObj) as CryptoLike | null;
      if (proto && proto !== Object.prototype) {
        Object.defineProperty(proto, 'randomUUID', {
          value: impl,
          configurable: true,
          writable: true,
        });
        return typeof cryptoObj.randomUUID === 'function';
      }
    } catch {
      // Never crash app startup if both instance and prototype are locked.
    }
    return false;
  }

  try {
    Object.defineProperty(targetGlobal, 'crypto', {
      value: { randomUUID: impl },
      configurable: true,
      writable: true,
    });
    return typeof targetGlobal.crypto?.randomUUID === 'function';
  } catch {
    return false;
  }
}

installRandomUUIDPolyfill();
