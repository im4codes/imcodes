import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  generateFallbackRandomUUID,
  installRandomUUIDPolyfill,
  safeRandomUUID,
} from '../src/lib/ensure-random-uuid.js';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('ensure-random-uuid', () => {
  it('generates unique RFC 4122 v4 UUIDs using getRandomValues and Math.random fallback', () => {
    const withRng = {
      getRandomValues<T extends ArrayBufferView>(arr: T): T {
        const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        for (let i = 0; i < view.length; i += 1) {
          view[i] = Math.floor(Math.random() * 256);
        }
        return arr;
      },
    };
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const id = generateFallbackRandomUUID(withRng);
      expect(id).toMatch(UUID_V4_RE);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }

    const withoutRngSeen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const id = generateFallbackRandomUUID({});
      expect(id).toMatch(UUID_V4_RE);
      expect(withoutRngSeen.has(id)).toBe(false);
      withoutRngSeen.add(id);
    }
    expect(safeRandomUUID()).toMatch(UUID_V4_RE);
  });

  it('installs randomUUID on non-secure crypto objects without overwriting existing native randomUUID', () => {
    const native = vi.fn(() => '00000000-0000-4000-8000-000000000001' as const);
    const secureTarget = { crypto: { randomUUID: native } };
    expect(installRandomUUIDPolyfill(secureTarget)).toBe(false);
    expect(secureTarget.crypto.randomUUID).toBe(native);

    const nonSecureTarget: { crypto: { getRandomValues: Crypto['getRandomValues']; randomUUID?: () => string } } = {
      crypto: {
        getRandomValues<T extends ArrayBufferView>(arr: T): T {
          const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
          view.fill(0xab);
          return arr;
        },
      },
    };
    expect(installRandomUUIDPolyfill(nonSecureTarget)).toBe(true);
    const generated = nonSecureTarget.crypto.randomUUID?.();
    expect(generated).toMatch(UUID_V4_RE);
  });

  it('falls back to installing on prototype when crypto instance is non-extensible and never throws when locked', () => {
    class MockCrypto {
      getRandomValues<T extends ArrayBufferView>(arr: T): T {
        const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
        for (let i = 0; i < view.length; i += 1) view[i] = (i * 17) & 0xff;
        return arr;
      }
      randomUUID?: () => string;
    }
    const frozenInstance = Object.freeze(new MockCrypto());
    const target = { crypto: frozenInstance };
    expect(installRandomUUIDPolyfill(target)).toBe(true);
    expect(target.crypto.randomUUID?.()).toMatch(UUID_V4_RE);

    // Both instance and prototype locked: must not throw.
    const lockedTarget: { crypto?: object } = {};
    Object.defineProperty(lockedTarget, 'crypto', {
      value: Object.freeze(Object.create(Object.freeze({}))),
      configurable: false,
      writable: false,
    });
    expect(() => installRandomUUIDPolyfill(lockedTarget)).not.toThrow();
    expect(installRandomUUIDPolyfill(lockedTarget)).toBe(false);

    // Missing crypto object: installs minimal shim safely.
    const noCryptoTarget: { crypto?: { randomUUID?: () => string } } = {};
    expect(installRandomUUIDPolyfill(noCryptoTarget)).toBe(true);
    expect(noCryptoTarget.crypto?.randomUUID?.()).toMatch(UUID_V4_RE);
  });

  it('is imported first in web/src/main.tsx and web/src/remote-desktop-invite-bootstrap-entry.ts', () => {
    const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mainSrc = readFileSync(path.join(webDir, 'src/main.tsx'), 'utf8');
    const firstMainImport = mainSrc.split('\n').find((line) => line.trim().startsWith('import '));
    expect(firstMainImport).toContain("ensure-random-uuid");
    expect(mainSrc.indexOf('ensure-random-uuid')).toBeLessThan(mainSrc.indexOf('./app.js'));

    const inviteSrc = readFileSync(path.join(webDir, 'src/remote-desktop-invite-bootstrap-entry.ts'), 'utf8');
    const firstInviteImport = inviteSrc.split('\n').find((line) => line.trim().startsWith('import '));
    expect(firstInviteImport).toContain("ensure-random-uuid");
  });
});
