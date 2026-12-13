/**
 * The loopback hook server identifies a caller by a session NAME the caller writes (`x-imcodes-session`, or the body's `from`). A name
 * is not a secret: any agent process on the machine can write another session's name. For process sessions the daemon therefore hands
 * each launched process a random per-launch credential through its environment and requires it back whenever a request claims that
 * session's name. The credential never leaves the daemon's session store and the launched process's own environment.
 *
 * Residual (stated, not hidden): an agent that reads its OWN environment still holds its own credential, so it can act as itself - which
 * it already is. It cannot act as another session, because it never receives that session's credential. Sessions without a stored
 * credential (transport sessions that share one provider process, and process sessions launched before this field existed) keep the
 * name-only behaviour until they are relaunched.
 */
export const HOOK_SESSION_CREDENTIAL_ENV = 'IMCODES_HOOK_CREDENTIAL';
export const HOOK_SESSION_CREDENTIAL_HEADER = 'x-imcodes-hook-credential';
export const HOOK_SESSION_CREDENTIAL_ERROR = 'hook_session_credential_invalid';

/** Headers a local hook client attaches so the daemon can verify the session name it claims. Empty when the process has no credential. */
export function hookCredentialHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const credential = env[HOOK_SESSION_CREDENTIAL_ENV];
  return credential ? { [HOOK_SESSION_CREDENTIAL_HEADER]: credential } : {};
}

function isHookCredentialEnvKey(key: string): boolean {
  return key.toUpperCase() === HOOK_SESSION_CREDENTIAL_ENV;
}

/**
 * Copy ambient environment entries while excluding `HOOK_SESSION_CREDENTIAL_ENV`
 * (case-insensitively, matching Windows environment semantics) so shared
 * provider hosts and stdio MCP servers never inherit an unrelated credential
 * from the daemon's own process environment.
 */
export function envWithoutAmbientHookCredential(
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value === 'string' && !isHookCredentialEnvKey(key)) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Merge explicit session/MCP environment layers onto a sanitized ambient base,
 * forwarding only non-empty trimmed `HOOK_SESSION_CREDENTIAL_ENV` values under
 * the canonical uppercase key and omitting empty/whitespace ones.
 */
export function mergeEnvWithoutAmbientHookCredential(
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ...explicitLayers: Array<Record<string, string | undefined> | undefined>
): Record<string, string> {
  const env = envWithoutAmbientHookCredential(sourceEnv);
  for (const layer of explicitLayers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (typeof value !== 'string') continue;
      if (isHookCredentialEnvKey(key)) {
        const trimmed = value.trim();
        if (trimmed) env[HOOK_SESSION_CREDENTIAL_ENV] = trimmed;
        else delete env[HOOK_SESSION_CREDENTIAL_ENV];
        continue;
      }
      env[key] = value;
    }
  }
  return env;
}
