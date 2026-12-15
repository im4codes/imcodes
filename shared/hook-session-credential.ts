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

function copyBaseEnv(
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  stripHookCredential: boolean,
  isWindows: boolean,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (!isWindows) {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (typeof value === 'string' && (!stripHookCredential || !isHookCredentialEnvKey(key))) {
        env[key] = value;
      }
    }
    return env;
  }

  // On Windows, collapse case-variant Path/PATH keys cleanly so downstream
  // child spawns never emit duplicate case-colliding entries in CreateProcess.
  const pathKeys: string[] = [];
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string') continue;
    if (stripHookCredential && isHookCredentialEnvKey(key)) continue;
    if (key.toUpperCase() === 'PATH') {
      pathKeys.push(key);
      continue;
    }
    env[key] = value;
  }
  if (pathKeys.length === 1) {
    const k = pathKeys[0]!;
    env[k] = sourceEnv[k]!;
  } else if (pathKeys.length > 1) {
    const canonical = pathKeys.includes('PATH') ? 'PATH' : pathKeys[0]!;
    const mergedParts: string[] = [];
    const seen = new Set<string>();
    for (const k of pathKeys) {
      for (const part of (sourceEnv[k] ?? '').split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const norm = trimmed.replace(/[\\/]+$/, '').toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        mergedParts.push(trimmed);
      }
    }
    env[canonical] = mergedParts.join(';');
  }
  return env;
}

function mergeEnvLayersInternal(
  platform: NodeJS.Platform,
  stripAmbientHook: boolean,
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  explicitLayers: Array<Record<string, string | undefined> | undefined>,
): Record<string, string> {
  const isWindows = platform === 'win32';
  const env = copyBaseEnv(sourceEnv, stripAmbientHook, isWindows);
  for (const layer of explicitLayers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (typeof value !== 'string') continue;
      if (stripAmbientHook && isHookCredentialEnvKey(key)) {
        const trimmed = value.trim();
        if (trimmed) env[HOOK_SESSION_CREDENTIAL_ENV] = trimmed;
        else delete env[HOOK_SESSION_CREDENTIAL_ENV];
        continue;
      }
      if (isWindows && key.toUpperCase() === 'PATH') {
        for (const existingKey of Object.keys(env)) {
          if (existingKey.toUpperCase() === 'PATH' && existingKey !== key) {
            delete env[existingKey];
          }
        }
      }
      env[key] = value;
    }
  }
  return env;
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
  return copyBaseEnv(sourceEnv, true, process.platform === 'win32');
}

/**
 * Merge environment layers on top of a base environment, folding Windows `Path`/`PATH`
 * keys case-insensitively (`platform === 'win32'`) while keeping POSIX `PATH` case-sensitive.
 */
export function mergeProcessEnvForPlatform(
  platform: NodeJS.Platform,
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ...explicitLayers: Array<Record<string, string | undefined> | undefined>
): Record<string, string> {
  return mergeEnvLayersInternal(platform, false, sourceEnv, explicitLayers);
}

export function mergeProcessEnv(
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ...explicitLayers: Array<Record<string, string | undefined> | undefined>
): Record<string, string> {
  return mergeEnvLayersInternal(process.platform, false, sourceEnv, explicitLayers);
}

export function mergeEnvWithoutAmbientHookCredentialForPlatform(
  platform: NodeJS.Platform,
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  ...explicitLayers: Array<Record<string, string | undefined> | undefined>
): Record<string, string> {
  return mergeEnvLayersInternal(platform, true, sourceEnv, explicitLayers);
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
  return mergeEnvLayersInternal(process.platform, true, sourceEnv, explicitLayers);
}
