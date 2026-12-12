import { createHash } from 'node:crypto';
import type { Env } from '../env.js';
import { decryptSecret, encryptSecret } from './crypto.js';

const BIND_KEY_KDF_PREFIX = 'imcodes:api_key_bind:v1\0';

/**
 * Resolve the symmetric secret used to encrypt/decrypt bind_only API keys.
 * Prefers BOT_ENCRYPTION_KEY; derives a domain-separated 256-bit secret from
 * JWT_SIGNING_KEY when BOT_ENCRYPTION_KEY is unset (self-hosted compatibility).
 */
export function resolveApiKeyBindEncryptionSecret(
  env: Pick<Partial<Env>, 'BOT_ENCRYPTION_KEY' | 'JWT_SIGNING_KEY'>,
): string | null {
  const botKey = typeof env.BOT_ENCRYPTION_KEY === 'string' ? env.BOT_ENCRYPTION_KEY.trim() : '';
  if (botKey) return botKey;
  const jwtKey = typeof env.JWT_SIGNING_KEY === 'string' ? env.JWT_SIGNING_KEY.trim() : '';
  if (!jwtKey) return null;
  return createHash('sha256').update(BIND_KEY_KDF_PREFIX).update(jwtKey).digest('hex');
}

export function apiKeyBindSecretAad(userId: string, keyId: string): string {
  return `api_key_bind:${userId}:${keyId}`;
}

/** Encrypt a newly minted bind_only API key bound to `(userId, keyId)` via AAD. */
export function encryptBindOnlyApiKey(
  rawKey: string,
  userId: string,
  keyId: string,
  env: Pick<Partial<Env>, 'BOT_ENCRYPTION_KEY' | 'JWT_SIGNING_KEY'>,
): string | null {
  const secret = resolveApiKeyBindEncryptionSecret(env);
  if (!secret) return null;
  return encryptSecret(rawKey, secret, apiKeyBindSecretAad(userId, keyId));
}

/** Decrypt a stored bind_only API key; returns null if secret is unavailable or verification fails. */
export function decryptBindOnlyApiKey(
  encoded: string,
  userId: string,
  keyId: string,
  env: Pick<Partial<Env>, 'BOT_ENCRYPTION_KEY' | 'JWT_SIGNING_KEY'>,
): string | null {
  const secret = resolveApiKeyBindEncryptionSecret(env);
  if (!secret) return null;
  try {
    return decryptSecret(encoded, secret, apiKeyBindSecretAad(userId, keyId));
  } catch {
    return null;
  }
}
