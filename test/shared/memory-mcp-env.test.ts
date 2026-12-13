import { describe, expect, it } from 'vitest';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../shared/hook-session-credential.js';
import {
  IMCODES_DAEMON_NAMESPACE_ENV,
  IMCODES_DAEMON_USER_ID_ENV,
  IMCODES_DAEMON_PROVIDER_ID_ENV,
  IMCODES_MCP_TOOL_CATALOG_MODE_ENV,
  MEMORY_MCP_ENV_KEYS,
  buildMemoryMcpServerEnv,
  isMemoryMcpAllowedEnvKey,
} from '../../shared/memory-mcp-env.js';

describe('memory MCP env allow-list', () => {
  it('builds only identity and safe passthrough env keys', () => {
    const env = buildMemoryMcpServerEnv({
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
      [IMCODES_DAEMON_NAMESPACE_ENV]: '{"scope":"personal","userId":"user-1","projectId":"repo"}',
      [IMCODES_DAEMON_PROVIDER_ID_ENV]: 'codex-sdk',
    }, {
      PATH: '/bin',
      HOME: '/tmp/home',
      NODE_OPTIONS: '--conditions=test',
      SECRET_TOKEN: 'do-not-copy',
      IMCODES_SERVER_TOKEN: 'do-not-copy',
    });

    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/tmp/home',
      NODE_OPTIONS: '--conditions=test',
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
      [IMCODES_DAEMON_NAMESPACE_ENV]: '{"scope":"personal","userId":"user-1","projectId":"repo"}',
      [IMCODES_DAEMON_PROVIDER_ID_ENV]: 'codex-sdk',
    });
    expect(isMemoryMcpAllowedEnvKey('SECRET_TOKEN')).toBe(false);
    expect(isMemoryMcpAllowedEnvKey(IMCODES_DAEMON_USER_ID_ENV)).toBe(true);
    expect(isMemoryMcpAllowedEnvKey(IMCODES_DAEMON_PROVIDER_ID_ENV)).toBe(true);
    expect(isMemoryMcpAllowedEnvKey(IMCODES_MCP_TOOL_CATALOG_MODE_ENV)).toBe(true);
    expect(isMemoryMcpAllowedEnvKey(HOOK_SESSION_CREDENTIAL_ENV)).toBe(true);
    expect(MEMORY_MCP_ENV_KEYS.HOOK_CREDENTIAL).toBe(HOOK_SESSION_CREDENTIAL_ENV);
  });

  it('forwards IMCODES_HOOK_CREDENTIAL only from explicit identity and never from sourceEnv', () => {
    const withCred = buildMemoryMcpServerEnv({
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
      [HOOK_SESSION_CREDENTIAL_ENV]: '  cred-explicit  ',
    }, {
      PATH: '/bin',
      [HOOK_SESSION_CREDENTIAL_ENV]: 'ambient-secret',
    });
    expect(withCred[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-explicit');

    const withoutCred = buildMemoryMcpServerEnv({
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
    }, {
      PATH: '/bin',
      [HOOK_SESSION_CREDENTIAL_ENV]: 'ambient-secret',
    });
    expect(withoutCred).not.toHaveProperty(HOOK_SESSION_CREDENTIAL_ENV);

    const blankCred = buildMemoryMcpServerEnv({
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
      [HOOK_SESSION_CREDENTIAL_ENV]: '   ',
    }, {
      PATH: '/bin',
      [HOOK_SESSION_CREDENTIAL_ENV]: 'ambient-secret',
    });
    expect(blankCred).not.toHaveProperty(HOOK_SESSION_CREDENTIAL_ENV);
  });
});
