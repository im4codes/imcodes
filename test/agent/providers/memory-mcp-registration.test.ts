import { readFile } from 'node:fs/promises';
import { parseMcpRuntimeCallerFromEnv } from '../../../src/daemon/memory-mcp-caller.js';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
  PROCESS_SESSION_AGENT_TYPES,
  TRANSPORT_SESSION_AGENT_TYPES,
} from '../../../shared/agent-types.js';
import { AGY_SDK_PROVIDER_ID } from '../../../shared/agy-agent.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../../shared/hook-session-credential.js';
import { IMCODES_SESSION_ENV } from '../../../shared/imcodes-send.js';
import {
  buildMemoryMcpServerEnv,
  IMCODES_DAEMON_NAMESPACE_ENV,
  IMCODES_DAEMON_PROJECT_NAME_ENV,
  IMCODES_DAEMON_PROJECT_ROOT_ENV,
  IMCODES_DAEMON_PROVIDER_ID_ENV,
  IMCODES_DAEMON_SERVER_ID_ENV,
  IMCODES_DAEMON_SESSION_NAME_ENV,
  IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV,
  IMCODES_DAEMON_USER_ID_ENV,
  IMCODES_MCP_TOOL_CATALOG_MODE_ENV,
  isMemoryMcpAllowedEnvKey,
  WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS,
} from '../../../shared/memory-mcp-env.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../../shared/memory-mcp-server-name.js';
import {
  MEMORY_MCP_PROVIDER_ID,
  MEMORY_MCP_PROVIDER_IDS,
} from '../../../shared/memory-ws.js';
import {
  getDefaultCodexMcpArgs,
  getCodexAppServerArgs,
  collectCodexTomlMcpServerKeysForIncognito,
  findEnabledImcodesMcpKeysFromConfig,
} from '../../../src/agent/providers/getDefaultCodexMcpArgs.js';
import { buildCodexMcpThreadConfig } from '../../../src/agent/providers/codex-sdk.js';
import {
  buildWindowsMcpRuntimeBaselineEnv,
  getDefaultAcpMcpServers,
  getDefaultMcpServers,
  isImcodesMemoryMcpLaunch,
  resolveImcodesMemoryMcpLaunch,
  withMemoryMcpSessionEnv,
  IMCODES_MEMORY_MCP_ARGS,
  IMCODES_MEMORY_MCP_COMMAND,
  IMCODES_MEMORY_MCP_LAUNCH_ARGS,
  IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
  IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL,
  IMCODES_MEMORY_MCP_POSIX_SHELL,
} from '../../../src/agent/providers/getDefaultMcpServers.js';
import { IMCODES_MCP_PARENT_PID_ENV } from '../../../src/daemon/mcp-stdio-lifecycle.js';
import { MCP_TOOL_CATALOG_MODES } from '../../../shared/mcp-tool-discovery.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../../shared/session-resource-lifecycle.js';

const sessionConfig = {
  sessionKey: 'route-1',
  sessionName: 'deck_alpha_worker',
  sessionInstanceId: 'instance-bound',
  runtimeEpoch: 'epoch-bound',
  projectName: 'alpha',
  serverId: 'srv-bound',
  providerId: 'codex-sdk',
  cwd: '/tmp/project',
  env: {
    [IMCODES_SESSION_ENV]: 'deck_alpha_worker',
    [IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV]: 'deck_sub_supervision_alpha',
    IMCODES_SERVER_TOKEN: 'server-secret',
    OAUTH_TOKEN: 'oauth-secret',
  },
  contextNamespace: {
    scope: 'user_private' as const,
    userId: 'user-secret-ish',
    projectId: 'github.com/acme/project',
  },
};

describe('managed provider MCP registration helpers', () => {
  it.each([...MEMORY_MCP_PROVIDER_IDS, AGY_SDK_PROVIDER_ID])('retains all identity fields through %s session-state rebuilds without borrowing the parent identity', (providerId) => {
    const input = { ...sessionConfig, providerId, sessionName: 'deck_alpha_brain', env: { ...sessionConfig.env, [IMCODES_SESSION_ENV]: 'deck_alpha_brain' } };
    const normalized = withMemoryMcpSessionEnv(input);
    expect(input.env).not.toHaveProperty(SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH);
    const rebuilt = getDefaultMcpServers({ sessionKey: 'opaque-native-route', cwd: input.cwd, env: normalized.env })[IMCODES_MEMORY_MCP_SERVER_NAME];
    const env = rebuilt.env;
    expect(env[IMCODES_DAEMON_SESSION_NAME_ENV]).toBe(input.sessionName);
    expect(parseMcpRuntimeCallerFromEnv(env)).toMatchObject({ sessionName: input.sessionName, namespace: input.contextNamespace, serverId: input.serverId, providerId });
    expect(env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]).toBe(input.sessionInstanceId);
    expect(env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]).toBe(input.runtimeEpoch);
    expect(env[IMCODES_DAEMON_PROVIDER_ID_ENV]).toBe(providerId);
    expect(env[IMCODES_DAEMON_SERVER_ID_ENV]).toBe(input.serverId);
    expect(JSON.parse(env[IMCODES_DAEMON_NAMESPACE_ENV])).toEqual(input.contextNamespace);
    expect(normalized.env?.IMCODES_SERVER_TOKEN).toBe('server-secret');
    expect(env.IMCODES_SERVER_TOKEN).toBeUndefined();
    const [acp] = getDefaultAcpMcpServers({ cwd: input.cwd, env: normalized.env });
    expect(Object.fromEntries(acp.env.map(({ name, value }) => [name, value]))).toEqual(env);
  });

  it('explicit current runtime identity replaces stale stored env fields without leaking into another session', () => {
    const a = withMemoryMcpSessionEnv(sessionConfig);
    const b = withMemoryMcpSessionEnv({ ...sessionConfig, sessionName: 'deck_beta_worker', sessionInstanceId: 'new-instance', runtimeEpoch: 'new-epoch', env: a.env });
    expect(b.env?.[IMCODES_DAEMON_SESSION_NAME_ENV]).toBe('deck_beta_worker');
    expect(b.env?.[IMCODES_SESSION_ENV]).toBe('deck_beta_worker');
    expect(b.env?.[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]).toBe('new-instance');
    expect(b.env?.[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]).toBe('new-epoch');
    expect(a.env?.[IMCODES_DAEMON_SESSION_NAME_ENV]).toBe(sessionConfig.sessionName);
    expect(a.env?.[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]).toBe(sessionConfig.runtimeEpoch);
  });
  it('pins the exact seventeen managed provider matrix and excludes process/OpenClaw providers', () => {
    expect(MEMORY_MCP_PROVIDER_IDS).toEqual([
      MEMORY_MCP_PROVIDER_ID.CLAUDE_CODE_SDK,
      MEMORY_MCP_PROVIDER_ID.GROK_SDK,
      MEMORY_MCP_PROVIDER_ID.KIMI_SDK,
      MEMORY_MCP_PROVIDER_ID.HERMES_AGENT,
      MEMORY_MCP_PROVIDER_ID.COPILOT_SDK,
      MEMORY_MCP_PROVIDER_ID.CODEX_SDK,
      MEMORY_MCP_PROVIDER_ID.QODER_SDK,
      MEMORY_MCP_PROVIDER_ID.CURSOR_HEADLESS,
      MEMORY_MCP_PROVIDER_ID.OPENCODE_SDK,
      MEMORY_MCP_PROVIDER_ID.QWEN,
      MEMORY_MCP_PROVIDER_ID.DEEPSEEK_HARNESS,
      MEMORY_MCP_PROVIDER_ID.PI,
      MEMORY_MCP_PROVIDER_ID.MUSE_CODE_SDK,
      MEMORY_MCP_PROVIDER_ID.CODEBUDDY_CHINA,
      MEMORY_MCP_PROVIDER_ID.CODEBUDDY_INTERNATIONAL,
      MEMORY_MCP_PROVIDER_ID.TRAE_CLI,
      MEMORY_MCP_PROVIDER_ID.DOUBAO_CLI,
    ]);

    expect(TRANSPORT_SESSION_AGENT_TYPES.filter((agentType) => (
      !MEMORY_MCP_PROVIDER_IDS.includes(agentType as (typeof MEMORY_MCP_PROVIDER_IDS)[number])
    ))).toEqual([AGY_SDK_PROVIDER_ID, CLAUDE_CODE_CLI_SDK_AGENT_TYPE, 'openclaw']);
    expect(PROCESS_SESSION_AGENT_TYPES.some((agentType) => (
      MEMORY_MCP_PROVIDER_IDS.includes(agentType as (typeof MEMORY_MCP_PROVIDER_IDS)[number])
    ))).toBe(false);
  });

  it('builds a minimal stdio server config without forwarding daemon secrets', () => {
    const servers = getDefaultMcpServers(sessionConfig);
    const server = servers[IMCODES_MEMORY_MCP_SERVER_NAME];

    expect(server).toMatchObject({
      type: 'stdio',
      command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
      args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS],
    });
    expect(server.env[IMCODES_DAEMON_USER_ID_ENV]).toBe('user-secret-ish');
    expect(JSON.parse(server.env[IMCODES_DAEMON_NAMESPACE_ENV])).toEqual({
      scope: 'user_private',
      userId: 'user-secret-ish',
      projectId: 'github.com/acme/project',
    });
    expect(server.env[IMCODES_DAEMON_SESSION_NAME_ENV]).toBe('deck_alpha_worker');
    expect(server.env[IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV]).toBe('deck_sub_supervision_alpha');
    expect(server.env[IMCODES_DAEMON_PROJECT_NAME_ENV]).toBe('alpha');
    expect(server.env[IMCODES_DAEMON_PROJECT_ROOT_ENV]).toBe('/tmp/project');
    expect(server.env[IMCODES_DAEMON_SERVER_ID_ENV]).toBe('srv-bound');
    expect(server.env[IMCODES_DAEMON_PROVIDER_ID_ENV]).toBe('codex-sdk');
    expect(server.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]).toBe('instance-bound');
    expect(server.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]).toBe('epoch-bound');
    expect(server.env[IMCODES_MCP_TOOL_CATALOG_MODE_ENV]).toBe(MCP_TOOL_CATALOG_MODES.STATIC_FULL);
    expect(server.env.IMCODES_SERVER_TOKEN).toBeUndefined();
    expect(server.env.OAUTH_TOKEN).toBeUndefined();
    expect(Object.keys(server.env).every(isMemoryMcpAllowedEnvKey)).toBe(true);
  });

  it('requires an explicit proven client opt-in before using dynamic publication', () => {
    const server = getDefaultMcpServers(sessionConfig, {
      toolCatalogMode: MCP_TOOL_CATALOG_MODES.DYNAMIC,
    })[IMCODES_MEMORY_MCP_SERVER_NAME];

    expect(server.env[IMCODES_MCP_TOOL_CATALOG_MODE_ENV]).toBe(MCP_TOOL_CATALOG_MODES.DYNAMIC);
  });

  it('defaults Antigravity (agy-sdk, agy-acp) and Pi providers to static_full MCP tool catalog, matching Codex and Claude, while honoring explicit dynamic opt-in', () => {
    for (const providerId of [
      AGY_SDK_PROVIDER_ID,
      'agy-acp',
      'pi',
      MEMORY_MCP_PROVIDER_ID.CODEX_SDK,
      MEMORY_MCP_PROVIDER_ID.CLAUDE_CODE_SDK,
      CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
    ]) {
      const server = getDefaultMcpServers({
        ...sessionConfig,
        providerId,
      })[IMCODES_MEMORY_MCP_SERVER_NAME];
      expect(server.env[IMCODES_MCP_TOOL_CATALOG_MODE_ENV], providerId).toBe(MCP_TOOL_CATALOG_MODES.STATIC_FULL);

      const sessionWrapped = withMemoryMcpSessionEnv({
        ...sessionConfig,
        providerId,
      });
      expect(sessionWrapped.env?.[IMCODES_MCP_TOOL_CATALOG_MODE_ENV], providerId).toBe(MCP_TOOL_CATALOG_MODES.STATIC_FULL);

      const explicitOverride = getDefaultMcpServers(
        { ...sessionConfig, providerId },
        { toolCatalogMode: MCP_TOOL_CATALOG_MODES.DYNAMIC },
      )[IMCODES_MEMORY_MCP_SERVER_NAME];
      expect(explicitOverride.env[IMCODES_MCP_TOOL_CATALOG_MODE_ENV], providerId).toBe(MCP_TOOL_CATALOG_MODES.DYNAMIC);
    }
  });

  it('fills daemon-local identity for local personal namespaces without user ids', () => {
    const servers = getDefaultMcpServers({
      ...sessionConfig,
      contextNamespace: {
        scope: 'personal',
        projectId: 'github.com/acme/project',
      },
    });
    const server = servers[IMCODES_MEMORY_MCP_SERVER_NAME];

    expect(server.env[IMCODES_DAEMON_USER_ID_ENV]).toBe('daemon-local');
    expect(JSON.parse(server.env[IMCODES_DAEMON_NAMESPACE_ENV])).toEqual({
      scope: 'personal',
      userId: 'daemon-local',
      projectId: 'github.com/acme/project',
    });
  });

  it('allow-lists MCP child env even when the source process env has secrets', () => {
    const env = buildMemoryMcpServerEnv({
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
      [IMCODES_DAEMON_NAMESPACE_ENV]: '{"scope":"personal","userId":"user-1"}',
    }, {
      PATH: '/bin',
      HOME: '/tmp/home',
      NODE_OPTIONS: '--no-warnings',
      IMCODES_SERVER_TOKEN: 'server-secret',
      OPENAI_API_KEY: 'api-secret',
      RANDOM_ENV: 'nope',
    });

    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/tmp/home',
      NODE_OPTIONS: '--no-warnings',
      [IMCODES_DAEMON_USER_ID_ENV]: 'user-1',
      [IMCODES_DAEMON_NAMESPACE_ENV]: '{"scope":"personal","userId":"user-1"}',
    });
  });

  it('builds ACP-shaped env entries for ACP user sessions', () => {
    const [server] = getDefaultAcpMcpServers(sessionConfig);

    expect(server.name).toBe(IMCODES_MEMORY_MCP_SERVER_NAME);
    expect(server.command).toBe(IMCODES_MEMORY_MCP_LAUNCH_COMMAND);
    expect(server.args).toEqual([...IMCODES_MEMORY_MCP_LAUNCH_ARGS]);
    expect(server.env).toContainEqual({ name: IMCODES_DAEMON_USER_ID_ENV, value: 'user-secret-ish' });
    expect(server.env).toContainEqual({
      name: IMCODES_MCP_TOOL_CATALOG_MODE_ENV,
      value: MCP_TOOL_CATALOG_MODES.STATIC_FULL,
    });
    expect(server.env.some((entry) => entry.name === 'IMCODES_SERVER_TOKEN')).toBe(false);
  });

  it('propagates IMCODES_HOOK_CREDENTIAL across getDefaultMcpServers, getDefaultAcpMcpServers, and withMemoryMcpSessionEnv without reading process.env or emitting blank values', () => {
    const previousAmbient = process.env[HOOK_SESSION_CREDENTIAL_ENV];
    process.env[HOOK_SESSION_CREDENTIAL_ENV] = 'ambient-cred-must-not-leak';
    try {
      const explicitConfig = {
        ...sessionConfig,
        env: {
          ...sessionConfig.env,
          [HOOK_SESSION_CREDENTIAL_ENV]: '  cred-session-123  ',
        },
      };
      const stdioServer = getDefaultMcpServers(explicitConfig)[IMCODES_MEMORY_MCP_SERVER_NAME];
      expect(stdioServer.env[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-session-123');
      expect(stdioServer.env.IMCODES_SERVER_TOKEN).toBeUndefined();
      expect(Object.keys(stdioServer.env).every(isMemoryMcpAllowedEnvKey)).toBe(true);

      const [acpServer] = getDefaultAcpMcpServers(explicitConfig);
      expect(acpServer.env).toContainEqual({ name: HOOK_SESSION_CREDENTIAL_ENV, value: 'cred-session-123' });

      const wrapped = withMemoryMcpSessionEnv(explicitConfig);
      expect(wrapped.env?.[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-session-123');
      expect(getDefaultMcpServers(wrapped)[IMCODES_MEMORY_MCP_SERVER_NAME].env[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-session-123');

      // Session without explicit credential must never inherit ambient process.env.
      const cleanStdio = getDefaultMcpServers(sessionConfig)[IMCODES_MEMORY_MCP_SERVER_NAME];
      expect(cleanStdio.env[HOOK_SESSION_CREDENTIAL_ENV]).toBeUndefined();
      const [cleanAcp] = getDefaultAcpMcpServers(sessionConfig);
      expect(cleanAcp.env.some((entry) => entry.name === HOOK_SESSION_CREDENTIAL_ENV)).toBe(false);
      expect(withMemoryMcpSessionEnv(sessionConfig).env?.[HOOK_SESSION_CREDENTIAL_ENV]).toBeUndefined();

      // Blank/whitespace credential must not be emitted.
      const blankConfig = {
        ...sessionConfig,
        env: { ...sessionConfig.env, [HOOK_SESSION_CREDENTIAL_ENV]: '   ' },
      };
      expect(getDefaultMcpServers(blankConfig)[IMCODES_MEMORY_MCP_SERVER_NAME].env).not.toHaveProperty(HOOK_SESSION_CREDENTIAL_ENV);
      expect(withMemoryMcpSessionEnv(blankConfig).env).not.toHaveProperty(HOOK_SESSION_CREDENTIAL_ENV);
    } finally {
      if (previousAmbient === undefined) delete process.env[HOOK_SESSION_CREDENTIAL_ENV];
      else process.env[HOOK_SESSION_CREDENTIAL_ENV] = previousAmbient;
    }
  });

  it('uses explicit sub-session identity and parent project instead of inferring project from deck_sub names or labels', () => {
    const servers = getDefaultMcpServers({
      ...sessionConfig,
      sessionKey: 'route-sub',
      sessionName: 'deck_sub_abc123',
      projectName: 'alpha',
      label: 'friendly-worker',
      env: {},
    });
    const server = servers[IMCODES_MEMORY_MCP_SERVER_NAME];

    expect(server.env[IMCODES_DAEMON_SESSION_NAME_ENV]).toBe('deck_sub_abc123');
    expect(server.env[IMCODES_DAEMON_PROJECT_NAME_ENV]).toBe('alpha');
    expect(server.env[IMCODES_DAEMON_SESSION_NAME_ENV]).not.toBe('friendly-worker');
  });

  it('does not mistake a provider resume key for an IM.codes session identity', () => {
    const server = getDefaultMcpServers({
      sessionKey: 'ef801947-be9a-4bb7-966d-87be08a40015',
      bindExistingKey: 'provider-resume-key',
      contextNamespace: { scope: 'user_private', userId: 'user-1' },
    })[IMCODES_MEMORY_MCP_SERVER_NAME];
    expect(server.env[IMCODES_DAEMON_SESSION_NAME_ENV]).toBeUndefined();
  });

  it('keeps Codex app-server startup argv free of daemon identity values', () => {
    const args = getDefaultCodexMcpArgs();
    const serialized = JSON.stringify(args);

    expect(serialized).toContain(IMCODES_MEMORY_MCP_SERVER_NAME);
    expect(serialized).toContain('imcodes');
    expect(serialized).toContain('memory');
    expect(serialized).not.toContain(IMCODES_DAEMON_USER_ID_ENV);
    expect(serialized).not.toContain(IMCODES_DAEMON_NAMESPACE_ENV);
    expect(serialized).not.toContain('user-secret-ish');
    expect(serialized).not.toContain('github.com/acme/project');
    expect(serialized).toContain('IMCODES_MCP_TOOL_CATALOG_MODE');
    expect(serialized).toContain('static_full');
  });

  it('keeps native multi-agent collaboration available at app-server process start', () => {
    // The app-server is shared by every session. Disabling a feature here would
    // hide native collaboration from analysis and non-Brain sessions too; Brain
    // task participation is enforced by the daemon relay instead.
    const args = getCodexAppServerArgs();
    expect(args).toContain('features.default_mode_request_user_input=true');
    expect(args, 'no process-wide feature may be disabled').not.toContain('--disable');
    expect(JSON.stringify(args)).not.toContain('multi_agent');
    expect(args.at(-1)).toBe('app-server');
    // The IM MCP catalog must stay intact so send_message/supervision still work.
    const serialized = JSON.stringify(args);
    expect(serialized).toContain('IMCODES_MCP_TOOL_CATALOG_MODE');
    expect(serialized).toContain('static_full');
  });

});

describe('production parent-identity injection', () => {
  it('declares the host parent pid on every real POSIX launch, exec-preserving', () => {
    // R2 shipped the `expectedParentPid` check with NO producer: the only
    // setter anywhere in the repository was a test, so the mechanism protected
    // nothing real. This pins the declaration to the launch shape MCP clients
    // actually run, rather than to a helper or a test-supplied env.
    if (process.platform === 'win32') {
      // Windows has no `exec`: a wrapper would leave an intermediate process
      // between client and server and break signal/exit-code fidelity, so this
      // platform keeps the direct launch and is deliberately not narrowed.
      expect(IMCODES_MEMORY_MCP_LAUNCH_COMMAND).toBe(IMCODES_MEMORY_MCP_COMMAND);
      expect([...IMCODES_MEMORY_MCP_LAUNCH_ARGS]).toEqual([...IMCODES_MEMORY_MCP_ARGS]);
      return;
    }
    expect(IMCODES_MEMORY_MCP_LAUNCH_COMMAND).toBe(IMCODES_MEMORY_MCP_POSIX_SHELL);
    expect(IMCODES_MEMORY_MCP_LAUNCH_COMMAND.startsWith('/')).toBe(true);
    const script = IMCODES_MEMORY_MCP_LAUNCH_ARGS[1] ?? '';
    expect(script, 'the wrapper must declare its own parent').toContain(`${IMCODES_MCP_PARENT_PID_ENV}=$PPID`);
    expect(script, 'exec: no shell survives, so stdio/exit/signals are unchanged').toContain('exec "$0" "$@"');
    expect(
      [...IMCODES_MEMORY_MCP_LAUNCH_ARGS].slice(2),
      'the wrapped command is the real server, unchanged',
    ).toEqual([IMCODES_MEMORY_MCP_COMMAND, ...IMCODES_MEMORY_MCP_ARGS]);
  });

  it('routes the stdio and Codex consumers through that same shape', () => {
    // One source of truth. A consumer left on the bare command would spawn a
    // server with no declared parent and silently lose the protection.
    const server = getDefaultMcpServers(sessionConfig)[IMCODES_MEMORY_MCP_SERVER_NAME];
    expect(server.command).toBe(IMCODES_MEMORY_MCP_LAUNCH_COMMAND);
    expect(server.args).toEqual([...IMCODES_MEMORY_MCP_LAUNCH_ARGS]);
    const codex = getDefaultCodexMcpArgs(sessionConfig).join(' ');
    expect(codex).toContain(`command=${JSON.stringify(IMCODES_MEMORY_MCP_LAUNCH_COMMAND)}`);
  });

  it('switches Codex per-thread MCP to Streamable HTTP when a live hook port is active and preserves incognito isolation', () => {
    expect(getDefaultCodexMcpArgs({ httpPort: 51999 })).toEqual([]);
    expect(getCodexAppServerArgs({ httpPort: 51999 })).toEqual([
      '-c',
      'features.default_mode_request_user_input=true',
      '-c',
      'thread_unload_delay_secs=0',
      'app-server',
    ]);

    const httpCfg = buildCodexMcpThreadConfig(sessionConfig, { httpPort: 51999 }) as Record<string, any>;
    expect(httpCfg.mcp_servers[IMCODES_MEMORY_MCP_SERVER_NAME]).toEqual({
      url: 'http://127.0.0.1:51999/mcp',
      http_headers: {
        'x-imcodes-session': 'deck_alpha_worker',
        'x-imcodes-session-instance-id': 'instance-bound',
        'x-imcodes-mcp-catalog-mode': 'static_full',
        'x-imcodes-server-id': 'srv-bound',
      },
    });

    const incogHttpCfg = buildCodexMcpThreadConfig({ ...sessionConfig, incognito: true }, { httpPort: 51999 });
    expect(incogHttpCfg?.mcp_servers).toBeUndefined();

    expect(collectCodexTomlMcpServerKeysForIncognito(`
[mcp_servers.custom-http]
url = "http://127.0.0.1:51915/mcp"
[mcp_servers.custom-hdr.http_headers]
x-imcodes-session = "deck_cd_brain"
`)).toEqual(['custom-http', 'custom-hdr']);

    expect(findEnabledImcodesMcpKeysFromConfig({
      'custom-http': { url: 'http://127.0.0.1:51915/mcp' },
      'disabled-http': { url: 'http://127.0.0.1:51915/mcp', enabled: false },
    })).toEqual(['custom-http']);
  });

  it('resolves bundled Windows daemon-runtime launch to node.exe + dist/src/index.js with spaces intact', () => {
    const winNode = 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\node.exe';
    const winEntry = 'C:\\Program Files\\IM.codes\\resources\\daemon-runtime\\package\\dist\\src\\index.js';
    const resolved = resolveImcodesMemoryMcpLaunch({
      platform: 'win32',
      execPath: winNode,
      cliEntryPath: winEntry,
      existsSync: (p) => p === winEntry,
    });
    expect(resolved).toEqual({
      command: winNode,
      args: [winEntry, 'memory', 'mcp'],
    });
    expect(isImcodesMemoryMcpLaunch(resolved.command, resolved.args)).toBe(true);

    // Falls back to bare command when compiled entry is absent or execPath is not Node.
    expect(resolveImcodesMemoryMcpLaunch({
      platform: 'win32',
      execPath: winNode,
      cliEntryPath: winEntry,
      existsSync: () => false,
    })).toEqual({ command: 'imcodes', args: ['memory', 'mcp'] });

    expect(resolveImcodesMemoryMcpLaunch({
      platform: 'win32',
      execPath: 'C:\\Program Files\\IM.codes\\IM.codes.exe',
      cliEntryPath: winEntry,
      existsSync: () => true,
    })).toEqual({ command: 'imcodes', args: ['memory', 'mcp'] });
  });

  it('uses absolute [node, dist/src/index.js] inside POSIX sh -c wrapper for both bundled and global npm installs, while preserving bare fallback', () => {
    const wrapper = `${IMCODES_MCP_PARENT_PID_ENV}=$PPID exec "$0" "$@"`;
    const posixNode = '/Applications/IM.codes.app/Contents/Resources/daemon-runtime/node';
    const posixEntry = '/Applications/IM.codes.app/Contents/Resources/daemon-runtime/package/dist/src/index.js';
    const resolved = resolveImcodesMemoryMcpLaunch({
      platform: 'darwin',
      execPath: posixNode,
      cliEntryPath: posixEntry,
      existsSync: (p) => p === posixEntry,
    });
    expect(resolved).toEqual({
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', wrapper, posixNode, posixEntry, 'memory', 'mcp'],
    });
    expect(isImcodesMemoryMcpLaunch(resolved.command, resolved.args)).toBe(true);

    // Global npm installs on POSIX (nvm, Homebrew, custom prefix with spaces, isBundledRuntime: false)
    // must ALSO resolve to absolute [execPath, entry, 'memory', 'mcp'] so minimal launchd/systemd PATH works.
    for (const [platform, nodePath, entryPath] of [
      ['darwin', '/Users/admin/.nvm/versions/node/v22.24.0/bin/node', '/Users/admin/.nvm/versions/node/v22.24.0/lib/node_modules/imcodes/dist/src/index.js'],
      ['darwin', '/opt/homebrew/bin/node', '/opt/homebrew/lib/node_modules/imcodes/dist/src/index.js'],
      ['linux', '/usr/bin/node', '/opt/custom path/imcodes/dist/src/index.js'],
    ] as const) {
      const globalResolved = resolveImcodesMemoryMcpLaunch({
        platform,
        execPath: nodePath,
        cliEntryPath: entryPath,
        existsSync: (p) => p === entryPath,
        isBundledRuntime: false,
      });
      expect(globalResolved).toEqual({
        command: IMCODES_MEMORY_MCP_POSIX_SHELL,
        args: ['-c', wrapper, nodePath, entryPath, 'memory', 'mcp'],
      });
      expect(isImcodesMemoryMcpLaunch(globalResolved.command, globalResolved.args)).toBe(true);
    }

    // Missing compiled entry, uncompiled dev src/index.js, and non-Node SEA binaries still fall back to bare imcodes.
    expect(resolveImcodesMemoryMcpLaunch({
      platform: 'linux',
      execPath: '/usr/bin/node',
      cliEntryPath: '/opt/custom/dist/src/index.js',
      existsSync: () => false,
    })).toEqual({
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', wrapper, 'imcodes', 'memory', 'mcp'],
    });

    expect(resolveImcodesMemoryMcpLaunch({
      platform: 'darwin',
      execPath: '/opt/homebrew/bin/node',
      cliEntryPath: '/Users/admin/repo/src/index.js',
      existsSync: () => true,
    })).toEqual({
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', wrapper, 'imcodes', 'memory', 'mcp'],
    });

    expect(resolveImcodesMemoryMcpLaunch({
      platform: 'darwin',
      execPath: '/usr/local/bin/imcodes',
      cliEntryPath: '/usr/local/lib/imcodes/dist/src/index.js',
      existsSync: () => true,
    })).toEqual({
      command: IMCODES_MEMORY_MCP_POSIX_SHELL,
      args: ['-c', wrapper, 'imcodes', 'memory', 'mcp'],
    });
  });

  it('recognizes legacy/upgraded imcodes-memory launches without matching unrelated node scripts', () => {
    const wrapper = `${IMCODES_MCP_PARENT_PID_ENV}=$PPID exec "$0" "$@"`;
    expect(isImcodesMemoryMcpLaunch('imcodes', ['memory', 'mcp'])).toBe(true);
    expect(isImcodesMemoryMcpLaunch('C:\\Program Files\\IM.codes\\bin\\imcodes.cmd', ['memory', 'mcp'])).toBe(true);
    expect(isImcodesMemoryMcpLaunch('/opt/daemon-runtime/releases/v1/node', ['/opt/daemon-runtime/releases/v1/package/dist/src/index.js', 'memory', 'mcp'])).toBe(true);
    expect(isImcodesMemoryMcpLaunch(IMCODES_MEMORY_MCP_POSIX_SHELL, ['-c', wrapper, '/opt/daemon-runtime/releases/v2/node', '/opt/daemon-runtime/releases/v2/package/dist/src/index.js', 'memory', 'mcp'])).toBe(true);
    expect(isImcodesMemoryMcpLaunch(IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL, ['-c', wrapper, '/opt/daemon-runtime/releases/v2/node', '/opt/daemon-runtime/releases/v2/package/dist/src/index.js', 'memory', 'mcp'])).toBe(true);
    expect(isImcodesMemoryMcpLaunch(IMCODES_MEMORY_MCP_POSIX_SHELL, ['-c', wrapper, 'imcodes', 'memory', 'mcp'])).toBe(true);
    expect(isImcodesMemoryMcpLaunch(IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL, ['-c', wrapper, 'imcodes', 'memory', 'mcp'])).toBe(true);

    // Negative cases: unrelated scripts/subcommands/wrappers must never match.
    expect(isImcodesMemoryMcpLaunch('node', ['/some/other/server.js'])).toBe(false);
    expect(isImcodesMemoryMcpLaunch('node', ['/opt/app/dist/src/index.js', 'serve'])).toBe(false);
    expect(isImcodesMemoryMcpLaunch('node', ['index.js', 'memory', 'mcp'])).toBe(false);
    expect(isImcodesMemoryMcpLaunch(IMCODES_MEMORY_MCP_POSIX_SHELL, ['-c', 'echo hi', 'imcodes', 'memory', 'mcp'])).toBe(false);
    expect(isImcodesMemoryMcpLaunch(IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL, ['-c', 'echo hi', 'imcodes', 'memory', 'mcp'])).toBe(false);
    expect(isImcodesMemoryMcpLaunch('/usr/bin/python3', ['/opt/app/dist/src/index.js', 'memory', 'mcp'])).toBe(false);
  });

  it('injects canonical non-secret Windows OS runtime baseline env vars on win32 without leaking secrets or touching POSIX / session env', () => {
    const winProcessEnv: Record<string, string | undefined> = {
      SystemRoot: '   ',
      SYSTEMROOT: ' C:\\Windows ',
      windir: 'C:\\Windows',
      systemdrive: 'C:',
      COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
      Temp: 'C:\\Temp',
      tmp: '   ',
      PATH: 'C:\\Secret\\Tools',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-anthropic-secret',
      [HOOK_SESSION_CREDENTIAL_ENV]: 'hook-secret',
      IMCODES_SERVER_TOKEN: 'server-secret',
    };

    const winServer = getDefaultMcpServers(sessionConfig, {
      platform: 'win32',
      processEnv: winProcessEnv,
    })[IMCODES_MEMORY_MCP_SERVER_NAME];

    expect(winServer.env.SystemRoot).toBe('C:\\Windows');
    expect(winServer.env.WINDIR).toBe('C:\\Windows');
    expect(winServer.env.SystemDrive).toBe('C:');
    expect(winServer.env.ComSpec).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(winServer.env.TEMP).toBe('C:\\Temp');
    expect(winServer.env.TMP).toBeUndefined();
    expect(Object.keys(winServer.env).filter((k) => k.toLowerCase() === 'systemroot')).toEqual(['SystemRoot']);
    expect(Object.keys(winServer.env).filter((k) => k.toLowerCase() === 'windir')).toEqual(['WINDIR']);
    expect(Object.keys(winServer.env).filter((k) => k.toLowerCase() === 'comspec')).toEqual(['ComSpec']);
    expect(Object.keys(winServer.env).every(isMemoryMcpAllowedEnvKey)).toBe(true);
    expect(winServer.env.OPENAI_API_KEY).toBeUndefined();
    expect(winServer.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(winServer.env[HOOK_SESSION_CREDENTIAL_ENV]).toBeUndefined();
    expect(winServer.env.IMCODES_SERVER_TOKEN).toBeUndefined();
    expect(winServer.env.PATH).not.toBe('C:\\Secret\\Tools');

    const [winAcp] = getDefaultAcpMcpServers(sessionConfig, {
      platform: 'win32',
      processEnv: winProcessEnv,
    });
    const acpNames = winAcp.env.map((e) => e.name);
    expect(new Set(acpNames).size).toBe(acpNames.length);
    expect(winAcp.env).toContainEqual({ name: 'SystemRoot', value: 'C:\\Windows' });
    expect(winAcp.env).toContainEqual({ name: 'WINDIR', value: 'C:\\Windows' });
    expect(winAcp.env).toContainEqual({ name: 'SystemDrive', value: 'C:' });
    expect(winAcp.env).toContainEqual({ name: 'ComSpec', value: 'C:\\Windows\\System32\\cmd.exe' });
    expect(winAcp.env).toContainEqual({ name: 'TEMP', value: 'C:\\Temp' });
    expect(acpNames).not.toContain('TMP');
    expect(acpNames).not.toContain('OPENAI_API_KEY');
    expect(acpNames).not.toContain('ANTHROPIC_API_KEY');
    expect(acpNames).not.toContain(HOOK_SESSION_CREDENTIAL_ENV);

    // Cross-fallback: SystemRoot <-> WINDIR, and never invent fake paths when both are absent.
    expect(buildWindowsMcpRuntimeBaselineEnv('win32', { WINDIR: 'D:\\Win' })).toEqual({
      WINDIR: 'D:\\Win',
      SystemRoot: 'D:\\Win',
    });
    expect(buildWindowsMcpRuntimeBaselineEnv('win32', { SYSTEMROOT: 'E:\\Windows' })).toEqual({
      SystemRoot: 'E:\\Windows',
      WINDIR: 'E:\\Windows',
    });
    expect(buildWindowsMcpRuntimeBaselineEnv('win32', { SystemRoot: '  ', WINDIR: '' })).toEqual({});

    // POSIX platforms must emit none of the Windows OS baseline keys.
    for (const platform of ['linux', 'darwin'] as const) {
      const posixServer = getDefaultMcpServers(sessionConfig, {
        platform,
        processEnv: winProcessEnv,
      })[IMCODES_MEMORY_MCP_SERVER_NAME];
      for (const key of WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS) {
        expect(posixServer.env[key]).toBeUndefined();
      }
      expect(buildWindowsMcpRuntimeBaselineEnv(platform, winProcessEnv)).toEqual({});
    }

    // withMemoryMcpSessionEnv must never copy Windows OS baseline keys onto session config.env.
    const cleanConfig = { ...sessionConfig, env: { ...sessionConfig.env } };
    const origSystemRoot = process.env.SystemRoot;
    const origWindir = process.env.WINDIR;
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.SystemRoot = 'C:\\Windows';
    process.env.WINDIR = 'C:\\Windows';
    try {
      const normalized = withMemoryMcpSessionEnv(cleanConfig);
      for (const key of WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS) {
        expect(normalized.env?.[key]).toBeUndefined();
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform });
      if (origSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = origSystemRoot;
      if (origWindir === undefined) delete process.env.WINDIR;
      else process.env.WINDIR = origWindir;
    }
  });
});
