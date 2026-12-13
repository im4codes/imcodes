import { describe, expect, it } from 'vitest';
import { buildClaudeAgentEnv, getAgentEnvVars } from '../../src/agent/env-isolation.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../shared/hook-session-credential.js';
import { IMCODES_HOME_ENV } from '../../shared/imcodes-home-env.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../shared/session-resource-lifecycle.js';

describe('Claude SDK environment isolation', () => {
  it('passes explicit Claude auth/model vars without leaking other provider credentials', () => {
    const env = buildClaudeAgentEnv({
      ANTHROPIC_API_KEY: 'explicit-key',
      ANTHROPIC_AUTH_TOKEN: 'explicit-token',
      ANTHROPIC_BASE_URL: 'https://example.invalid/anthropic',
      ANTHROPIC_MODEL: 'claude-test',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-test',
      OPENAI_API_KEY: 'must-not-cross-provider',
      RANDOM_SECRET: 'must-not-leak',
    });

    expect(env).toMatchObject({
      ANTHROPIC_API_KEY: 'explicit-key',
      ANTHROPIC_AUTH_TOKEN: 'explicit-token',
      ANTHROPIC_BASE_URL: 'https://example.invalid/anthropic',
      ANTHROPIC_MODEL: 'claude-test',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-test',
    });
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('RANDOM_SECRET');
  });

  it('keeps empty explicit values and unsupported provider keys absent', () => {
    const env = buildClaudeAgentEnv({
      ANTHROPIC_API_KEY: '   ',
      OPENAI_BASE_URL: 'https://openai.invalid',
      GEMINI_API_KEY: 'gemini-secret',
    });

    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env).not.toHaveProperty('OPENAI_BASE_URL');
    expect(env).not.toHaveProperty('GEMINI_API_KEY');
    expect(getAgentEnvVars('claude-code')).toContain('ANTHROPIC_API_KEY');
  });

  it('preserves scoped session identity and mise runtime vars without widening the env', () => {
    const env = buildClaudeAgentEnv({
      IMCODES_SESSION: 'deck_test_claude',
      IMCODES_SESSION_LABEL: 'Claude test',
      IMCODES_DAEMON_SESSION_NAME: 'deck_test_claude',
      MISE_PYTHON_VERSION: '3.12',
      OPENAI_API_KEY: 'must-not-cross-provider',
      RANDOM_SECRET: 'must-not-leak',
    });

    expect(env).toMatchObject({
      IMCODES_SESSION: 'deck_test_claude',
      IMCODES_SESSION_LABEL: 'Claude test',
      IMCODES_DAEMON_SESSION_NAME: 'deck_test_claude',
      MISE_PYTHON_VERSION: '3.12',
    });
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('RANDOM_SECRET');
  });

  it('preserves IMCODES_HOOK_CREDENTIAL, IMCODES_HOME, IMCODES_SESSION_INSTANCE_ID, and IMCODES_RUNTIME_EPOCH without widening blocked secrets or leaking process.env credentials', () => {
    const previousHookCred = process.env[HOOK_SESSION_CREDENTIAL_ENV];
    process.env[HOOK_SESSION_CREDENTIAL_ENV] = 'ambient-must-not-leak';
    try {
      const env = buildClaudeAgentEnv({
        [HOOK_SESSION_CREDENTIAL_ENV]: '  cred-claude-123  ',
        [IMCODES_HOME_ENV]: '/tmp/scoped-imcodes-home',
        [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'inst-claude-1',
        [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-claude-1',
        OPENAI_API_KEY: 'must-not-cross-provider',
        RANDOM_SECRET: 'must-not-leak',
        IMCODES_SERVER_TOKEN: 'server-secret-must-not-leak',
      });

      expect(env).toMatchObject({
        [HOOK_SESSION_CREDENTIAL_ENV]: 'cred-claude-123',
        [IMCODES_HOME_ENV]: '/tmp/scoped-imcodes-home',
        [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'inst-claude-1',
        [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-claude-1',
      });
      expect(env).not.toHaveProperty('OPENAI_API_KEY');
      expect(env).not.toHaveProperty('RANDOM_SECRET');
      expect(env).not.toHaveProperty('IMCODES_SERVER_TOKEN');

      const emptyEnv = buildClaudeAgentEnv({
        [HOOK_SESSION_CREDENTIAL_ENV]: '   ',
      });
      expect(emptyEnv).not.toHaveProperty(HOOK_SESSION_CREDENTIAL_ENV);
      expect(buildClaudeAgentEnv({})).not.toHaveProperty(HOOK_SESSION_CREDENTIAL_ENV);
      expect(buildClaudeAgentEnv({ imcodes_hook_credential: '  cred-lower  ' })[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-lower');
    } finally {
      if (previousHookCred === undefined) delete process.env[HOOK_SESSION_CREDENTIAL_ENV];
      else process.env[HOOK_SESSION_CREDENTIAL_ENV] = previousHookCred;
    }
  });
});
