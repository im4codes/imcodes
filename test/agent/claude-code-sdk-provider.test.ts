import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE } from '../../shared/cron-types.js';

const childProcessMock = vi.hoisted(() => ({
  // Accept both (file, args, cb) and (file, args, opts, cb) signatures.
  execFile: vi.fn((..._args: unknown[]) => {
    const cb = (typeof _args[2] === 'function' ? _args[2] : _args[3]) as
      | ((err: Error | null, stdout: string, stderr: string) => void)
      | undefined;
    cb?.(null, 'ok\n', '');
    return {} as never;
  }),
  // A real EventEmitter that dies when signalled, because that is what a
  // process does and what teardown now waits for. The previous fake had no-op
  // `once`/`on`, so it modelled a child that never reports its own death: with
  // the audited awaited teardown, killProcessTree could then only escape via
  // its grace timer, and under fake timers nothing advances that timer once the
  // test's advance window has passed. The provider was fine; the fake could not
  // answer the question teardown had started asking.
  spawn: vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      killed: boolean;
      kill: (signal?: NodeJS.Signals) => boolean;
    };
    child.killed = false;
    child.kill = vi.fn((_signal?: NodeJS.Signals) => {
      child.killed = true;
      // Asynchronous, like a real signal delivery: teardown must observe the
      // exit through its listener, not synchronously inside kill().
      setImmediate(() => child.emit('exit', null, _signal ?? 'SIGTERM'));
      return true;
    }) as never;
    return child;
  }) as never,
}));

vi.mock('node:child_process', () => ({
  execFile: childProcessMock.execFile,
  spawn: childProcessMock.spawn,
}));

const sdkMock = vi.hoisted(() => {
  let nextMessages: any[] = [];
  let nextMessageBatches: any[][] | null = null;
  let waitForClose = false;
  let interruptNeverResolves = false;
  let nextContextUsage: { totalTokens?: number } | null = null;
  const runs: Array<{ prompt: string; promptSource: unknown; options: Record<string, unknown>; closed: boolean; interrupted: boolean; stoppedTasks: string[]; contextUsageCalls: number; resolveClose?: () => void }> = [];
  // The provider drives the SDK in streaming-input mode, so `prompt` is an
  // AsyncIterable<SDKUserMessage>, not a string — that is what lets a message
  // reach a query still running subagents. This mock stands in for the SDK, so it
  // resolves the queue to the user text the SDK would read, keeping `run.prompt`
  // a string for every assertion below.
  const readPromptText = (prompt: unknown): string => {
    if (typeof prompt === 'string') return prompt;
    const buffered = (prompt as { buffer?: Array<{ message?: { content?: unknown } }> })?.buffer?.[0];
    const content = buffered?.message?.content;
    return typeof content === 'string' ? content : '';
  };
  const query = vi.fn(({ prompt, options }: { prompt: unknown; options: Record<string, unknown> }) => {
    const run = { prompt: readPromptText(prompt), promptSource: prompt, options, closed: false, interrupted: false, stoppedTasks: [] as string[], contextUsageCalls: 0, resolveClose: undefined as (() => void) | undefined };
    runs.push(run);
    const messages = nextMessageBatches?.shift() ?? nextMessages;
    async function* gen() {
      for (const message of messages) yield message;
      if (waitForClose && !run.closed) {
        await new Promise<void>((resolve) => {
          run.resolveClose = resolve;
        });
      }
    }
    const iterator = gen() as AsyncGenerator<any, void> & { close(): void; interrupt(): Promise<void>; stopTask(taskId: string): Promise<void>; getContextUsage(): Promise<{ totalTokens?: number }> };
    iterator.close = () => {
      run.closed = true;
      run.resolveClose?.();
    };
    iterator.interrupt = async () => {
      run.interrupted = true;
      if (interruptNeverResolves) {
        await new Promise<void>(() => {});
      }
    };
    iterator.stopTask = async (taskId: string) => {
      run.stoppedTasks.push(taskId);
    };
    iterator.getContextUsage = async () => {
      run.contextUsageCalls += 1;
      return nextContextUsage ?? {};
    };
    return iterator;
  });
  return {
    query,
    runs,
    readPromptText,
    setNextMessages(messages: any[]) { nextMessages = messages; nextMessageBatches = null; },
    setNextMessageBatches(batches: any[][]) { nextMessageBatches = batches.map((batch) => [...batch]); },
    setWaitForClose(value: boolean) { waitForClose = value; },
    setInterruptNeverResolves(value: boolean) { interruptNeverResolves = value; },
    setNextContextUsage(value: { totalTokens?: number } | null) { nextContextUsage = value; },
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: sdkMock.query,
}));

vi.mock('../../src/util/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { ClaudeCodeSdkProvider, isClaudeAuthFailureMessage } from '../../src/agent/providers/claude-code-sdk.js';
import { PROVIDER_ACTIVE_TURN_DELIVERY_KINDS } from '../../src/agent/transport-provider.js';
import type { AgentMessage, ToolCallEvent } from '../../shared/agent-message.js';
import type { ProviderContextPayload } from '../../shared/context-types.js';
import { MEMORY_MCP_STATUS } from '../../shared/memory-ws.js';
import {
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_DIAGNOSTIC,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_STATUS,
  makeClaudeSubagentCanonicalKey,
} from '../../shared/sdk-subagent-status.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../shared/hook-session-credential.js';
import { IMCODES_HOME_ENV } from '../../shared/imcodes-home-env.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../shared/session-resource-lifecycle.js';
import { buildProviderContextPayload } from '../../src/agent/transport-runtime-assembly.js';
import { renderSessionIdentityProfiles } from '../../shared/session-identity.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const waitFor = async (predicate: () => boolean, timeoutMs = 1_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const sdkPresetAppend = (options: Record<string, unknown>): string | undefined => {
  const systemPrompt = options.systemPrompt;
  if (!systemPrompt || typeof systemPrompt !== 'object' || Array.isArray(systemPrompt)) return undefined;
  const candidate = systemPrompt as Record<string, unknown>;
  return candidate.type === 'preset'
    && candidate.preset === 'claude_code'
    && typeof candidate.append === 'string'
    ? candidate.append
    : undefined;
};
const sdkSubagentTools = (tools: ToolCallEvent[]) => tools.filter((tool) => tool.detail?.kind === SDK_SUBAGENT_DETAIL_KIND);

describe('ClaudeCodeSdkProvider', () => {
  beforeEach(() => {
    vi.useRealTimers();
    sdkMock.query.mockClear();
    sdkMock.runs.length = 0;
    sdkMock.setNextMessages([]);
    sdkMock.setWaitForClose(false);
    sdkMock.setInterruptNeverResolves(false);
    sdkMock.setNextContextUsage(null);
    childProcessMock.spawn.mockClear();
  });

  it.skipIf(process.platform === 'win32')(
    'connects by probing the bundled claude binary, not a bare PATH lookup of `claude`',
    async () => {
      // A systemd/nvm daemon's PATH has no `claude`. Probing the bare name made
      // connect() spawn it and fail with `spawn claude ENOENT`, so no Claude,
      // MiniMax or GLM session could start even though the SDK's bundled
      // binary was present and every real spawn uses it.
      childProcessMock.execFile.mockClear();
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      expect(childProcessMock.execFile.mock.calls.filter((call) => call[0] === 'claude')).toEqual([]);
      expect(childProcessMock.execFile).not.toHaveBeenCalled();
    },
  );

  it('queues a correlated peer notification at Claude\'s next safe boundary without closing the live query', async () => {
    sdkMock.setWaitForClose(true);
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-delegation-notify',
      sessionName: 'deck_project_brain',
      cwd: '/tmp/project',
    });
    const sendPromise = provider.send('route-delegation-notify', 'foreground work');
    await waitFor(() => sdkMock.runs.length === 1);

    const result = await provider.notifyActiveDelegation?.('route-delegation-notify', {
      notificationId: 'notification_identity',
      delegationId: 'delegation_identity',
      sourceSessionName: 'deck_sub_auditor',
      text: 'delegated audit finished',
    });

    expect(result).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const queue = sdkMock.runs[0]?.promptSource as { buffer?: Array<Record<string, any>> };
    expect(queue.buffer?.at(-1)).toMatchObject({
      type: 'user',
      uuid: 'notification_identity',
      // `now` preempts the Agent SDK turn; a completed audit/delegation reply
      // must arrive during the active query without stopping its work.
      priority: 'next',
      shouldQuery: true,
      isSynthetic: true,
      origin: {
        kind: 'peer',
        from: 'deck_sub_auditor',
        name: 'delegation_identity',
      },
      message: { role: 'user', content: 'delegated audit finished' },
    });
    expect(sdkMock.runs[0]?.closed).toBe(false);

    await provider.endSession('route-delegation-notify');
    await sendPromise;
  });

  it.each([
    PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.QUEUED_MESSAGE,
    PROVIDER_ACTIVE_TURN_DELIVERY_KINDS.MCP_MESSAGE,
  ])('inserts %s at Claude\'s next safe boundary instead of preempting it', async (deliveryKind) => {
    sdkMock.setWaitForClose(true);
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-queued-message-notify',
      sessionName: 'deck_project_brain',
      cwd: '/tmp/project',
    });
    const sendPromise = provider.send('route-queued-message-notify', 'foreground work');
    await waitFor(() => sdkMock.runs.length === 1);

    const result = await provider.notifyActiveDelegation?.('route-queued-message-notify', {
      notificationId: 'queued_notification_identity',
      delegationId: 'queue-append:queued_notification_identity',
      sourceSessionName: 'deck_project_brain',
      text: 'append at the next safe boundary',
      deliveryKind,
    });

    expect(result).toBe(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const queue = sdkMock.runs[0]?.promptSource as { buffer?: Array<Record<string, any>> };
    expect(queue.buffer?.at(-1)).toMatchObject({
      type: 'user',
      uuid: 'queued_notification_identity',
      // `now` cancels/preempts an Agent SDK turn. `next` keeps the live turn
      // running and drains at its next safe boundary.
      priority: 'next',
      shouldQuery: true,
      // A queued message is the user's own composer input; appending it
      // mid-turn must not restamp it as synthetic peer input, or the model
      // reports it as "not from the user".
      origin: { kind: 'human' },
      message: { role: 'user', content: 'append at the next safe boundary' },
    });
    expect(queue.buffer?.at(-1)).not.toHaveProperty('isSynthetic');
    expect(sdkMock.runs[0]?.closed).toBe(false);

    await provider.endSession('route-queued-message-notify');
    await sendPromise;
  });

  afterEach(() => {
    delete process.env.IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS;
    delete process.env.IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS;
  });

  const collectToolsForMessages = async (
    messages: any[],
    routeId: string,
    sessionName = 'deck_project_claude',
  ): Promise<{ tools: ToolCallEvent[]; run: { prompt: string; options: Record<string, unknown> } }> => {
    sdkMock.setNextMessages(messages);
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: routeId,
      sessionName,
      cwd: '/tmp/project',
      resumeId: `session-${routeId}`,
    });
    const tools: ToolCallEvent[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push(tool));
    await provider.send(routeId, 'hello');
    await flush();
    return { tools, run: sdkMock.runs.at(-1)! };
  };

  it('reports Memory MCP ready after provider connect', async () => {
    const provider = new ClaudeCodeSdkProvider();
    expect(provider.getMemoryMcpStatus()).toMatchObject({
      providerId: 'claude-code-sdk',
      status: MEMORY_MCP_STATUS.UNKNOWN,
      connected: false,
      degradedReasons: [],
    });

    await provider.connect({ binaryPath: 'claude' });

    expect(provider.getMemoryMcpStatus()).toMatchObject({
      providerId: 'claude-code-sdk',
      status: MEMORY_MCP_STATUS.READY,
      connected: true,
      degradedReasons: [],
    });
  });

  it('keeps concurrent session MCP resource identities isolated from a poisoned parent environment', async () => {
    const priorInstance = process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID];
    const priorEpoch = process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH];
    process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID] = 'foreign-instance';
    process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH] = 'foreign-epoch';
    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await Promise.all([
        provider.createSession({
          sessionKey: 'route-resource-a', sessionName: 'deck_alpha_brain', cwd: '/tmp/a',
          sessionInstanceId: 'instance-a', runtimeEpoch: 'epoch-a',
        }),
        provider.createSession({
          sessionKey: 'route-resource-b', sessionName: 'deck_beta_brain', cwd: '/tmp/b',
          sessionInstanceId: 'instance-b', runtimeEpoch: 'epoch-b',
        }),
      ]);

      await Promise.all([
        provider.send('route-resource-a', 'turn a'),
        provider.send('route-resource-b', 'turn b'),
      ]);
      await flush();

      const envFor = (prompt: string) => {
        const run = sdkMock.runs.find((candidate) => candidate.prompt === prompt)!;
        const servers = run.options.mcpServers as Record<string, { env: Record<string, string> }>;
        return servers[IMCODES_MEMORY_MCP_SERVER_NAME]!.env;
      };
      expect(envFor('turn a')).toMatchObject({
        [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'instance-a',
        [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-a',
      });
      expect(envFor('turn b')).toMatchObject({
        [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'instance-b',
        [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-b',
      });
      expect(JSON.stringify(sdkMock.runs.map((run) => run.options.mcpServers))).not.toContain('foreign-instance');
      expect(JSON.stringify(sdkMock.runs.map((run) => run.options.mcpServers))).not.toContain('foreign-epoch');
    } finally {
      if (priorInstance === undefined) delete process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID];
      else process.env[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID] = priorInstance;
      if (priorEpoch === undefined) delete process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH];
      else process.env[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH] = priorEpoch;
    }
  });

  it('refreshes MCP resource identity on restart/resume instead of retaining the previous epoch', async () => {
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-resource-refresh', sessionName: 'deck_alpha_brain', cwd: '/tmp/a',
      sessionInstanceId: 'instance-stable', runtimeEpoch: 'epoch-before', resumeId: 'claude-thread',
    });
    await provider.send('route-resource-refresh', 'before refresh');
    await flush();

    await provider.createSession({
      sessionKey: 'route-resource-refresh', sessionName: 'deck_alpha_brain', cwd: '/tmp/a',
      sessionInstanceId: 'instance-stable', runtimeEpoch: 'epoch-after',
      resumeId: 'claude-thread', skipCreate: true,
    });
    await provider.send('route-resource-refresh', 'after refresh');
    await flush();

    const envs = sdkMock.runs.map((run) => {
      const servers = run.options.mcpServers as Record<string, { env: Record<string, string> }>;
      return servers[IMCODES_MEMORY_MCP_SERVER_NAME]!.env;
    });
    expect(envs[0]).toMatchObject({
      [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'instance-stable',
      [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-before',
    });
    expect(envs[1]).toMatchObject({
      [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'instance-stable',
      [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-after',
    });
  });

  it('forwards IMCODES_HOOK_CREDENTIAL, IMCODES_HOME, and resource owner env to both Claude child env and imcodes-memory MCP env while filtering unrelated secrets', async () => {
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-hook-cred',
      sessionName: 'deck_alpha_brain',
      sessionInstanceId: 'instance-cc-1',
      runtimeEpoch: 'epoch-cc-1',
      cwd: '/tmp/a',
      env: {
        [HOOK_SESSION_CREDENTIAL_ENV]: '  cred-claude-sdk-1  ',
        [IMCODES_HOME_ENV]: '/tmp/scoped-imcodes-home',
        [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: 'instance-cc-1',
        [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: 'epoch-cc-1',
        IMCODES_SERVER_TOKEN: 'secret-must-not-leak',
        OPENAI_API_KEY: 'openai-must-not-leak',
      },
    });
    await provider.send('route-hook-cred', 'check hook cred');
    await flush();

    const run = sdkMock.runs.at(-1)!;
    const childEnv = run.options.env as Record<string, string>;
    expect(childEnv[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-claude-sdk-1');
    expect(childEnv[IMCODES_HOME_ENV]).toBe('/tmp/scoped-imcodes-home');
    expect(childEnv[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]).toBe('instance-cc-1');
    expect(childEnv[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]).toBe('epoch-cc-1');
    expect(childEnv.IMCODES_SERVER_TOKEN).toBeUndefined();
    expect(childEnv.OPENAI_API_KEY).toBeUndefined();

    const mcpEnv = (run.options.mcpServers as Record<string, { env: Record<string, string> }>)[IMCODES_MEMORY_MCP_SERVER_NAME]!.env;
    expect(mcpEnv[HOOK_SESSION_CREDENTIAL_ENV]).toBe('cred-claude-sdk-1');
    expect(mcpEnv[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]).toBe('instance-cc-1');
    expect(mcpEnv[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]).toBe('epoch-cc-1');
    expect(mcpEnv.IMCODES_SERVER_TOKEN).toBeUndefined();
    expect(mcpEnv.OPENAI_API_KEY).toBeUndefined();
  });

  it('keeps an incognito query in memory across turns with persistence and MCP memory disabled', async () => {
    sdkMock.setWaitForClose(true);
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'private-native' },
      { type: 'assistant', session_id: 'private-native', message: { content: [{ type: 'text', text: 'private answer' }], stop_reason: 'end_turn' } },
      { type: 'result', subtype: 'success', session_id: 'private-native', result: 'private answer', usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'private-route', sessionName: 'deck_private_brain', cwd: '/tmp/project', incognito: true });
    const completed: string[] = [];
    provider.onComplete((_sid, message) => completed.push(message.content));
    await provider.send('private-route', 'first private turn');
    await waitFor(() => completed.length === 1);
    expect(completed).toEqual(['private answer']);
    expect(sdkMock.runs[0].options).toMatchObject({ persistSession: false, strictMcpConfig: true, mcpServers: {} });
    expect(sdkMock.runs[0].options.resume).toBeUndefined();
    expect(sdkMock.runs[0].closed).toBe(false);
    await provider.send('private-route', 'second private turn');
    expect(sdkMock.runs).toHaveLength(1);
    expect((sdkMock.runs[0].promptSource as { buffer: unknown[] }).buffer).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.objectContaining({ content: 'second private turn' }) })]));
    await provider.cancel('private-route');
    await expect(provider.send('private-route', 'must not resume')).rejects.toThrow('Incognito conversation ended');
    expect(sdkMock.runs).toHaveLength(1);
    await provider.endSession('private-route');
    expect(sdkMock.runs[0].closed).toBe(true);
    await provider.disconnect();
  });

  it('uses stable resume id, emits cumulative text deltas, and completes from result', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1', model: 'claude-sonnet-4-6' },
      { type: 'stream_event', session_id: 'session-1', event: { type: 'message_start', message: { id: 'msg-1' } } },
      { type: 'stream_event', session_id: 'session-1', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.ts' } } } },
      { type: 'stream_event', session_id: 'session-1', event: { type: 'content_block_stop', index: 0 } },
      { type: 'stream_event', session_id: 'session-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } },
      { type: 'stream_event', session_id: 'session-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } },
      { type: 'assistant', session_id: 'session-1', message: { content: [{ type: 'text', text: 'Hello' }] } },
      { type: 'result', session_id: 'session-1', subtype: 'success', is_error: false, result: 'Hello', usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-1', cwd: '/tmp/project', resumeId: 'session-1' });

    const deltas: string[] = [];
    const completed: string[] = [];
    const tools: string[] = [];
    const sessionInfo: Array<Record<string, unknown>> = [];
    provider.onDelta((_sid, delta) => deltas.push(delta.delta));
    provider.onComplete((_sid, msg) => completed.push(msg.content));
    provider.onToolCall?.((_sid, tool) => tools.push(`${tool.name}:${tool.status}:${JSON.stringify(tool.input ?? null)}`));
    provider.onSessionInfo?.((_sid, info) => sessionInfo.push(info as Record<string, unknown>));

    await provider.send('route-1', 'hello');
    await flush();

    const run = sdkMock.runs[0];
    expect(run.options.sessionId).toBe('session-1');
    expect(run.options.resume).toBeUndefined();
    expect(run.options.includePartialMessages).toBe(true);
    expect(run.options.permissionMode).toBe('bypassPermissions');
    expect(run.options.settings).toBeUndefined();
    expect(run.options.appendSubagentSystemPrompt).toBeUndefined();
    // Native scheduling tools are disabled so the agent uses our imcodes-memory
    // MCP cron instead of creating claude.ai routines via RemoteTrigger.
    expect(run.options.disallowedTools).toContain('RemoteTrigger');
    expect(run.options.disallowedTools).toContain('CronCreate');
    expect(tools).toEqual([
      'Read:running:{"file_path":"a.ts"}',
      'Read:complete:{"file_path":"a.ts"}',
    ]);
    expect(deltas).toEqual(['Hel', 'Hello']);
    expect(completed).toEqual(['Hello']);
    expect(sessionInfo.some((info) => info.resumeId === 'session-1')).toBe(true);
    expect(sessionInfo.some((info) => info.model === 'claude-sonnet-4-6')).toBe(true);
  });

  describe('AskUserQuestion pause (canUseTool) and in-place answer', () => {
    async function startSession(sessionName: string | undefined) {
      sdkMock.setNextMessages([
        { type: 'system', subtype: 'init', session_id: 'session-1', model: 'claude-sonnet-4-6' },
      ]);
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({ sessionKey: 'route-ask', cwd: '/tmp/project', resumeId: 'session-1', ...(sessionName ? { sessionName } : {}) });
      await provider.send('route-ask', 'hello');
      await flush();
      const canUseTool = sdkMock.runs[0]!.options.canUseTool as (name: string, input: Record<string, unknown>, opts: { signal?: AbortSignal }) => Promise<Record<string, unknown>>;
      return { provider, canUseTool };
    }
    const questionInput = { questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] };

    it('pauses the model on AskUserQuestion until the daemon answers by sessionName, then continues the SAME turn with the answer', async () => {
      const { provider, canUseTool } = await startSession('deck_proj_brain');
      let settled: Record<string, unknown> | null = null;
      const pending = canUseTool('AskUserQuestion', questionInput, {}).then((result) => { settled = result; return result; });
      await flush();
      expect(settled).toBeNull(); // paused: the model has not been released

      // handleAskAnswer answers by the daemon-facing sessionName, not the route id.
      expect(provider.answerPendingQuestion('deck_proj_brain', 'Option B')).toBe(true);
      await expect(pending).resolves.toEqual({ behavior: 'deny', message: 'Option B', interrupt: false });
      // Nothing is pending any more: a second answer is not swallowed as if it were the first.
      expect(provider.answerPendingQuestion('deck_proj_brain', 'Option A')).toBe(false);
    });

    it('lets every other tool through untouched', async () => {
      const { canUseTool } = await startSession('deck_proj_brain');
      await expect(canUseTool('Read', { file_path: 'a.ts' }, {})).resolves.toEqual({ behavior: 'allow', updatedInput: { file_path: 'a.ts' } });
    });

    it('releases the model with its own choice when the question is aborted (stop), so nothing hangs', async () => {
      const { provider, canUseTool } = await startSession('deck_proj_brain');
      const abort = new AbortController();
      const pending = canUseTool('AskUserQuestion', questionInput, { signal: abort.signal });
      abort.abort();
      await expect(pending).resolves.toEqual({ behavior: 'allow', updatedInput: questionInput });
      expect(provider.answerPendingQuestion('deck_proj_brain', 'late')).toBe(false);
    });

    it('is keyed by the route id when no sessionName was given (documents why createSession must always pass it)', async () => {
      const { provider, canUseTool } = await startSession(undefined);
      void canUseTool('AskUserQuestion', questionInput, {});
      await flush();
      expect(provider.answerPendingQuestion('deck_proj_brain', 'x')).toBe(false);
      expect(provider.answerPendingQuestion('route-ask', 'x')).toBe(true);
    });
  });

  it('does not carry finished subagent rows into the next turn', async () => {
    // `subagentTasks` was append-only and survives session re-create, so rows
    // from a finished turn stayed forever. The 15-minute stale sweep and cancel
    // are both turn-blind: they flip such a row terminal and emit a snapshot
    // for it, which reaches the session as a completion notice naming a task
    // the current turn never started ("bvmpd67sr 在本会话不存在"). Live rows
    // must survive — a retained query exists because subagents are running.
    const provider = new ClaudeCodeSdkProvider();
    const state = {
      subagentTasks: new Map<string, { terminal: boolean; active: boolean }>([
        ['done-1', { terminal: true, active: false }],
        ['stopped-1', { terminal: false, active: false }],
        ['running-1', { terminal: false, active: true }],
      ]),
    };

    (provider as unknown as { pruneTerminalSubagentTasks: (s: unknown) => void })
      .pruneTerminalSubagentTasks(state);

    expect([...state.subagentTasks.keys()]).toEqual(['running-1']);
  });

  it('keeps subagent stream and full assistant frames out of the foreground message', async () => {
    // A Task subagent's frames ride the SAME session stream, tagged with
    // `parent_tool_use_id`. `currentText` / `currentMessageId` describe the
    // FOREGROUND message only. The token-stream path already checks that tag,
    // but the trailing full assistant frames did not: a text frame replaced
    // the foreground body, while a tool-only frame reset it to an empty string.
    // The next foreground token then rendered only the suffix after that reset.
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-sub', model: 'claude-sonnet-4-6' },
      { type: 'stream_event', session_id: 'session-sub', event: { type: 'message_start', message: { id: 'fg-1' } } },
      { type: 'stream_event', session_id: 'session-sub', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: "I'll begin" } } },
      // A real foreground tool remains open while a child happens to reuse the
      // same content-block index. The child must not replace or complete it.
      {
        type: 'stream_event', session_id: 'session-sub',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'fg-tool-1', name: 'Read', input: {} } },
      },
      {
        type: 'stream_event', session_id: 'session-sub',
        event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"main.ts"}' } },
      },
      // Subagent starts and streams while the foreground message is still open.
      { type: 'stream_event', session_id: 'session-sub', parent_tool_use_id: 'toolu_sub_1', event: { type: 'message_start', message: { id: 'sub-1' } } },
      { type: 'stream_event', session_id: 'session-sub', parent_tool_use_id: 'toolu_sub_1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'SUBAGENT REPORT' } } },
      { type: 'stream_event', session_id: 'session-sub', parent_tool_use_id: 'toolu_sub_1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' CONTINUED' } } },
      {
        type: 'stream_event', session_id: 'session-sub', parent_tool_use_id: 'toolu_sub_1',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'sub-stream-tool-1', name: 'Bash', input: {} } },
      },
      {
        type: 'stream_event', session_id: 'session-sub', parent_tool_use_id: 'toolu_sub_1',
        event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"private"}' } },
      },
      {
        type: 'stream_event', session_id: 'session-sub', parent_tool_use_id: 'toolu_sub_1',
        event: { type: 'content_block_stop', index: 1 },
      },
      // The SDK also flushes a full assistant frame for the subagent. Filtering
      // only its stream_event frames is insufficient: this frame used to
      // replace the foreground accumulator with the subagent's final text.
      {
        type: 'assistant',
        session_id: 'session-sub',
        parent_tool_use_id: 'toolu_sub_1',
        message: {
          id: 'sub-1-tools',
          content: [{ type: 'tool_use', id: 'sub-tool-1', name: 'Bash', input: { command: 'private subagent command' } }],
          stop_reason: 'tool_use',
        },
      },
      {
        type: 'assistant',
        session_id: 'session-sub',
        parent_tool_use_id: 'toolu_sub_1',
        message: {
          id: 'sub-1-final',
          content: [{ type: 'text', text: 'SUBAGENT FULL REPORT' }],
          stop_reason: 'end_turn',
        },
      },
      { type: 'stream_event', session_id: 'session-sub', event: { type: 'content_block_stop', index: 1 } },
      // Foreground resumes; it must continue from its own text, not the Task's.
      { type: 'stream_event', session_id: 'session-sub', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' searching.' } } },
      { type: 'assistant', session_id: 'session-sub', message: { content: [{ type: 'text', text: "I'll begin searching." }] } },
      { type: 'result', session_id: 'session-sub', subtype: 'success', is_error: false, result: "I'll begin searching.", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-sub', cwd: '/tmp/project', resumeId: 'session-sub' });

    const deltas: Array<{ id: string; text: string }> = [];
    const tools: Array<{ id: string; name: string }> = [];
    provider.onDelta((_sid, delta) => deltas.push({ id: delta.messageId, text: delta.delta }));
    provider.onToolCall((_sid, tool) => tools.push({ id: tool.id, name: tool.name }));

    await provider.send('route-sub', 'hello');
    await flush();

    // No subagent text may appear in any emitted delta, under any id.
    for (const d of deltas) {
      expect(d.text, 'subagent text leaked into a foreground delta').not.toContain('SUBAGENT');
    }
    // The foreground message accumulates only its own text, uninterrupted.
    const foreground = deltas.filter((d) => d.id === 'fg-1').map((d) => d.text);
    expect(foreground).toEqual(["I'll begin", "I'll begin searching."]);
    expect(tools).toEqual([
      { id: 'fg-tool-1', name: 'Read' },
      { id: 'fg-tool-1', name: 'Read' },
    ]);
  });

  it('resets the streaming accumulator across messages so a second message is not prefixed with the first', async () => {
    // A single turn with a tool round produces TWO assistant messages, each
    // with its own message_start id. The second message's streaming deltas must
    // start fresh — not carry the first message's full text as a prefix.
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-multi', model: 'claude-sonnet-4-6' },
      { type: 'stream_event', session_id: 'session-multi', event: { type: 'message_start', message: { id: 'msg-1' } } },
      { type: 'stream_event', session_id: 'session-multi', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let me check.' } } },
      { type: 'assistant', session_id: 'session-multi', message: { content: [{ type: 'text', text: 'Let me check.' }] } },
      // ── tool round happens here; the model then continues in a NEW message ──
      { type: 'stream_event', session_id: 'session-multi', event: { type: 'message_start', message: { id: 'msg-2' } } },
      { type: 'stream_event', session_id: 'session-multi', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'The answer' } } },
      { type: 'stream_event', session_id: 'session-multi', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ' is 42.' } } },
      { type: 'assistant', session_id: 'session-multi', message: { content: [{ type: 'text', text: 'The answer is 42.' }] } },
      { type: 'result', session_id: 'session-multi', subtype: 'success', is_error: false, result: 'The answer is 42.', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-multi', cwd: '/tmp/project', resumeId: 'session-multi' });

    const deltas: Array<{ id: string; text: string }> = [];
    provider.onDelta((_sid, delta) => deltas.push({ id: delta.messageId, text: delta.delta }));

    await provider.send('route-multi', 'hello');
    await flush();

    // Message 2's deltas must be its OWN text only, never prefixed with msg-1.
    const msg2Deltas = deltas.filter((d) => d.id === 'msg-2').map((d) => d.text);
    expect(msg2Deltas).toEqual(['The answer', 'The answer is 42.']);
    // Guard: no delta should ever contain both messages concatenated.
    expect(deltas.every((d) => !d.text.includes('Let me check.The answer'))).toBe(true);
  });

  it('uses the last assistant usage for completion metadata instead of cumulative result usage', async () => {
    sdkMock.setNextMessages([
      {
        type: 'assistant',
        session_id: 'session-usage',
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 30,
            cache_read_input_tokens: 20,
            output_tokens: 10,
          },
        },
      },
      {
        type: 'result',
        session_id: 'session-usage',
        subtype: 'success',
        is_error: false,
        result: 'Hello',
        usage: {
          input_tokens: 999,
          cache_creation_input_tokens: 400,
          cache_read_input_tokens: 300,
          output_tokens: 50,
        },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-usage', cwd: '/tmp/project', resumeId: 'session-usage' });

    const completed: AgentMessage[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg));

    await provider.send('route-usage', 'hello');
    await flush();

    expect(completed).toHaveLength(1);
    expect(completed[0]?.metadata).toMatchObject({
      usage: {
        input_tokens: 120,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 20,
        output_tokens: 10,
      },
      totalUsage: {
        input_tokens: 999,
        cache_creation_input_tokens: 400,
        cache_read_input_tokens: 300,
        output_tokens: 50,
      },
    });
  });

  it('reports usage that arrives in the full assistant frame after a terminal stream delta', async () => {
    sdkMock.setNextMessages([
      {
        type: 'stream_event',
        session_id: 'session-late-usage',
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { id: 'msg-late-usage' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-late-usage',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-late-usage',
        parent_tool_use_id: null,
        event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      },
      {
        type: 'assistant',
        session_id: 'session-late-usage',
        parent_tool_use_id: null,
        message: {
          id: 'msg-late-usage',
          content: [{ type: 'text', text: 'Done' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 12_000,
            cache_read_input_tokens: 700_000,
            output_tokens: 80,
          },
        },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-late-usage',
      cwd: '/tmp/project',
      resumeId: 'session-late-usage',
      agentId: 'MiniMax-M3',
    });

    const completed: AgentMessage[] = [];
    const usageUpdates: Array<Record<string, unknown>> = [];
    provider.onComplete((_sid, msg) => completed.push(msg));
    provider.onUsage?.((_sid, update) => usageUpdates.push(update as unknown as Record<string, unknown>));

    await provider.send('route-late-usage', 'hello');
    await flush();

    expect(completed).toHaveLength(1);
    expect(usageUpdates).toEqual([{
      messageId: 'msg-late-usage',
      finalized: true,
      model: 'MiniMax-M3',
      usage: {
        input_tokens: 12_000,
        cache_read_input_tokens: 700_000,
        output_tokens: 80,
      },
    }]);
  });

  it('reports result-only usage that trails a terminal stream delta', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-result-usage', model: 'MiniMax-M3' },
      {
        type: 'stream_event',
        session_id: 'session-result-usage',
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { id: 'msg-result-usage' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-result-usage',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-result-usage',
        parent_tool_use_id: null,
        event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      },
      {
        type: 'result',
        session_id: 'session-result-usage',
        subtype: 'success',
        is_error: false,
        result: 'Done',
        usage: {
          input_tokens: 14_000,
          cache_read_input_tokens: 710_000,
          output_tokens: 90,
        },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-result-usage',
      cwd: '/tmp/project',
      resumeId: 'session-result-usage',
      agentId: 'MiniMax-M3',
    });

    const completed: AgentMessage[] = [];
    const usageUpdates: Array<Record<string, unknown>> = [];
    provider.onComplete((_sid, msg) => completed.push(msg));
    provider.onUsage?.((_sid, update) => usageUpdates.push(update as unknown as Record<string, unknown>));

    await provider.send('route-result-usage', 'hello');
    await flush();

    expect(completed).toHaveLength(1);
    expect(usageUpdates).toEqual([{
      messageId: 'msg-result-usage',
      finalized: true,
      model: 'MiniMax-M3',
      usage: {
        input_tokens: 14_000,
        cache_read_input_tokens: 710_000,
        output_tokens: 90,
      },
    }]);
  });

  it('uses the SDK live context meter when a compatible endpoint reports zero usage', async () => {
    sdkMock.setNextContextUsage({ totalTokens: 734_321 });
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-live-context', model: 'MiniMax-M3' },
      {
        type: 'stream_event',
        session_id: 'session-live-context',
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { id: 'msg-live-context' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-live-context',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-live-context',
        parent_tool_use_id: null,
        event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      },
      {
        type: 'result',
        session_id: 'session-live-context',
        subtype: 'success',
        is_error: false,
        result: 'Done',
        usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-live-context',
      cwd: '/tmp/project',
      resumeId: 'session-live-context',
      agentId: 'MiniMax-M3',
    });

    const usageUpdates: Array<Record<string, unknown>> = [];
    provider.onUsage?.((_sid, update) => usageUpdates.push(update as unknown as Record<string, unknown>));

    await provider.send('route-live-context', 'hello');
    await flush();

    expect(sdkMock.runs.at(-1)?.contextUsageCalls).toBeGreaterThanOrEqual(1);
    expect(usageUpdates.at(-1)).toEqual({
      messageId: 'msg-live-context',
      model: 'MiniMax-M3',
      usage: {
        input_tokens: 734_321,
        output_tokens: 0,
      },
    });
  });

  it('keeps MiniMax message_start cache usage when reconciling the live context total', async () => {
    sdkMock.setNextContextUsage({ totalTokens: 452_797 });
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-live-cache', model: 'MiniMax-M3' },
      {
        type: 'stream_event',
        session_id: 'session-live-cache',
        parent_tool_use_id: null,
        event: {
          type: 'message_start',
          message: {
            id: 'msg-live-cache',
            usage: {
              input_tokens: 4_930,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 447_867,
              output_tokens: 0,
            },
          },
        },
      },
      {
        type: 'stream_event',
        session_id: 'session-live-cache',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } },
      },
      {
        type: 'stream_event',
        session_id: 'session-live-cache',
        parent_tool_use_id: null,
        event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      },
      {
        type: 'result',
        session_id: 'session-live-cache',
        subtype: 'success',
        is_error: false,
        result: 'Done',
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-live-cache',
      cwd: '/tmp/project',
      resumeId: 'session-live-cache',
      agentId: 'MiniMax-M3',
    });

    const usageUpdates: Array<Record<string, unknown>> = [];
    provider.onUsage?.((_sid, update) => usageUpdates.push(update as unknown as Record<string, unknown>));

    await provider.send('route-live-cache', 'hello');
    await flush();

    expect(usageUpdates.at(-1)).toEqual({
      messageId: 'msg-live-cache',
      model: 'MiniMax-M3',
      usage: {
        input_tokens: 4_930,
        cache_read_input_tokens: 447_867,
        output_tokens: 0,
      },
    });
  });

  it('falls back to completing from result when the SDK iterator never closes', async () => {
    vi.useFakeTimers();
    sdkMock.setWaitForClose(true);
    sdkMock.setNextMessages([
      { type: 'result', session_id: 'session-result-stuck', subtype: 'success', is_error: false, result: 'Done', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-result-stuck', cwd: '/tmp/project', resumeId: 'session-result-stuck' });

    const completed: AgentMessage[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg));

    await provider.send('route-result-stuck', 'hello');
    await vi.advanceTimersByTimeAsync(0);

    expect(completed).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(completed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);

    expect(completed.map((msg) => msg.content)).toEqual(['Done']);
    expect(completed[0]?.metadata).toMatchObject({ completionFallback: 'result-timeout' });
    expect(sdkMock.runs[0]?.closed).toBe(true);
  });

  it('does not close the SDK query after foreground result while a background Claude task is active', async () => {
    vi.useFakeTimers();
    sdkMock.setWaitForClose(true);
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-background-result', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-background-result',
        uuid: 'uuid-background-result-start',
        task_id: 'task-background-result',
        tool_use_id: 'tool-use-background-result',
        description: 'Run in background',
      },
      { type: 'result', session_id: 'session-background-result', subtype: 'success', is_error: false, result: 'Background task started', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-background-result',
      sessionName: 'deck_project_claude_background_result',
      cwd: '/tmp/project',
      resumeId: 'session-background-result',
    });
    const completed: AgentMessage[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg));

    await provider.send('route-background-result', 'hello');
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(0);

    expect(completed.map((msg) => msg.content)).toEqual(['Background task started']);
    expect(completed[0]?.metadata).toMatchObject({ completionFallback: 'result-timeout' });
    expect(sdkMock.runs[0]?.closed).toBe(false);
    expect(provider.getActiveWorkSnapshot('route-background-result')).toMatchObject({
      activeWorkCount: 1,
      busyReasons: ['background_monitor'],
    });
  });

  it('emits cancelled on cancel()', async () => {
    sdkMock.setWaitForClose(true);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-2', cwd: '/tmp/project', resumeId: 'session-2' });

    const errors: string[] = [];
    provider.onError((_sid, err) => errors.push(err.code));

    await provider.send('route-2', 'hello');
    await provider.cancel('route-2');
    await flush();

    const run = sdkMock.runs[0];
    expect(run.interrupted).toBe(true);
    expect(run.closed).toBe(true);
    expect(errors).toContain('CANCELLED');
  });

  it('force-kills the Claude child when cancel interrupt hangs', async () => {
    vi.useFakeTimers();
    sdkMock.setWaitForClose(true);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-hung-cancel', cwd: '/tmp/project', resumeId: 'session-hung-cancel' });

    await provider.send('route-hung-cancel', 'hello');
    const run = sdkMock.runs[0]!;
    const spawnFn = run.options.spawnClaudeCodeProcess as ((req: { command: string; args: string[]; cwd?: string; env?: Record<string, string>; signal?: AbortSignal }) => any);
    const child = spawnFn({ command: 'claude', args: ['--fake'] });
    sdkMock.setInterruptNeverResolves(true);

    const cancelPromise = provider.cancel('route-hung-cancel');
    await vi.advanceTimersByTimeAsync(1_600);
    await cancelPromise;

    expect(run.closed).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    // The awaited teardown resolved on the child's own exit, so no escalation
    // was needed. Pinning the absence matters: if teardown ever stops observing
    // the exit it would sit out the whole grace window and SIGKILL a process
    // that had already died.
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it('fresh createSession ignores previous internal continuity for the same route', async () => {
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-fresh', cwd: '/tmp/project', resumeId: 'old-session' });
    await provider.createSession({ sessionKey: 'route-fresh', cwd: '/tmp/project', fresh: true, resumeId: 'new-session' });

    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'new-session', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'new-session', subtype: 'success', is_error: false, result: 'ACK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    await provider.send('route-fresh', 'hello');
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.options.sessionId).toBe('new-session');
    expect(run.options.resume).toBeUndefined();
  });

  it('uses resume mode when createSession marks an inherited session as existing', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-existing', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-existing', subtype: 'success', is_error: false, result: 'ACK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-existing',
      cwd: '/tmp/project',
      resumeId: 'session-existing',
      skipCreate: true,
    });

    await provider.send('route-existing', 'hello');
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.options.resume).toBe('session-existing');
    expect(run.options.sessionId).toBeUndefined();
  });

  it('falls back to sessionId create when inherited resume id no longer exists', async () => {
    const makeIterator = (messages: any[]) => {
      async function* gen() {
        for (const message of messages) yield message;
      }
      const iterator = gen() as AsyncGenerator<any, void> & { close(): void; interrupt(): Promise<void> };
      iterator.close = () => {};
      iterator.interrupt = async () => {};
      return iterator;
    };

    sdkMock.query
      .mockImplementationOnce(({ prompt, options }: { prompt: unknown; options: Record<string, unknown> }) => {
        sdkMock.runs.push({ prompt: sdkMock.readPromptText(prompt), options, closed: false, interrupted: false });
        return makeIterator([
          {
            type: 'result',
            session_id: 'session-missing',
            subtype: 'error',
            is_error: true,
            errors: ['No conversation found with session ID: session-missing'],
          },
        ]);
      })
      .mockImplementationOnce(({ prompt, options }: { prompt: unknown; options: Record<string, unknown> }) => {
        sdkMock.runs.push({ prompt: sdkMock.readPromptText(prompt), options, closed: false, interrupted: false });
        return makeIterator([
          { type: 'system', subtype: 'init', session_id: 'session-missing', model: 'claude-sonnet-4-6' },
          { type: 'result', session_id: 'session-missing', subtype: 'success', is_error: false, result: 'ACK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
        ]);
      });

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-missing',
      cwd: '/tmp/project',
      resumeId: 'session-missing',
      skipCreate: true,
    });

    const completed: string[] = [];
    const errors: string[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg.content));
    provider.onError((_sid, err) => errors.push(err.message));

    await provider.send('route-missing', 'hello');
    await flush();

    expect(sdkMock.runs).toHaveLength(2);
    expect(sdkMock.runs[0]?.options.resume).toBe('session-missing');
    expect(sdkMock.runs[0]?.options.sessionId).toBeUndefined();
    expect(sdkMock.runs[1]?.options.sessionId).toBe('session-missing');
    expect(sdkMock.runs[1]?.options.resume).toBeUndefined();
    expect(completed).toEqual(['ACK']);
    expect(errors).toEqual([]);
  });

  it('interrupts a stuck connection-closed result and auto-continues the same session twice', async () => {
    const connectionError = 'API Error: Connection closed mid-response. The response above may be incomplete.';
    const makeIterator = (messages: any[], waitForClose: boolean) => {
      const run = {
        prompt: '',
        options: {} as Record<string, unknown>,
        closed: false,
        interrupted: false,
        stoppedTasks: [] as string[],
        resolveClose: undefined as (() => void) | undefined,
      };
      async function* gen() {
        for (const message of messages) yield message;
        if (waitForClose && !run.closed) {
          await new Promise<void>((resolve) => { run.resolveClose = resolve; });
        }
      }
      const iterator = gen() as AsyncGenerator<any, void> & { close(): void; interrupt(): Promise<void>; stopTask(taskId: string): Promise<void> };
      iterator.close = () => {
        run.closed = true;
        run.resolveClose?.();
      };
      iterator.interrupt = async () => { run.interrupted = true; };
      iterator.stopTask = async (taskId: string) => { run.stoppedTasks.push(taskId); };
      return { run, iterator };
    };
    // The provider now drives the SDK in streaming-input mode, so `prompt` is an
    // AsyncIterable<SDKUserMessage> rather than a string (this is what lets a
    // message reach a query that is still running subagents). This mock stands in
    // for the SDK, so it resolves the queue to the user text the SDK would read —
    // keeping `run.prompt` a string for the assertions below.
    const readPromptText = (prompt: unknown): string => {
      if (typeof prompt === 'string') return prompt;
      const buffered = (prompt as { buffer?: Array<{ message?: { content?: unknown } }> })?.buffer?.[0];
      const content = buffered?.message?.content;
      return typeof content === 'string' ? content : '';
    };
    const queueRun = (messages: any[], waitForClose: boolean) => ({ prompt, options }: { prompt: unknown; options: Record<string, unknown> }) => {
      const { run, iterator } = makeIterator(messages, waitForClose);
      run.prompt = readPromptText(prompt);
      run.options = options;
      sdkMock.runs.push(run);
      return iterator;
    };

    sdkMock.query
      .mockImplementationOnce(queueRun([
        { type: 'system', subtype: 'init', session_id: 'session-connection-retry', model: 'claude-sonnet-4-6' },
        { type: 'assistant', session_id: 'session-connection-retry', message: { content: [{ type: 'text', text: connectionError }] } },
        // Exact production shape: the useful reason is in assistant text and
        // the terminal result omits errors[]. Recovery must still engage.
        { type: 'result', session_id: 'session-connection-retry', subtype: 'error', is_error: true },
      ], true))
      .mockImplementationOnce(queueRun([
        { type: 'result', session_id: 'session-connection-retry', subtype: 'error', is_error: true, errors: [connectionError] },
      ], true))
      .mockImplementationOnce(queueRun([
        { type: 'result', session_id: 'session-connection-retry', subtype: 'success', is_error: false, result: 'Recovered answer', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ], false));

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-connection-retry', cwd: '/tmp/project' });
    const completed: string[] = [];
    const errors: string[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg.content));
    provider.onError((_sid, err) => errors.push(err.message));

    await provider.send('route-connection-retry', 'original work');
    for (let i = 0; i < 8; i++) await flush();

    expect(sdkMock.runs.map((run) => run.prompt)).toEqual(['original work', 'continue', 'continue']);
    expect(sdkMock.runs.slice(0, 2).every((run) => run.interrupted && run.closed)).toBe(true);
    expect(sdkMock.runs.slice(1).every((run) => run.options.resume === 'session-connection-retry')).toBe(true);
    expect(completed).toEqual(['Recovered answer']);
    expect(errors).toEqual([]);
  });

  it('does not append recovery guidance to prose that merely mentions a 401', () => {
    // Every string here came from, or models, a real successful answer. Telling
    // the user their session is broken because their reply contained the digits
    // 401 is worse than saying nothing: it sends them to /logout for no reason.
    const innocuous = [
      '平均每 G 毛利 401.61 元/G/月（12.96 元/G/天）',
      'Total: $401.00',
      'See server/src/routes/enroll.ts:401 for the guard.',
      'The endpoint returns 401 when the bearer token is missing.',
      'Detector matches the `[API Error: 401 Invalid API Key]` shape exactly.',
      'Service listens on port 4011 and answered in 4010ms.',
      'HEAD is now at 401abc9.',
      'All 402 tests passed.',
    ];
    for (const text of innocuous) {
      expect({ text, isAuthFailure: isClaudeAuthFailureMessage(text) })
        .toEqual({ text, isAuthFailure: false });
    }
  });

  it('still recognizes a real auth failure, including inside a joined SDK error list', () => {
    const genuine = [
      'Failed to authenticate. API Error: 401 Invalid authentication credentials',
      'API Error: 401 Unauthorized',
      'Invalid authentication credentials',
      // SDK errors arrive joined with '; ', so the notice is not always first.
      'stream closed; Failed to authenticate. API Error: 401 Invalid authentication credentials',
      'first line\nAPI Error: 401 Unauthorized',
    ];
    for (const text of genuine) {
      expect({ text, isAuthFailure: isClaudeAuthFailureMessage(text) })
        .toEqual({ text, isAuthFailure: true });
    }
  });

  it('tells users to logout, fully exit, and login again after a 401', async () => {
    const authError = 'Failed to authenticate. API Error: 401 Invalid authentication credentials';
    sdkMock.setNextMessages([
      {
        type: 'assistant',
        session_id: 'session-auth-guidance',
        message: { content: [{ type: 'text', text: authError }] },
      },
      {
        type: 'result',
        session_id: 'session-auth-guidance',
        subtype: 'error',
        is_error: true,
        errors: [authError],
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-auth-guidance', cwd: '/tmp/project' });
    const deltas: string[] = [];
    const errors: string[] = [];
    provider.onDelta((_sid, delta) => deltas.push(delta.delta));
    provider.onError((_sid, error) => errors.push(error.message));

    await provider.send('route-auth-guidance', 'hello');
    await flush();

    for (const message of [...deltas, ...errors]) {
      expect(message).toContain(authError);
      expect(message).toContain('run `/logout`');
      expect(message).toContain('fully exit Claude Code');
      expect(message).toContain('run `/login`');
    }
    expect(deltas).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it('waits for refreshed Claude credentials and retries one transient auth 403 without exposing it', async () => {
    const authError = 'Failed to authenticate. API Error: 403 Request not allowed';
    const tempHome = await mkdtemp(join(tmpdir(), 'imcodes-claude-auth-refresh-'));
    const credentialsPath = join(tempHome, '.claude', '.credentials.json');
    await mkdir(join(tempHome, '.claude'), { recursive: true });
    await writeFile(credentialsPath, '{"version":1}\n');
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS = '500';
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS = '5';
    sdkMock.setNextMessageBatches([
      [
        { type: 'system', subtype: 'init', session_id: 'session-auth-refresh', model: 'claude-sonnet-4-6' },
        { type: 'assistant', session_id: 'session-auth-refresh', message: { content: [{ type: 'text', text: authError }] } },
        { type: 'result', session_id: 'session-auth-refresh', subtype: 'error', is_error: true, errors: [authError] },
      ],
      [
        { type: 'result', session_id: 'session-auth-refresh', subtype: 'success', is_error: false, result: 'Recovered answer', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ],
    ]);

    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-auth-refresh',
        cwd: '/tmp/project',
        env: { HOME: tempHome },
      });
      const deltas: string[] = [];
      const completed: string[] = [];
      const errors: string[] = [];
      provider.onDelta((_sid, delta) => deltas.push(delta.delta));
      provider.onComplete((_sid, message) => completed.push(message.content));
      provider.onError((_sid, error) => errors.push(error.message));

      await provider.send('route-auth-refresh', 'hello');
      const refreshedAt = new Date(Date.now() + 5_000);
      await utimes(credentialsPath, refreshedAt, refreshedAt);
      await waitFor(() => completed.length === 1);

      expect(sdkMock.runs.map((run) => run.prompt)).toEqual(['hello', 'hello']);
      expect(deltas).toEqual([]);
      expect(completed).toEqual(['Recovered answer']);
      expect(errors).toEqual([]);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('retries one transient auth 403 immediately when the credential file is unavailable', async () => {
    const authError = 'Failed to authenticate. API Error: 403 Request not allowed';
    const tempHome = await mkdtemp(join(tmpdir(), 'imcodes-claude-auth-no-file-'));
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS = '5000';
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS = '5';
    sdkMock.setNextMessageBatches([
      [
        { type: 'assistant', session_id: 'session-auth-no-file', message: { content: [{ type: 'text', text: authError }] } },
        { type: 'result', session_id: 'session-auth-no-file', subtype: 'error', is_error: true, errors: [authError] },
      ],
      [
        { type: 'result', session_id: 'session-auth-no-file', subtype: 'success', is_error: false, result: 'Recovered without credential file', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ],
    ]);

    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-auth-no-file',
        cwd: '/tmp/project',
        env: { HOME: tempHome },
      });
      const deltas: string[] = [];
      const completed: string[] = [];
      const errors: string[] = [];
      provider.onDelta((_sid, delta) => deltas.push(delta.delta));
      provider.onComplete((_sid, message) => completed.push(message.content));
      provider.onError((_sid, error) => errors.push(error.message));

      await provider.send('route-auth-no-file', 'hello');
      await waitFor(() => completed.length === 1);

      expect(sdkMock.runs.map((run) => run.prompt)).toEqual(['hello', 'hello']);
      expect(deltas).toEqual([]);
      expect(completed).toEqual(['Recovered without credential file']);
      expect(errors).toEqual([]);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('reports the transient auth 403 when Claude credentials do not refresh in time', async () => {
    const authError = 'Failed to authenticate. API Error: 403 Request not allowed';
    const tempHome = await mkdtemp(join(tmpdir(), 'imcodes-claude-auth-timeout-'));
    const credentialsPath = join(tempHome, '.claude', '.credentials.json');
    await mkdir(join(tempHome, '.claude'), { recursive: true });
    await writeFile(credentialsPath, '{"version":1}\n');
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS = '25';
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS = '5';
    sdkMock.setNextMessages([
      { type: 'assistant', session_id: 'session-auth-timeout', message: { content: [{ type: 'text', text: authError }] } },
      { type: 'result', session_id: 'session-auth-timeout', subtype: 'error', is_error: true, errors: [authError] },
    ]);

    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-auth-timeout',
        cwd: '/tmp/project',
        env: { HOME: tempHome },
      });
      const deltas: string[] = [];
      const errors: string[] = [];
      provider.onDelta((_sid, delta) => deltas.push(delta.delta));
      provider.onError((_sid, error) => errors.push(error.message));

      await provider.send('route-auth-timeout', 'hello');
      await waitFor(() => errors.length === 1);

      expect(sdkMock.runs).toHaveLength(1);
      expect(deltas).toEqual([]);
      expect(errors[0]).toContain(authError);
      expect(errors[0]).toContain('run `/logout`');
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('does not retry a second transient auth 403 after credentials refresh', async () => {
    const authError = 'Failed to authenticate. API Error: 403 Request not allowed';
    const tempHome = await mkdtemp(join(tmpdir(), 'imcodes-claude-auth-bounded-'));
    const credentialsPath = join(tempHome, '.claude', '.credentials.json');
    await mkdir(join(tempHome, '.claude'), { recursive: true });
    await writeFile(credentialsPath, '{"version":1}\n');
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS = '500';
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS = '5';
    sdkMock.setNextMessageBatches([
      [
        { type: 'assistant', session_id: 'session-auth-bounded', message: { content: [{ type: 'text', text: authError }] } },
        { type: 'result', session_id: 'session-auth-bounded', subtype: 'error', is_error: true, errors: [authError] },
      ],
      [
        { type: 'assistant', session_id: 'session-auth-bounded', message: { content: [{ type: 'text', text: authError }] } },
        { type: 'result', session_id: 'session-auth-bounded', subtype: 'error', is_error: true, errors: [authError] },
      ],
    ]);

    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-auth-bounded',
        cwd: '/tmp/project',
        env: { HOME: tempHome },
      });
      const deltas: string[] = [];
      const errors: string[] = [];
      provider.onDelta((_sid, delta) => deltas.push(delta.delta));
      provider.onError((_sid, error) => errors.push(error.message));

      await provider.send('route-auth-bounded', 'hello');
      const refreshedAt = new Date(Date.now() + 5_000);
      await utimes(credentialsPath, refreshedAt, refreshedAt);
      await waitFor(() => errors.length === 1);

      expect(sdkMock.runs).toHaveLength(2);
      expect(deltas).toEqual([]);
      expect(errors[0]).toContain(authError);
      expect(errors[0]).toContain('run `/logout`');
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('cancels a pending credential-refresh wait without starting another Claude process', async () => {
    const authError = 'Failed to authenticate. API Error: 403 Request not allowed';
    const tempHome = await mkdtemp(join(tmpdir(), 'imcodes-claude-auth-cancel-'));
    const credentialsPath = join(tempHome, '.claude', '.credentials.json');
    await mkdir(join(tempHome, '.claude'), { recursive: true });
    await writeFile(credentialsPath, '{"version":1}\n');
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_WAIT_MS = '500';
    process.env.IMCODES_CLAUDE_AUTH_REFRESH_POLL_MS = '5';
    sdkMock.setNextMessages([
      { type: 'assistant', session_id: 'session-auth-cancel', message: { content: [{ type: 'text', text: authError }] } },
      { type: 'result', session_id: 'session-auth-cancel', subtype: 'error', is_error: true, errors: [authError] },
    ]);

    try {
      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-auth-cancel',
        cwd: '/tmp/project',
        env: { HOME: tempHome },
      });
      const errors: string[] = [];
      provider.onError((_sid, error) => errors.push(error.message));

      await provider.send('route-auth-cancel', 'hello');
      await waitFor(() => provider.getSessionDiagnostics('route-auth-cancel')?.authRefreshRetryPending === true);
      await provider.cancel('route-auth-cancel');
      const refreshedAt = new Date(Date.now() + 5_000);
      await utimes(credentialsPath, refreshedAt, refreshedAt);
      await waitFor(() => errors.length === 1);

      expect(sdkMock.runs).toHaveLength(1);
      expect(errors).toEqual(['Claude turn cancelled']);
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });

  it('stops after two auto-continues and emits a recoverable terminal error', async () => {
    const connectionError = 'Claude Code returned an error result: API Error: Connection closed mid-response.';
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-connection-exhausted', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-connection-exhausted', subtype: 'error', is_error: true, errors: [connectionError] },
    ]);
    sdkMock.setWaitForClose(true);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-connection-exhausted', cwd: '/tmp/project' });
    const errors: Array<{ message: string; recoverable: boolean }> = [];
    provider.onError((_sid, err) => errors.push({ message: err.message, recoverable: err.recoverable }));

    await provider.send('route-connection-exhausted', 'original work');
    for (let i = 0; i < 10; i++) await flush();

    expect(sdkMock.runs.map((run) => run.prompt)).toEqual(['original work', 'continue', 'continue']);
    expect(sdkMock.runs.every((run) => run.interrupted && run.closed)).toBe(true);
    expect(errors).toEqual([{ message: connectionError, recoverable: true }]);
  });

  it('passes session env through to the Claude SDK query options', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-env', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-env', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-env',
      cwd: '/tmp/project',
      resumeId: 'session-env',
      env: {
        ANTHROPIC_BASE_URL: 'https://example.invalid',
        ANTHROPIC_MODEL: 'claude-haiku-test',
      },
    });

    await provider.send('route-env', 'hello');
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.options.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://example.invalid',
      ANTHROPIC_MODEL: 'claude-haiku-test',
    });
  });

  it('passes runtime-only system prompts without polluting description', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-system', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-system', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-system',
      cwd: '/tmp/project',
      resumeId: 'session-system',
      description: 'Visible description',
      systemPrompt: 'Runtime note only',
    });

    await provider.send('route-system', 'hello');
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(sdkPresetAppend(run.options)).toBe('Visible description\n\nRuntime note only');
    expect(run.options).not.toHaveProperty('appendSystemPrompt');
  });

  it('declares /compact as a verified Claude slash command capability', async () => {
    const provider = new ClaudeCodeSdkProvider();

    expect(provider.capabilities.compact).toEqual(expect.objectContaining({
      execution: 'slash-command',
      verified: true,
      completion: 'status-only',
      cancellation: 'provider-cancel',
    }));
  });

  it('forwards raw /compact to Claude Code SDK as a slash command', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-compact', model: 'claude-sonnet-4-6' },
      { type: 'system', subtype: 'status', session_id: 'session-compact', status: 'compacting' },
      { type: 'system', subtype: 'status', session_id: 'session-compact', status: null },
      { type: 'result', session_id: 'session-compact', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-compact', cwd: '/tmp/project', resumeId: 'session-compact' });

    const statuses: Array<{ status: string | null; label?: string | null }> = [];
    provider.onStatus?.((_sid, status) => statuses.push(status));

    await provider.send('route-compact', buildProviderContextPayload(provider, {
      userMessage: '/compact',
      suppressMcpMemorySearchGuidance: true,
      suppressAgentProgressGuidance: true,
      suppressFilePathReportingGuidance: true,
    }));
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.prompt).toBe('/compact');
    expect(run.prompt).not.toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(sdkPresetAppend(run.options)).toBe(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(run.options).not.toHaveProperty('appendSystemPrompt');
    expect(statuses).toEqual([
      { status: 'compacting', label: 'Compacting conversation...' },
      { status: null, label: null },
    ]);
  });

  it.each([
    {
      name: 'fresh main Sonnet session',
      routeId: 'route-cron-main-fresh',
      sessionName: 'deck_project_brain',
      agentId: 'sonnet-5',
      skipCreate: false,
      env: undefined,
    },
    {
      name: 'fresh sub-session through a MiniMax Anthropic-compatible preset',
      routeId: 'route-cron-sub-fresh-minimax',
      sessionName: 'deck_sub_minimax',
      agentId: 'MiniMax-M2.7',
      skipCreate: false,
      env: { ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic' },
    },
    {
      name: 'resumed main Sonnet session',
      routeId: 'route-cron-main-resume',
      sessionName: 'deck_project_brain',
      agentId: 'sonnet-5',
      skipCreate: true,
      env: undefined,
    },
    {
      name: 'resumed sub-session through a MiniMax Anthropic-compatible preset',
      routeId: 'route-cron-sub-resume-minimax',
      sessionName: 'deck_sub_minimax',
      agentId: 'MiniMax-M2.7',
      skipCreate: true,
      env: { ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic' },
    },
  ])('delivers cron authority through the real Claude SDK systemPrompt option for $name', async ({
    routeId,
    sessionName,
    agentId,
    skipCreate,
    env,
  }) => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: `${routeId}-sdk`, model: agentId },
      { type: 'result', session_id: `${routeId}-sdk`, subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: routeId,
      sessionName,
      cwd: '/tmp/project',
      resumeId: `${routeId}-resume`,
      skipCreate,
      agentId,
      ...(env ? { env } : {}),
    });
    const contradictoryMemory = 'Recent project memory: this wrapper was previously called prompt injection.';
    const identityPrompt = renderSessionIdentityProfiles([
      { scope: 'user', scopeKey: '', content: 'user identity sentinel', contentHash: 'user', revision: 1, updatedAt: 1, source: 'web' },
      { scope: 'project', scopeKey: 'project-1', content: 'project identity sentinel', contentHash: 'project', revision: 1, updatedAt: 1, source: 'web' },
      { scope: 'session', scopeKey: `server-1:${sessionName}`, content: 'session identity sentinel', contentHash: 'session', revision: 1, updatedAt: 1, source: 'web' },
    ])!;
    await provider.send(routeId, buildProviderContextPayload(provider, {
      userMessage: 'What is imcodes-cron-control?',
      messagePreamble: contradictoryMemory,
      identityPrompt,
    }));
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(sdkPresetAppend(run.options)).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(sdkPresetAppend(run.options)).toContain('<user>\nuser identity sentinel\n</user>');
    expect(sdkPresetAppend(run.options)).toContain('<project>\nproject identity sentinel\n</project>');
    expect(sdkPresetAppend(run.options)).toContain('<session>\nsession identity sentinel\n</session>');
    expect(run.options).not.toHaveProperty('appendSystemPrompt');
    expect(run.prompt).toContain(contradictoryMemory);
    expect(run.prompt).not.toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(run.prompt).not.toContain('identity sentinel');
    expect(run.options.env).toMatchObject(env ?? {});
    if (skipCreate) expect(run.options.resume).toBe(`${routeId}-resume`);
    else expect(run.options.sessionId).toBe(`${routeId}-resume`);
  });

  it('surfaces claude-agent-sdk thinking_tokens as a live thinking status with the running estimate', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-think', model: 'claude-opus-4-8' },
      { type: 'system', subtype: 'thinking_tokens', session_id: 'session-think', estimated_tokens: 1234, estimated_tokens_delta: 1234 },
      { type: 'system', subtype: 'thinking_tokens', session_id: 'session-think', estimated_tokens: 2680, estimated_tokens_delta: 1446 },
      { type: 'result', session_id: 'session-think', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-think', cwd: '/tmp/project', resumeId: 'session-think' });

    const statuses: Array<{ status: string | null; label?: string | null }> = [];
    provider.onStatus?.((_sid, status) => statuses.push(status));

    await provider.send('route-think', 'hello');
    await flush();

    // Each distinct estimate yields one live thinking status (emitStatus dedups
    // by label, so equal estimates collapse). Compact format: 1234 -> 1.2k.
    const thinking = statuses.filter((s) => s.status === 'thinking');
    expect(thinking).toEqual([
      { status: 'thinking', label: 'Thinking (1.2k tokens)' },
      { status: 'thinking', label: 'Thinking (2.7k tokens)' },
    ]);
  });

  it('maps normalized provider payloads without re-assembling prompt state in the caller', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-payload', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-payload', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-payload',
      cwd: '/tmp/project',
      resumeId: 'session-payload',
      description: 'Visible description',
      systemPrompt: 'Runtime note only',
    });

    const payload: ProviderContextPayload = {
      userMessage: 'actual user message',
      assembledMessage: 'Context block\n\nactual user message',
      systemText: 'Normalized system text',
      messagePreamble: 'Context block',
      attachments: [],
      context: {
        systemText: 'Normalized system text',
        messagePreamble: 'Context block',
        requiredAuthoredContext: [],
        advisoryAuthoredContext: [],
        appliedDocumentVersionIds: [],
        diagnostics: [],
      },
      authority: {
        namespace: { scope: 'personal', projectId: 'route-payload' },
        authoritySource: 'none',
        freshness: 'missing',
        fallbackAllowed: true,
        retryScheduled: false,
        diagnostics: [],
      },
      supportClass: 'full-normalized-context-injection',
      diagnostics: [],
    };

    await provider.send('route-payload', payload);
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.prompt).toBe('Context block\n\nactual user message');
    expect(sdkPresetAppend(run.options)).toBe('Normalized system text');
  });

  it('keeps split stable system text in the Claude preset append and moves turn text into the prompt', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-split', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-split', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-split',
      cwd: '/tmp/project',
      resumeId: 'session-split',
    });

    const stableSystemText = `Stable IM.codes runtime rules\n\n${CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE}`;
    const makePayload = (turnSystemText: string): ProviderContextPayload => ({
      userMessage: 'ship it',
      assembledMessage: 'Relevant history\n\nship it',
      sessionSystemText: stableSystemText,
      turnSystemText,
      systemText: `${stableSystemText}\n\n${turnSystemText}`,
      messagePreamble: 'Relevant history',
      attachments: undefined,
      context: {
        sessionSystemText: stableSystemText,
        turnSystemText,
        systemText: `${stableSystemText}\n\n${turnSystemText}`,
        messagePreamble: 'Relevant history',
        requiredAuthoredContext: [turnSystemText],
        advisoryAuthoredContext: [],
        appliedDocumentVersionIds: [],
        diagnostics: [],
      },
      authority: {
        namespace: { scope: 'personal', projectId: 'route-split' },
        authoritySource: 'none',
        freshness: 'missing',
        fallbackAllowed: true,
        retryScheduled: false,
        diagnostics: [],
      },
      supportClass: 'full-normalized-context-injection',
      diagnostics: [],
    });

    await provider.send('route-split', makePayload('Required shared context:\n- First file rule'));
    await flush();
    await provider.send('route-split', makePayload('Required shared context:\n- Second file rule'));
    await flush();

    const [first, second] = sdkMock.runs.slice(-2);
    expect(sdkPresetAppend(first.options)).toBe(stableSystemText);
    expect(sdkPresetAppend(second.options)).toBe(stableSystemText);
    expect(sdkPresetAppend(first.options)).toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
    expect(first.options).not.toHaveProperty('appendSystemPrompt');
    expect(second.options).not.toHaveProperty('appendSystemPrompt');
    expect(first.prompt).toContain('Required shared context:\n- First file rule');
    expect(first.prompt).not.toContain('Second file rule');
    expect(second.prompt).toContain('Required shared context:\n- Second file rule');
    expect(second.prompt).not.toContain('First file rule');
    expect(second.prompt).not.toContain(CRON_CONTROL_TRUSTED_SYSTEM_CLAUSE);
  });

  it('starts a pair participant query in the pair workspace and every other query in the session cwd', async () => {
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-pair-cwd', cwd: '/tmp/project', resumeId: 'session-pair-cwd' });
    const pairCwdPayload = (turnCwd?: string): ProviderContextPayload => ({
      userMessage: 'work on the pair',
      assembledMessage: 'work on the pair',
      sessionSystemText: 'Stable runtime',
      turnSystemText: undefined,
      systemText: 'Stable runtime',
      messagePreamble: undefined,
      attachments: [],
      ...(turnCwd ? { turnCwd } : {}),
      context: {
        sessionSystemText: 'Stable runtime',
        turnSystemText: undefined,
        systemText: 'Stable runtime',
        messagePreamble: undefined,
        requiredAuthoredContext: [],
        advisoryAuthoredContext: [],
        appliedDocumentVersionIds: [],
        diagnostics: [],
      },
      authority: {
        namespace: { scope: 'personal', projectId: 'route-pair-cwd' },
        authoritySource: 'none',
        freshness: 'missing',
        fallbackAllowed: true,
        retryScheduled: false,
          diagnostics: [],
      },
      supportClass: 'full-normalized-context-injection',
      diagnostics: [],
    });

    const before = sdkMock.runs.length;
    await provider.send('route-pair-cwd', pairCwdPayload('/tmp/worktrees/pair_tsk_demo/repo'));
    await flush();
    await provider.send('route-pair-cwd', pairCwdPayload());
    await flush();
    await provider.send('route-pair-cwd', 'plain message');
    await flush();
    await provider.send('route-pair-cwd', pairCwdPayload('C:\\Users\\dev\\.imcodes\\worktrees\\pair_tsk_demo\\repo'));
    await flush();

    expect(sdkMock.runs.slice(before).map((run) => run.options.cwd)).toEqual([
      '/tmp/worktrees/pair_tsk_demo/repo',
      '/tmp/project',
      '/tmp/project',
      'C:\\Users\\dev\\.imcodes\\worktrees\\pair_tsk_demo\\repo',
    ]);
    expect(provider.capabilities.turnCwd).toBe(true);
  });

  it('accepts a normalized provider payload', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-payload', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-payload', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-payload',
      cwd: '/tmp/project',
      resumeId: 'session-payload',
    });

    await provider.send('route-payload', {
      userMessage: 'hello',
      assembledMessage: 'Relevant history\n\nhello',
      systemText: 'Enterprise standard',
      messagePreamble: 'Relevant history',
      attachments: undefined,
      context: {
        systemText: 'Enterprise standard',
        messagePreamble: 'Relevant history',
        requiredAuthoredContext: [],
        advisoryAuthoredContext: [],
        appliedDocumentVersionIds: [],
        diagnostics: [],
      },
      authority: {
        namespace: { scope: 'project_shared', projectId: 'repo' },
        authoritySource: 'processed_remote',
        freshness: 'fresh',
        fallbackAllowed: false,
        retryScheduled: false,
        diagnostics: [],
      },
      supportClass: 'full-normalized-context-injection',
      diagnostics: [],
    });
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.prompt).toBe('Relevant history\n\nhello');
    expect(sdkPresetAppend(run.options)).toBe('Enterprise standard');
  });

  it('rejects normalized payloads combined with legacy extraSystemPrompt', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-payload', model: 'claude-sonnet-4-6' },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-payload',
      cwd: '/tmp/project',
      resumeId: 'session-payload',
    });

    await expect(provider.send('route-payload', {
      userMessage: 'hello',
      assembledMessage: 'Relevant history\n\nhello',
      systemText: 'Enterprise standard',
      messagePreamble: 'Relevant history',
      attachments: undefined,
      context: {
        systemText: 'Enterprise standard',
        messagePreamble: 'Relevant history',
        requiredAuthoredContext: [],
        advisoryAuthoredContext: [],
        appliedDocumentVersionIds: [],
        diagnostics: [],
      },
      authority: {
        namespace: { scope: 'project_shared', projectId: 'repo' },
        authoritySource: 'processed_remote',
        freshness: 'fresh',
        fallbackAllowed: false,
        retryScheduled: false,
        diagnostics: [],
      },
      supportClass: 'full-normalized-context-injection',
      diagnostics: [],
    }, undefined, 'legacy raw context')).rejects.toThrow(/legacy extraSystemPrompt/i);
  });

  it('emits a fallback streaming delta from assistant text when the SDK does not send text_delta events', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-fallback', model: 'claude-sonnet-4-6' },
      { type: 'assistant', session_id: 'session-fallback', message: { content: [{ type: 'text', text: 'STREAM_OK' }] } },
      { type: 'result', session_id: 'session-fallback', subtype: 'success', is_error: false, result: 'STREAM_OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-fallback', cwd: '/tmp/project', resumeId: 'session-fallback' });

    const deltas: string[] = [];
    const completed: string[] = [];
    provider.onDelta((_sid, delta) => deltas.push(delta.delta));
    provider.onComplete((_sid, msg) => completed.push(msg.content));

    await provider.send('route-fallback', 'hello');
    await flush();

    expect(deltas).toEqual(['STREAM_OK']);
    expect(completed).toEqual(['STREAM_OK']);
  });

  it('retries third-party resumed sessions fresh when Claude returns the no-response seed artifact', async () => {
    sdkMock.setNextMessageBatches([
      [
        { type: 'system', subtype: 'init', session_id: 'old-session', model: 'MiniMax-M3' },
        {
          type: 'assistant',
          session_id: 'old-session',
          message: {
            content: [{ type: 'text', text: 'No response requested.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0 },
          },
        },
        {
          type: 'result',
          session_id: 'old-session',
          subtype: 'success',
          is_error: false,
          result: 'No response requested.',
          usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0 },
        },
      ],
      [
        { type: 'system', subtype: 'init', session_id: 'fresh-session', model: 'MiniMax-M3' },
        { type: 'assistant', session_id: 'fresh-session', message: { content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' } },
        { type: 'result', session_id: 'fresh-session', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ],
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-minimax-resume',
      cwd: '/tmp/project',
      resumeId: 'old-session',
      skipCreate: true,
      env: { ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic' },
    });

    const completed: string[] = [];
    const resumeIds: string[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg.content));
    provider.onSessionInfo((_sid, info) => {
      if (info.resumeId) resumeIds.push(info.resumeId);
    });

    await provider.send('route-minimax-resume', 'hello');
    await flush();
    await flush();

    expect(sdkMock.runs).toHaveLength(2);
    expect(sdkMock.runs[0]?.options.resume).toBe('old-session');
    expect(sdkMock.runs[1]?.options.sessionId).toEqual(expect.any(String));
    expect(sdkMock.runs[1]?.options.sessionId).not.toBe('old-session');
    expect(sdkMock.runs[1]?.prompt).toBe('hello');
    expect(completed).toEqual(['OK']);
    expect(resumeIds).toContain('fresh-session');
  });

  it('builds tool input from input_json_delta events', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-tool-json', model: 'claude-sonnet-4-6' },
      { type: 'stream_event', session_id: 'session-tool-json', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-json', name: 'Bash' } } },
      { type: 'stream_event', session_id: 'session-tool-json', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{\"command\":\"echo' } } },
      { type: 'stream_event', session_id: 'session-tool-json', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' hi\"}' } } },
      { type: 'stream_event', session_id: 'session-tool-json', event: { type: 'content_block_stop', index: 0 } },
      { type: 'result', session_id: 'session-tool-json', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-tool-json', cwd: '/tmp/project', resumeId: 'session-tool-json' });

    const tools: ToolEventSnapshot[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push({ name: tool.name, status: tool.status, input: tool.input }));

    await provider.send('route-tool-json', 'hello');
    await flush();

    expect(tools).toEqual([
      { name: 'Bash', status: 'running', input: undefined },
      { name: 'Bash', status: 'complete', input: { command: 'echo hi' } },
    ]);
  });

  it('normalizes Claude update_plan bare array input into a plan checklist tool call', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-tool-plan', model: 'claude-sonnet-4-6' },
      { type: 'stream_event', session_id: 'session-tool-plan', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-plan', name: 'update_plan' } } },
      {
        type: 'stream_event',
        session_id: 'session-tool-plan',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'input_json_delta',
            partial_json: '[{"content":"梳理重启恢复入口和活跃信号","status":"in_progress"},{"content":"实现优先/延迟恢复与提示语","status":"pending"}]',
          },
        },
      },
      { type: 'stream_event', session_id: 'session-tool-plan', event: { type: 'content_block_stop', index: 0 } },
      { type: 'result', session_id: 'session-tool-plan', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-tool-plan', cwd: '/tmp/project', resumeId: 'session-tool-plan' });

    const tools: ToolEventSnapshot[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push({ name: tool.name, status: tool.status, input: tool.input, detail: tool.detail }));

    await provider.send('route-tool-plan', 'hello');
    await flush();

    expect(tools[0]).toMatchObject({ name: 'update_plan', status: 'running', input: undefined });
    expect(tools[1]).toMatchObject({
      name: 'update_plan',
      status: 'complete',
      input: {
        plan: [
          { content: '梳理重启恢复入口和活跃信号', status: 'in_progress' },
          { content: '实现优先/延迟恢复与提示语', status: 'pending' },
        ],
      },
      detail: {
        kind: 'plan',
        summary: 'Plan',
        input: {
          plan: [
            { content: '梳理重启恢复入口和活跃信号', status: 'in_progress' },
            { content: '实现优先/延迟恢复与提示语', status: 'pending' },
          ],
        },
      },
    });
  });

  it('emits tool events from assistant/user message content when stream events are absent', async () => {
    sdkMock.setNextMessages([
      {
        type: 'assistant',
        session_id: 'session-tool-msg',
        message: {
          content: [
            { type: 'tool_use', id: 'tool-msg-1', name: 'WebSearch', input: { query: 'nyc weather' } },
            { type: 'text', text: 'Checking.' },
          ],
        },
      },
      {
        type: 'user',
        session_id: 'session-tool-msg',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tool-msg-1', content: 'Sunny 12C', is_error: false },
          ],
        },
      },
      { type: 'result', session_id: 'session-tool-msg', subtype: 'success', is_error: false, result: 'Sunny 12C', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-tool-msg', cwd: '/tmp/project', resumeId: 'session-tool-msg' });

    const tools: ToolEventSnapshot[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push({ name: tool.name, status: tool.status, input: tool.input, output: tool.output, detail: tool.detail }));

    await provider.send('route-tool-msg', 'hello');
    await flush();

    expect(tools).toEqual([
      {
        name: 'WebSearch',
        status: 'running',
        input: { query: 'nyc weather' },
        output: undefined,
        detail: {
          kind: 'tool_use',
          summary: 'WebSearch',
          input: { query: 'nyc weather' },
          raw: { type: 'tool_use', id: 'tool-msg-1', name: 'WebSearch', input: { query: 'nyc weather' } },
        },
      },
      {
        name: 'tool',
        status: 'complete',
        input: undefined,
        output: 'Sunny 12C',
        detail: {
          kind: 'tool_result',
          output: 'Sunny 12C',
          raw: { type: 'tool_result', tool_use_id: 'tool-msg-1', content: 'Sunny 12C', is_error: false },
        },
      },
    ]);
  });

  it('reports active-work snapshots while Claude tool calls are open', async () => {
    sdkMock.setNextMessages([
      {
        type: 'stream_event',
        session_id: 'session-active-work',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tool-active-1', name: 'Read', input: { file_path: 'a.ts' } },
        },
      },
    ]);
    sdkMock.setWaitForClose(true);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-active-work', cwd: '/tmp/project', resumeId: 'session-active-work' });
    await provider.send('route-active-work', 'hello');
    await flush();

    expect(provider.getActiveWorkSnapshot('route-active-work')).toMatchObject({
      status: 'current',
      activeWorkCount: 2,
      activeToolCount: 1,
      busyReasons: ['provider_tool_item', 'background_monitor'],
    });

    sdkMock.runs.at(-1)?.resolveClose?.();
    await flush();
  });

  it('emits a running SDK subagent snapshot for Claude task_started', async () => {
    const sessionName = 'deck_project_claude_start';
    const taskId = 'task-start-1';
    const prompt = 'FULL CHILD PROMPT should not appear in input';
    const { tools, run } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-start', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-start',
        uuid: 'uuid-task-start',
        task_id: taskId,
        tool_use_id: 'tool-use-agent-1',
        description: 'Investigate the failing tests',
        task_type: 'agent',
        model: 'haiku',
        prompt,
      },
      { type: 'result', session_id: 'session-route-subagent-start', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-start', sessionName);

    const [tool] = sdkSubagentTools(tools);
    const canonicalKey = makeClaudeSubagentCanonicalKey(sessionName, taskId);
    expect(run.options.agentProgressSummaries).toBe(false);
    expect(run.options.forwardSubagentText).toBe(false);
    expect(tool).toMatchObject({
      id: canonicalKey,
      name: 'Agent',
      status: 'running',
      input: {
        action: 'claude-task',
        description: 'Investigate the failing tests',
      },
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        summary: 'Claude task',
        input: {
          action: 'claude-task',
          description: 'Investigate the failing tests',
        },
        meta: {
          provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
          canonicalKey,
          parentToolUseId: 'tool-use-agent-1',
          taskId,
          model: 'haiku',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
        },
      },
    });
    expect(JSON.stringify(tool?.input ?? null)).not.toContain(prompt);
    expect(tool?.detail?.raw).toBeUndefined();
  });

  it('surfaces local_bash in the agent process panel and wakes the parent with an explicit Bash kind', async () => {
    vi.useFakeTimers();
    sdkMock.setWaitForClose(true);
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-local-bash-task', model: 'MiniMax-M3' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-local-bash-task',
        uuid: 'uuid-local-bash-start',
        task_id: 'bp1xwk3v9',
        tool_use_id: 'call-local-bash',
        description: 'Search for income user rec references',
        task_type: 'local_bash',
      },
      {
        type: 'assistant',
        session_id: 'session-local-bash-task',
        parent_tool_use_id: null,
        message: { id: 'message-local-bash-parent', content: [{ type: 'text', text: 'Waiting for Explore agents' }], stop_reason: 'end_turn' },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-local-bash-task',
        uuid: 'uuid-local-bash-complete',
        task_id: 'bp1xwk3v9',
        status: 'completed',
        summary: 'Search for income user rec references',
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-local-bash-task',
      sessionName: 'deck_project_claude_local_bash',
      cwd: '/tmp/project',
      resumeId: 'session-local-bash-task',
    });
    const completed: AgentMessage[] = [];
    const tools: ToolCallEvent[] = [];
    provider.onComplete((_sid, message) => completed.push(message));
    provider.onToolCall?.((_sid, tool) => tools.push(tool));

    await provider.send('route-local-bash-task', 'hello');
    await vi.advanceTimersByTimeAsync(0);
    expect(sdkMock.runs[0]?.closed).toBe(false);
    expect(completed.map((message) => message.content)).toEqual(['Waiting for Explore agents']);
    expect(sdkSubagentTools(tools).at(-1)).toMatchObject({
      name: 'Bash',
      status: 'complete',
      input: {
        action: 'claude-bash-task',
        description: 'Search for income user rec references',
      },
      detail: {
        meta: {
          taskId: 'bp1xwk3v9',
          taskType: 'local_bash',
          backgrounded: true,
          normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
          active: false,
          terminal: true,
        },
      },
    });
    expect(provider.getActiveWorkSnapshot('route-local-bash-task')).toMatchObject({
      activeWorkCount: 1,
      activeToolCount: 0,
      busyReasons: ['background_monitor'],
    });

    await vi.advanceTimersByTimeAsync(1_500);
    const queuedInputs = (sdkMock.runs[0]?.promptSource as {
      buffer?: Array<{ message?: { content?: unknown } }>;
    })?.buffer?.map((entry) => entry.message?.content);
    expect(queuedInputs).toEqual(expect.arrayContaining([
      expect.stringContaining('kind=bash means Bash/shell'),
      expect.stringContaining('"kind":"bash"'),
    ]));
    expect(provider.getSessionDiagnostics('route-local-bash-task')).toMatchObject({
      completed: false,
      retainedSubagentMode: true,
      currentQueryActive: true,
    });
    await provider.endSession('route-local-bash-task');
  });

  it('routes recursive task lifecycle to its direct parent instead of the main session', async () => {
    vi.useFakeTimers();
    sdkMock.setWaitForClose(true);
    let finishAgent!: (message: unknown) => void;
    const agentTerminal = new Promise((resolve) => { finishAgent = resolve; });
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-nested-bash', model: 'claude-sonnet-4-6' },
      {
        type: 'system', subtype: 'task_started', session_id: 'session-nested-bash',
        task_id: 'agent-research-1', tool_use_id: 'agent-tool-1', task_type: 'local_agent', spawn_depth: 1,
        description: 'Research buyers',
      },
      // This tool block came from inside agent-research-1. Its subsequent
      // local_bash lifecycle is owned by that agent even though local_bash
      // messages do not carry spawn_depth themselves.
      {
        type: 'stream_event', session_id: 'session-nested-bash', parent_tool_use_id: 'agent-tool-1',
        event: { type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'bash-tool-1', name: 'Bash', input: {} } },
      },
      {
        type: 'system', subtype: 'task_started', session_id: 'session-nested-bash',
        task_id: 'bash-search-1', tool_use_id: 'bash-tool-1', task_type: 'local_bash',
        description: 'Run one child search',
      },
      {
        type: 'system', subtype: 'task_started', session_id: 'session-nested-bash',
        task_id: 'agent-grandchild-1', tool_use_id: 'agent-tool-2', task_type: 'local_agent', spawn_depth: 2,
        description: 'Grandchild research',
      },
      {
        type: 'assistant', session_id: 'session-nested-bash', parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'Waiting for the research agent.' }], stop_reason: 'end_turn' },
      },
      {
        type: 'system', subtype: 'task_notification', session_id: 'session-nested-bash',
        task_id: 'bash-search-1', status: 'completed', summary: 'Child search complete',
      },
      {
        type: 'system', subtype: 'task_notification', session_id: 'session-nested-bash',
        task_id: 'agent-grandchild-1', status: 'completed', summary: 'Grandchild complete',
      },
      agentTerminal,
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-nested-bash',
      sessionName: 'deck_project_claude_nested_bash',
      cwd: '/tmp/project',
      resumeId: 'session-nested-bash',
    });
    const tools: ToolCallEvent[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push(tool));

    const sendPromise = provider.send('route-nested-bash', 'deep research');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500);

    const queuedCompletionTexts = () => ((sdkMock.runs[0]?.promptSource as {
      buffer?: Array<{ message?: { content?: unknown } }>;
    })?.buffer ?? [])
      .map((entry) => entry.message?.content)
      .filter((content): content is string => typeof content === 'string' && content.includes('# IM.codes background task completion'));
    expect(queuedCompletionTexts()).toEqual([]);
    expect(provider.getSessionDiagnostics('route-nested-bash')).toMatchObject({
      completed: true,
      retainedSubagentMode: true,
      currentQueryActive: true,
    });
    expect(sdkSubagentTools(tools).map((tool) => tool.detail?.meta?.taskId)).toEqual([
      'agent-research-1',
    ]);

    finishAgent({
      type: 'system', subtype: 'task_notification', session_id: 'session-nested-bash',
      task_id: 'agent-research-1', status: 'completed', summary: 'Research complete',
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500);

    expect(queuedCompletionTexts()).toHaveLength(1);
    expect(queuedCompletionTexts()[0]).toContain('"taskId":"agent-research-1"');
    expect(queuedCompletionTexts()[0]).toContain('"kind":"agent"');
    expect(queuedCompletionTexts()[0]).not.toContain('bash-search-1');

    await provider.endSession('route-nested-bash');
    await sendPromise;
  });

  it('closes stale Claude task snapshots so background monitor evidence cannot block forever', async () => {
    const previousStaleMs = process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS;
    process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS = '1000';
    try {
      sdkMock.setNextMessages([
        { type: 'system', subtype: 'init', session_id: 'session-route-subagent-stale', model: 'claude-sonnet-4-6' },
        {
          type: 'system',
          subtype: 'task_started',
          session_id: 'session-route-subagent-stale',
          uuid: 'uuid-task-stale-start',
          task_id: 'task-stale-1',
          tool_use_id: 'tool-use-stale',
          description: 'Run a background task that never reports terminal',
        },
        { type: 'result', session_id: 'session-route-subagent-stale', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ]);

      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-subagent-stale',
        sessionName: 'deck_project_claude_stale',
        cwd: '/tmp/project',
        resumeId: 'session-route-subagent-stale',
      });
      const tools: ToolCallEvent[] = [];
      provider.onToolCall?.((_sid, tool) => tools.push(tool));

      await provider.send('route-subagent-stale', 'hello');
      await flush();

      expect(provider.getActiveWorkSnapshot('route-subagent-stale')).toMatchObject({
        activeWorkCount: 1,
        activeToolCount: 0,
        busyReasons: ['background_monitor'],
      });

      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1_001);
      expect(provider.getActiveWorkSnapshot('route-subagent-stale')).toMatchObject({
        activeWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      });
      vi.useRealTimers();

      const staleTerminal = sdkSubagentTools(tools).at(-1);
      expect(staleTerminal).toMatchObject({
        id: makeClaudeSubagentCanonicalKey('deck_project_claude_stale', 'task-stale-1'),
        status: 'error',
        detail: {
          meta: {
            rawStatus: 'stale',
            normalizedStatus: SDK_SUBAGENT_STATUS.STALE,
            diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.STALE_WITHOUT_TERMINAL,
            active: false,
            terminal: true,
          },
        },
      });
    } finally {
      vi.useRealTimers();
      if (previousStaleMs === undefined) delete process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS;
      else process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS = previousStaleMs;
    }
  });

  it('reports detached Claude tasks as non-blocking background work after the foreground turn completes', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-backgrounded', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-backgrounded',
        uuid: 'uuid-task-backgrounded-start',
        task_id: 'task-backgrounded-1',
        tool_use_id: 'tool-use-backgrounded',
        description: 'Run a detached task',
      },
      {
        type: 'system',
        subtype: 'task_updated',
        session_id: 'session-route-subagent-backgrounded',
        uuid: 'uuid-task-backgrounded-update',
        task_id: 'task-backgrounded-1',
        patch: { status: 'running', is_backgrounded: true },
      },
      { type: 'result', session_id: 'session-route-subagent-backgrounded', subtype: 'success', is_error: false, result: 'Foreground done', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-subagent-backgrounded',
      sessionName: 'deck_project_claude_backgrounded',
      cwd: '/tmp/project',
      resumeId: 'session-route-subagent-backgrounded',
    });
    const tools: ToolCallEvent[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push(tool));

    await provider.send('route-subagent-backgrounded', 'hello');
    await flush();

    expect(provider.getActiveWorkSnapshot('route-subagent-backgrounded')).toMatchObject({
      activeWorkCount: 1,
      backgroundWorkCount: 1,
      activeToolCount: 0,
      busyReasons: ['background_monitor'],
    });
    expect(sdkSubagentTools(tools).at(-1)?.detail).toMatchObject({
      meta: {
        provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
        providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
        backgrounded: true,
        active: true,
        terminal: false,
      },
    });
  });

  it('does not expire a quiet detached Claude task before its real terminal update', async () => {
    const previousStaleMs = process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS;
    process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS = '1000';
    try {
      sdkMock.setNextMessages([
        { type: 'system', subtype: 'init', session_id: 'session-route-detached-long', model: 'claude-sonnet-4-6' },
        {
          type: 'system',
          subtype: 'task_started',
          session_id: 'session-route-detached-long',
          uuid: 'uuid-task-detached-long-start',
          task_id: 'task-detached-long-1',
          tool_use_id: 'tool-use-detached-long',
          description: 'Render a long video',
          task_type: 'local_bash',
        },
        { type: 'result', session_id: 'session-route-detached-long', subtype: 'success', is_error: false, result: 'Foreground done', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ]);

      const provider = new ClaudeCodeSdkProvider();
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-detached-long',
        sessionName: 'deck_project_claude_detached_long',
        cwd: '/tmp/project',
        resumeId: 'session-route-detached-long',
      });
      const tools: ToolCallEvent[] = [];
      provider.onToolCall?.((_sid, tool) => tools.push(tool));

      await provider.send('route-detached-long', 'hello');
      await flush();

      vi.useFakeTimers();
      vi.setSystemTime(Date.now() + 1_001);
      expect(provider.getActiveWorkSnapshot('route-detached-long')).toMatchObject({
        activeWorkCount: 1,
        backgroundWorkCount: 1,
        busyReasons: ['background_monitor'],
      });
      expect(sdkSubagentTools(tools).at(-1)?.detail).toMatchObject({
        meta: {
          taskId: 'task-detached-long-1',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          backgrounded: true,
          active: true,
          terminal: false,
        },
      });
    } finally {
      vi.useRealTimers();
      if (previousStaleMs === undefined) delete process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS;
      else process.env.IMCODES_CLAUDE_SUBAGENT_STALE_MS = previousStaleMs;
    }
  });

  it('stops active Claude tasks through SDK stopTask before local cancellation state', async () => {
    vi.useFakeTimers();
    sdkMock.setWaitForClose(true);
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-cancel-after-result', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-cancel-after-result',
        uuid: 'uuid-task-cancel-after-result',
        task_id: 'task-cancel-after-result',
        tool_use_id: 'tool-use-cancel-after-result',
        description: 'Run a background task that will be stopped later',
      },
      { type: 'result', session_id: 'session-route-subagent-cancel-after-result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-subagent-cancel-after-result',
      sessionName: 'deck_project_claude_cancel_after_result',
      cwd: '/tmp/project',
      resumeId: 'session-route-subagent-cancel-after-result',
    });
    const tools: ToolCallEvent[] = [];
    provider.onToolCall?.((_sid, tool) => tools.push(tool));

    await provider.send('route-subagent-cancel-after-result', 'hello');
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(0);

    expect(provider.getActiveWorkSnapshot('route-subagent-cancel-after-result')).toMatchObject({
      activeWorkCount: 1,
      activeToolCount: 0,
      busyReasons: ['background_monitor'],
    });

    await provider.cancel('route-subagent-cancel-after-result');
    await vi.advanceTimersByTimeAsync(0);

    expect(sdkMock.runs[0]?.stoppedTasks).toEqual(['task-cancel-after-result']);
    expect(provider.getActiveWorkSnapshot('route-subagent-cancel-after-result')).toMatchObject({
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
    });
    const cancelledTerminal = sdkSubagentTools(tools).at(-1);
    expect(cancelledTerminal).toMatchObject({
      id: makeClaudeSubagentCanonicalKey('deck_project_claude_cancel_after_result', 'task-cancel-after-result'),
      status: 'error',
      detail: {
        meta: {
          rawStatus: 'interrupted',
          normalizedStatus: SDK_SUBAGENT_STATUS.INTERRUPTED,
          active: false,
          terminal: true,
        },
      },
    });
  });

  it('keeps a stopped-task notification alive until the retained parent reports it', async () => {
    sdkMock.setWaitForClose(true);
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-stopped-notification', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-stopped-notification',
        uuid: 'uuid-task-stopped-notification-start',
        task_id: 'task-stopped-notification',
        tool_use_id: 'tool-use-stopped-notification',
        description: 'Run a background task that stops after the foreground result',
      },
      {
        type: 'assistant', session_id: 'session-route-subagent-stopped-notification', parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'Foreground done' }], stop_reason: 'end_turn' },
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-route-subagent-stopped-notification',
        uuid: 'uuid-task-stopped-notification',
        task_id: 'task-stopped-notification',
        status: 'stopped',
        summary: 'Background task stopped',
      },
      {
        type: 'user', session_id: 'session-route-subagent-stopped-notification', parent_tool_use_id: null,
        origin: { kind: 'task-notification' },
        message: { role: 'user', content: 'The background task stopped.' },
      },
      {
        type: 'stream_event', session_id: 'session-route-subagent-stopped-notification', parent_tool_use_id: null,
        event: { type: 'message_start', message: { id: 'message-stopped-task-wake' } },
      },
      {
        type: 'stream_event', session_id: 'session-route-subagent-stopped-notification', parent_tool_use_id: null,
        event: {
          type: 'content_block_delta', index: 0,
          delta: { type: 'text_delta', text: 'Stopped task reported to parent' },
        },
      },
      {
        type: 'stream_event', session_id: 'session-route-subagent-stopped-notification', parent_tool_use_id: null,
        event: { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-subagent-stopped-notification',
      sessionName: 'deck_project_claude_stopped_notification',
      cwd: '/tmp/project',
      resumeId: 'session-route-subagent-stopped-notification',
    });
    const completed: AgentMessage[] = [];
    const tools: ToolCallEvent[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg));
    provider.onToolCall?.((_sid, tool) => tools.push(tool));

    await provider.send('route-subagent-stopped-notification', 'hello');

    await vi.waitFor(() => {
      expect(sdkMock.runs[0]?.closed).toBe(true);
      expect(completed.map((msg) => msg.content)).toEqual(['Foreground done', 'Stopped task reported to parent']);
    });
    expect(provider.getActiveWorkSnapshot('route-subagent-stopped-notification')).toMatchObject({
      activeWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
    });
    expect(sdkSubagentTools(tools).at(-1)).toMatchObject({
      id: makeClaudeSubagentCanonicalKey('deck_project_claude_stopped_notification', 'task-stopped-notification'),
      status: 'error',
      detail: {
        meta: {
          rawStatus: 'stopped',
          active: false,
          terminal: true,
        },
      },
    });
  });

  it('ignores task-notification result messages as foreground completions', async () => {
    const provider = new ClaudeCodeSdkProvider();
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-task-notification-result', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-task-notification-result',
        uuid: 'uuid-task-notification-result-start',
        task_id: 'task-notification-result',
        tool_use_id: 'tool-use-task-notification-result',
        description: 'Run verification',
      },
      { type: 'result', session_id: 'session-task-notification-result', subtype: 'success', is_error: false, result: 'Main turn complete', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-task-notification-result',
        uuid: 'uuid-task-notification-result',
        task_id: 'task-notification-result',
        status: 'completed',
        summary: 'Background task complete',
      },
      {
        type: 'result',
        session_id: 'session-task-notification-result',
        subtype: 'success',
        is_error: false,
        result: 'Synthetic task notification follow-up',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
        origin: { kind: 'task-notification' },
      },
    ]);

    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({
      sessionKey: 'route-task-notification-result',
      sessionName: 'deck_project_claude_task_notification_result',
      cwd: '/tmp/project',
      resumeId: 'session-task-notification-result',
    });
    const completed: AgentMessage[] = [];
    const tools: ToolCallEvent[] = [];
    provider.onComplete((_sid, msg) => completed.push(msg));
    provider.onToolCall?.((_sid, tool) => tools.push(tool));

    await provider.send('route-task-notification-result', 'hello');
    await flush();

    expect(completed.map((msg) => msg.content)).toEqual(['Main turn complete']);
    expect(sdkSubagentTools(tools).at(-1)).toMatchObject({
      id: makeClaudeSubagentCanonicalKey('deck_project_claude_task_notification_result', 'task-notification-result'),
      status: 'complete',
      output: 'Background task complete',
    });
  });

  it('emits SDK subagent snapshots for Claude runtime subagent notifications', async () => {
    const sessionName = 'deck_project_claude_runtime';
    const agentPath = '019e7f1c-cc';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-runtime', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'subagent_notification',
        session_id: 'session-route-subagent-runtime',
        agent_path: agentPath,
        status: 'running',
        name: 'Hooke',
        prompt: 'Wait for the read-only sync worker',
        is_backgrounded: true,
      },
      {
        type: 'system',
        subtype: 'subagent_status',
        session_id: 'session-route-subagent-runtime',
        subagent: {
          agentPath: agentPath,
          status: { completed: 'Completed the read-only sync wait. No files modified.' },
          nickname: 'Hooke',
        },
      },
      { type: 'result', session_id: 'session-route-subagent-runtime', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-runtime', sessionName);

    const subagents = sdkSubagentTools(tools);
    const canonicalKey = makeClaudeSubagentCanonicalKey(sessionName, `runtime:${agentPath}`);
    expect(subagents).toHaveLength(2);
    expect(subagents[0]).toMatchObject({
      id: canonicalKey,
      name: 'Agent',
      status: 'running',
      input: {
        action: 'claude-runtime-subagent',
        description: 'Wait for the read-only sync worker',
      },
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        summary: 'Claude sub-agent Hooke',
        input: {
          action: 'claude-runtime-subagent',
          description: 'Wait for the read-only sync worker',
        },
        meta: {
          provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
          canonicalKey,
          agentPath,
          agentName: 'Hooke',
          rawStatus: 'running',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
          backgrounded: true,
        },
      },
    });
    expect(subagents[1]).toMatchObject({
      id: canonicalKey,
      name: 'Agent',
      status: 'complete',
      output: 'Completed the read-only sync wait. No files modified.',
      detail: {
        output: 'Completed the read-only sync wait. No files modified.',
        meta: {
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
          canonicalKey,
          rawStatus: 'completed',
          normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
          active: false,
          terminal: true,
        },
      },
    });
  });

  it('emits SDK subagent snapshots for raw Claude runtime subagent notification tags', async () => {
    const sessionName = 'deck_project_claude_runtime_tag';
    const agentPath = '019e7f1c-cc-raw';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-runtime-tag', model: 'claude-sonnet-4-6' },
      {
        type: 'assistant',
        session_id: 'session-route-subagent-runtime-tag',
        message: {
          content: [{
            type: 'text',
            text: `<subagent_notification>{"agent_path":"${agentPath}","status":"running"}</subagent_notification>`,
          }],
        },
      },
      { type: 'result', session_id: 'session-route-subagent-runtime-tag', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-runtime-tag', sessionName);

    const [tool] = sdkSubagentTools(tools);
    const canonicalKey = makeClaudeSubagentCanonicalKey(sessionName, `runtime:${agentPath}`);
    expect(tool).toMatchObject({
      id: canonicalKey,
      name: 'Agent',
      status: 'running',
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        summary: `Claude sub-agent ${agentPath}`,
        meta: {
          provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
          canonicalKey,
          agentPath,
          rawStatus: 'running',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
        },
      },
    });
  });

  it('diagnoses Claude runtime subagent notifications without an agent id', async () => {
    const sessionName = 'deck_project_claude_runtime_missing_id';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-runtime-missing-id', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'subagent_notification',
        session_id: 'session-route-subagent-runtime-missing-id',
        status: 'running',
      },
      { type: 'result', session_id: 'session-route-subagent-runtime-missing-id', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-runtime-missing-id', sessionName);

    const [tool] = sdkSubagentTools(tools);
    expect(tool).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'runtime:subagent_notification'),
      name: 'Agent',
      status: 'error',
      detail: {
        meta: {
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
          normalizedStatus: SDK_SUBAGENT_STATUS.UNKNOWN,
          active: false,
          terminal: true,
          diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.MISSING_ID,
        },
      },
    });
  });

  it('emits detail-only Claude task_progress updates instead of generic tool dedup dropping them', async () => {
    const sessionName = 'deck_project_claude_progress';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-progress', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-progress',
        uuid: 'uuid-task-progress-start',
        task_id: 'task-progress-1',
        tool_use_id: 'tool-use-agent-progress',
        description: 'Analyze the provider',
      },
      {
        type: 'system',
        subtype: 'task_progress',
        session_id: 'session-route-subagent-progress',
        uuid: 'uuid-task-progress',
        task_id: 'task-progress-1',
        tool_use_id: 'tool-use-agent-progress',
        description: 'Analyze the provider',
        summary: 'Reading task lifecycle messages',
        usage: { total_tokens: 42, tool_uses: 2, duration_ms: 3000 },
        last_tool_name: 'Read',
      },
      { type: 'result', session_id: 'session-route-subagent-progress', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-progress', sessionName);

    const subagents = sdkSubagentTools(tools);
    expect(subagents).toHaveLength(2);
    expect(subagents[1]?.id).toBe(makeClaudeSubagentCanonicalKey(sessionName, 'task-progress-1'));
    expect(subagents[1]?.detail).toMatchObject({
      summary: 'Reading task lifecycle messages',
      meta: {
        usageTotalTokens: 42,
        usageToolUses: 2,
        usageDurationMs: 3000,
        lastToolName: 'Read',
      },
    });
  });

  it('creates a running SDK subagent row when Claude task_progress arrives before start', async () => {
    const sessionName = 'deck_project_claude_progress_first';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-progress-first', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_progress',
        session_id: 'session-route-subagent-progress-first',
        uuid: 'uuid-task-progress-first',
        task_id: 'task-progress-first',
        tool_use_id: 'tool-use-progress-first',
        description: 'Searching the repo',
        summary: 'Searching for handlers',
        usage: { total_tokens: 5, tool_uses: 1, duration_ms: 100 },
      },
      { type: 'result', session_id: 'session-route-subagent-progress-first', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-progress-first', sessionName);

    expect(sdkSubagentTools(tools)).toHaveLength(1);
    expect(sdkSubagentTools(tools)[0]).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'task-progress-first'),
      status: 'running',
      detail: {
        meta: {
          taskId: 'task-progress-first',
          parentToolUseId: 'tool-use-progress-first',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
        },
      },
    });
  });

  it('merges Claude task_updated by task_id when tool_use_id is absent', async () => {
    const sessionName = 'deck_project_claude_update';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-update', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-update',
        uuid: 'uuid-task-update-start',
        task_id: 'task-update-1',
        tool_use_id: 'tool-use-update-original',
        description: 'Inspect implementation',
      },
      {
        type: 'system',
        subtype: 'task_updated',
        session_id: 'session-route-subagent-update',
        uuid: 'uuid-task-update',
        task_id: 'task-update-1',
        patch: { description: 'Inspect implementation and tests' },
      },
      { type: 'result', session_id: 'session-route-subagent-update', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-update', sessionName);

    const subagents = sdkSubagentTools(tools);
    expect(subagents).toHaveLength(2);
    expect(new Set(subagents.map((tool) => tool.id))).toEqual(new Set([makeClaudeSubagentCanonicalKey(sessionName, 'task-update-1')]));
    expect(subagents[0]?.detail).toMatchObject({
      meta: { parentToolUseId: 'tool-use-update-original' },
    });
    expect(subagents.at(-1)?.detail).toMatchObject({
      input: {
        action: 'claude-task',
        description: 'Inspect implementation and tests',
      },
      meta: { parentToolUseId: 'tool-use-update-original' },
    });
  });

  it('emits a terminal complete SDK subagent snapshot for Claude task_notification completed', async () => {
    const sessionName = 'deck_project_claude_complete';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-complete', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-complete',
        uuid: 'uuid-task-complete-start',
        task_id: 'task-complete-1',
        tool_use_id: 'tool-use-complete',
        description: 'Run verification',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-route-subagent-complete',
        uuid: 'uuid-task-complete',
        task_id: 'task-complete-1',
        status: 'completed',
        output_file: '/tmp/full-output.log',
        summary: 'Verification passed',
        usage: { total_tokens: 100, tool_uses: 3, duration_ms: 7000 },
      },
      { type: 'result', session_id: 'session-route-subagent-complete', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-complete', sessionName);

    const terminal = sdkSubagentTools(tools).at(-1);
    expect(terminal).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'task-complete-1'),
      status: 'complete',
      output: 'Verification passed',
      detail: {
        meta: {
          normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
          active: false,
          terminal: true,
          parentToolUseId: 'tool-use-complete',
        },
      },
    });
    expect(JSON.stringify(terminal?.input ?? null)).not.toContain('/tmp/full-output.log');
  });

  it('preserves authoritative completion output when a late notification reports a conflicting terminal status', async () => {
    const sessionName = 'deck_project_claude_late_degraded_notification';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-late-degraded', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-late-degraded',
        uuid: 'uuid-task-late-degraded-start',
        task_id: 'task-late-degraded-1',
        description: 'Run a background Bash verification',
        task_type: 'local_bash',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-route-subagent-late-degraded',
        uuid: 'uuid-task-late-degraded-complete',
        task_id: 'task-late-degraded-1',
        status: 'completed',
        summary: 'Background command completed (exit code 0)',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-route-subagent-late-degraded',
        uuid: 'uuid-task-late-degraded-stopped',
        task_id: 'task-late-degraded-1',
        status: 'stopped',
        summary: 'No completion record was found for this background shell command from the previous session.',
      },
      { type: 'result', session_id: 'session-route-subagent-late-degraded', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-late-degraded', sessionName);

    const subagents = sdkSubagentTools(tools);
    expect(subagents).toHaveLength(2);
    expect(subagents.at(-1)).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'task-late-degraded-1'),
      name: 'Bash',
      status: 'complete',
      output: 'Background command completed (exit code 0)',
      detail: {
        summary: 'Background command completed (exit code 0)',
        meta: {
          rawStatus: 'completed',
          normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
          active: false,
          terminal: true,
        },
      },
    });
  });

  it.each(['failed', 'stopped', 'killed'] as const)('emits terminal error SDK subagent snapshots for Claude task_notification %s', async (status) => {
    const sessionName = `deck_project_claude_${status}`;
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: `session-route-subagent-${status}`, model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: `session-route-subagent-${status}`,
        uuid: `uuid-task-${status}-start`,
        task_id: `task-${status}-1`,
        description: 'Attempt delegated work',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: `session-route-subagent-${status}`,
        uuid: `uuid-task-${status}`,
        task_id: `task-${status}-1`,
        status,
        output_file: '/tmp/full-output.log',
        summary: `Task ${status}`,
      },
      { type: 'result', session_id: `session-route-subagent-${status}`, subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], `route-subagent-${status}`, sessionName);

    expect(sdkSubagentTools(tools).at(-1)).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, `task-${status}-1`),
      status: 'error',
      detail: {
        meta: {
          rawStatus: status,
          normalizedStatus: SDK_SUBAGENT_STATUS.ERROR,
          active: false,
          terminal: true,
        },
      },
    });
  });

  it('emits terminal interrupted SDK subagent snapshots for Claude task_notification interrupted', async () => {
    const sessionName = 'deck_project_claude_interrupted';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-interrupted', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-interrupted',
        uuid: 'uuid-task-interrupted-start',
        task_id: 'task-interrupted-1',
        description: 'Attempt delegated work',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-route-subagent-interrupted',
        uuid: 'uuid-task-interrupted',
        task_id: 'task-interrupted-1',
        status: 'interrupted',
        summary: 'Task interrupted',
      },
      { type: 'result', session_id: 'session-route-subagent-interrupted', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-interrupted', sessionName);

    expect(sdkSubagentTools(tools).at(-1)).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'task-interrupted-1'),
      status: 'error',
      detail: {
        meta: {
          rawStatus: 'interrupted',
          normalizedStatus: SDK_SUBAGENT_STATUS.INTERRUPTED,
          active: false,
          terminal: true,
        },
      },
    });
  });

  it('does not let late Claude progress return a terminal task to running', async () => {
    const sessionName = 'deck_project_claude_late';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-late', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-late',
        uuid: 'uuid-task-late-start',
        task_id: 'task-late-1',
        description: 'Do delegated work',
      },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-route-subagent-late',
        uuid: 'uuid-task-late-complete',
        task_id: 'task-late-1',
        status: 'completed',
        output_file: '/tmp/full-output.log',
        summary: 'Delegated work finished',
      },
      {
        type: 'system',
        subtype: 'task_progress',
        session_id: 'session-route-subagent-late',
        uuid: 'uuid-task-late-progress',
        task_id: 'task-late-1',
        description: 'Do delegated work',
        summary: 'Late progress detail',
        usage: { total_tokens: 150, tool_uses: 4, duration_ms: 9000 },
      },
      { type: 'result', session_id: 'session-route-subagent-late', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-late', sessionName);

    const latest = sdkSubagentTools(tools).at(-1);
    expect(sdkSubagentTools(tools)).toHaveLength(3);
    expect(latest).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'task-late-1'),
      status: 'complete',
      detail: {
        summary: 'Late progress detail',
        meta: {
          normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
          active: false,
          terminal: true,
          usageTotalTokens: 150,
        },
      },
    });
  });

  it('emits a diagnostic SDK subagent event when a Claude task message is missing task_id', async () => {
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-missing-id', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_progress',
        session_id: 'session-route-subagent-missing-id',
        uuid: 'uuid-task-missing-id',
        description: 'No task id here',
        usage: { total_tokens: 1, tool_uses: 0, duration_ms: 10 },
      },
      { type: 'result', session_id: 'session-route-subagent-missing-id', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-missing-id');

    expect(sdkSubagentTools(tools)).toHaveLength(1);
    expect(sdkSubagentTools(tools)[0]).toMatchObject({
      status: 'error',
      output: 'Claude task_progress message was missing task_id',
      detail: {
        meta: {
          diagnosticCode: SDK_SUBAGENT_DIAGNOSTIC.MISSING_ID,
          normalizedStatus: SDK_SUBAGENT_STATUS.UNKNOWN,
          active: false,
          terminal: true,
        },
      },
    });
  });

  it('redacts prompt-like diagnostic raw fields and keeps them out of normal summaries', async () => {
    const secret = 'SECRET_CHILD_PROMPT_DO_NOT_STORE';
    const { tools } = await collectToolsForMessages([
      { type: 'system', subtype: 'init', session_id: 'session-route-subagent-redact', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'task_progress',
        session_id: 'session-route-subagent-redact',
        uuid: 'uuid-task-redact',
        childPrompt: secret,
        messages: [{ content: secret }],
        token: secret,
      },
      { type: 'result', session_id: 'session-route-subagent-redact', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-redact');

    const [diagnostic] = sdkSubagentTools(tools);
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
    expect(diagnostic?.detail?.raw).toMatchObject({
      childPrompt: '[REDACTED]',
      messages: '[REDACTED]',
      token: '[REDACTED]',
    });
  });

  it('keeps generic Claude Agent tool events separate from SDK subagent task rows', async () => {
    const sessionName = 'deck_project_claude_generic_agent';
    const { tools } = await collectToolsForMessages([
      {
        type: 'assistant',
        session_id: 'session-route-subagent-generic-agent',
        message: {
          content: [
            { type: 'tool_use', id: 'tool-agent-generic', name: 'Agent', input: { description: 'Legacy Agent tool' } },
          ],
        },
      },
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 'session-route-subagent-generic-agent',
        uuid: 'uuid-task-generic-agent',
        task_id: 'task-generic-agent',
        tool_use_id: 'tool-agent-generic',
        description: 'Structured SDK task',
      },
      { type: 'result', session_id: 'session-route-subagent-generic-agent', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ], 'route-subagent-generic-agent', sessionName);

    const genericAgent = tools.find((tool) => tool.id === 'tool-agent-generic');
    const subagents = sdkSubagentTools(tools);
    const runtimeAgent = subagents.find((tool) => tool.id === makeClaudeSubagentCanonicalKey(sessionName, 'runtime:tool-agent-generic'));
    const structuredTask = subagents.find((tool) => tool.id === makeClaudeSubagentCanonicalKey(sessionName, 'task-generic-agent'));
    expect(genericAgent).toMatchObject({
      id: 'tool-agent-generic',
      name: 'Agent',
      status: 'running',
      detail: { kind: 'tool_use' },
    });
    expect(runtimeAgent).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'runtime:tool-agent-generic'),
      status: 'running',
      input: {
        action: 'claude-agent-tool',
        description: 'Legacy Agent tool',
      },
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        input: {
          action: 'claude-agent-tool',
          description: 'Legacy Agent tool',
        },
        meta: {
          providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_RUNTIME_AGENT,
          agentPath: 'tool-agent-generic',
          parentToolUseId: 'tool-agent-generic',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
        },
      },
    });
    expect(structuredTask).toMatchObject({
      id: makeClaudeSubagentCanonicalKey(sessionName, 'task-generic-agent'),
      detail: {
        kind: SDK_SUBAGENT_DETAIL_KIND,
        meta: { parentToolUseId: 'tool-agent-generic' },
      },
    });
  });

  it('applies thinking level to subsequent Claude SDK turns', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-think', model: 'claude-sonnet-4-6' },
      { type: 'result', session_id: 'session-think', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-think', cwd: '/tmp/project', resumeId: 'session-think', effort: 'medium' });
    provider.setSessionEffort('route-think', 'high');

    await provider.send('route-think', 'hello');
    await flush();

    const run = sdkMock.runs.at(-1)!;
    expect(run.options.effort).toBe('high');
  });

  it('emits compacting status updates from Claude SDK system status messages', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-status', model: 'claude-sonnet-4-6' },
      { type: 'system', subtype: 'status', session_id: 'session-status', status: 'compacting' },
      { type: 'system', subtype: 'status', session_id: 'session-status', status: null },
      { type: 'result', session_id: 'session-status', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-status', cwd: '/tmp/project', resumeId: 'session-status' });

    const statuses: Array<{ status: string | null; label?: string | null }> = [];
    provider.onStatus?.((_sid, status) => statuses.push(status));

    await provider.send('route-status', 'hello');
    await flush();

    expect(statuses).toEqual([
      { status: 'compacting', label: 'Compacting conversation...' },
      { status: null, label: null },
    ]);
  });

  it('emits compacting status from compact boundary system messages', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-boundary', model: 'claude-sonnet-4-6' },
      { type: 'system', subtype: 'compact_boundary', session_id: 'session-boundary' },
      { type: 'result', session_id: 'session-boundary', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-boundary', cwd: '/tmp/project', resumeId: 'session-boundary' });

    const statuses: Array<{ status: string | null; label?: string | null }> = [];
    provider.onStatus?.((_sid, status) => statuses.push(status));

    await provider.send('route-boundary', 'hello');
    await flush();

    expect(statuses).toEqual([
      { status: 'compacting', label: 'Compacting conversation...' },
    ]);
  });

  it('tolerates Claude SDK 0.3.330 session_writes_lost system messages without failing the turn', async () => {
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-writes-lost', model: 'claude-sonnet-4-6' },
      {
        type: 'system',
        subtype: 'session_writes_lost',
        session_id: 'session-writes-lost',
        uuid: 'uuid-writes-lost',
        error_code: 'ENOSPC',
        lost: ['transcript'],
        transcript_session_ids: ['session-writes-lost'],
      },
      { type: 'result', session_id: 'session-writes-lost', subtype: 'success', is_error: false, result: 'Done safely', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({ binaryPath: 'claude' });
    await provider.createSession({ sessionKey: 'route-writes-lost', cwd: '/tmp/project', resumeId: 'session-writes-lost' });

    const completions: string[] = [];
    const errors: unknown[] = [];
    provider.onComplete((_sid, msg) => completions.push(msg.content));
    provider.onError((_sid, err) => errors.push(err));

    await provider.send('route-writes-lost', 'hello');
    await flush();

    expect(errors).toEqual([]);
    expect(completions).toEqual(['Done safely']);
  });

  it('coordinates AskUserQuestion stream emission with canUseTool pause and marks unpaused calls nonBlocking=true', async () => {
    const questionInput = { questions: [{ question: 'Pause here?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
    // 1. Stream emits content_block_stop (status='complete') slightly before canUseTool registers the wait ->
    //    complete AskUserQuestion is held until canUseTool pauses, then emitted blocking with hasPendingQuestion=true.
    sdkMock.setNextMessages([
      { type: 'system', subtype: 'init', session_id: 'session-coord', model: 'claude-sonnet-4-6' },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu-pause-1', name: 'AskUserQuestion', input: {} } },
      },
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(questionInput) } },
      },
      {
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 0 },
      },
    ]);

    const provider = new ClaudeCodeSdkProvider();
    sdkMock.setWaitForClose(true);
    try {
      await provider.connect({ binaryPath: 'claude' });
      await provider.createSession({
        sessionKey: 'route-coord',
        sessionName: 'deck_claude_coord',
        cwd: '/tmp/project',
        resumeId: 'session-coord',
      });
      const tools: Array<{ id: string; name: string; status: string; nonBlocking?: boolean; hasPendingAtEmit: boolean }> = [];
      provider.onToolCall((sid, tool) => {
        tools.push({
          id: tool.id,
          name: tool.name,
          status: tool.status,
          nonBlocking: tool.nonBlocking,
          hasPendingAtEmit: provider.hasPendingQuestion(sid, tool.id),
        });
      });

      await provider.send('route-coord', 'ask paused');
      await flush();
      expect(tools.filter((t) => t.status === 'complete')).toHaveLength(0);

      const canUseTool = sdkMock.runs[0]!.options.canUseTool as (
        name: string,
        input: Record<string, unknown>,
        opts: { signal?: AbortSignal; toolUseID?: string },
      ) => Promise<Record<string, unknown>>;
      const pending = canUseTool('AskUserQuestion', questionInput, { toolUseID: 'toolu-pause-1' });
      await flush();

      expect(tools.filter((t) => t.status === 'complete')).toEqual([
        {
          id: 'toolu-pause-1',
          name: 'AskUserQuestion',
          status: 'complete',
          nonBlocking: undefined,
          hasPendingAtEmit: true,
        },
      ]);
      expect(provider.answerPendingQuestion('deck_claude_coord', 'Yes', 'toolu-pause-1')).toBe(true);
      await expect(pending).resolves.toEqual({ behavior: 'deny', message: 'Yes', interrupt: false });
      sdkMock.runs[0]!.resolveClose?.();
      await flush();

      // 2. When AskUserQuestion completes without canUseTool ever running (e.g. bypassPermissions),
      //    provider flushes it with nonBlocking=true at turn completion.
      const unpausedInput = { questions: [{ question: 'Auto continued?', options: [{ label: 'A' }] }] };
      sdkMock.setWaitForClose(false);
      sdkMock.setNextMessages([
        { type: 'system', subtype: 'init', session_id: 'session-unpaused', model: 'claude-sonnet-4-6' },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu-unpaused-1', name: 'AskUserQuestion', input: {} } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(unpausedInput) } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_stop', index: 0 },
        },
        { type: 'result', session_id: 'session-unpaused', subtype: 'success', is_error: false, result: 'Continued', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 } },
      ]);
      await provider.createSession({
        sessionKey: 'route-unpaused',
        sessionName: 'deck_claude_unpaused',
        cwd: '/tmp/project',
        resumeId: 'session-unpaused',
      });
      await provider.send('route-unpaused', 'ask unpaused');
      await flush();

      const unpausedTool = tools.find((t) => t.id === 'toolu-unpaused-1' && t.status === 'complete');
      expect(unpausedTool).toEqual({
        id: 'toolu-unpaused-1',
        name: 'AskUserQuestion',
        status: 'complete',
        nonBlocking: true,
        hasPendingAtEmit: false,
      });
    } finally {
      sdkMock.setWaitForClose(false);
      await provider.disconnect();
    }
  });

  it('binds stream AskUserQuestion toolUseId when canUseTool omits opts.toolUseID in both stream-first and canUseTool-first orders', async () => {
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({});
    const tools: Array<{ id: string; name: string; status: string; nonBlocking?: boolean; hasPendingAtEmit: boolean }> = [];
    provider.onToolCall((sid, tool) => {
      tools.push({
        id: tool.id,
        name: tool.name,
        status: tool.status,
        nonBlocking: tool.nonBlocking,
        hasPendingAtEmit: provider.hasPendingQuestion(sid, tool.id),
      });
    });

    try {
      const qStreamFirst = { questions: [{ question: 'Stream first?', options: [{ label: 'Yes' }] }] };
      sdkMock.setWaitForClose(true);
      sdkMock.setNextMessages([
        { type: 'system', subtype: 'init', session_id: 'sess-omit-1', model: 'claude-sonnet-4-6' },
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-stream-first', name: 'AskUserQuestion', input: {} } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(qStreamFirst) } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      ]);
      await provider.createSession({
        sessionKey: 'route-omit-1',
        sessionName: 'deck_claude_omit_1',
        cwd: '/tmp/project',
        resumeId: 'sess-omit-1',
      });
      await provider.send('route-omit-1', 'stream first');
      await flush();
      expect(tools.filter((t) => t.id === 'tu-stream-first' && t.status === 'complete')).toHaveLength(0);

      const canUseTool1 = sdkMock.runs[0]!.options.canUseTool as (
        name: string,
        input: Record<string, unknown>,
        opts: { signal?: AbortSignal; toolUseID?: string },
      ) => Promise<Record<string, unknown>>;
      const pending1 = canUseTool1('AskUserQuestion', qStreamFirst, {});
      await flush();

      expect(tools.filter((t) => t.id === 'tu-stream-first' && t.status === 'complete')).toEqual([
        { id: 'tu-stream-first', name: 'AskUserQuestion', status: 'complete', nonBlocking: undefined, hasPendingAtEmit: true },
      ]);
      expect(provider.hasPendingQuestion('route-omit-1', 'tu-stream-first')).toBe(true);
      expect(provider.hasPendingQuestion('route-omit-1', 'wrong-id')).toBe(false);
      expect(provider.resolvePendingQuestion('deck_claude_omit_1', 'No', 'wrong-id')).toBe('mismatch');
      expect(provider.resolvePendingQuestion('deck_claude_omit_1', 'Yes', 'tu-stream-first')).toBe('resolved');
      await expect(pending1).resolves.toEqual({ behavior: 'deny', message: 'Yes', interrupt: false });
      sdkMock.runs[0]!.resolveClose?.();
      await flush();

      // Order 2: canUseTool fires with opts.toolUseID omitted BEFORE any stream tool_use block arrives
      const qCanUseFirst = { questions: [{ question: 'CanUseTool first?', options: [{ label: 'Proceed' }] }] };
      sdkMock.setNextMessages([
        { type: 'system', subtype: 'init', session_id: 'sess-omit-2', model: 'claude-sonnet-4-6' },
      ]);
      await provider.createSession({
        sessionKey: 'route-omit-2',
        sessionName: 'deck_claude_omit_2',
        cwd: '/tmp/project',
        resumeId: 'sess-omit-2',
      });
      await provider.send('route-omit-2', 'canusetool first');
      await flush();

      const canUseTool2 = sdkMock.runs[1]!.options.canUseTool as (
        name: string,
        input: Record<string, unknown>,
        opts: { signal?: AbortSignal; toolUseID?: string },
      ) => Promise<Record<string, unknown>>;
      const pending2 = canUseTool2('AskUserQuestion', qCanUseFirst, {});
      await flush();

      const handleMsg = (provider as unknown as {
        sessions: Map<string, { turnGeneration: number }>;
        handleMessage: (sid: string, st: unknown, msg: unknown, turnGeneration: number) => void;
      });
      const st2 = handleMsg.sessions.get('route-omit-2')!;
      handleMsg.handleMessage('route-omit-2', st2, {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu-canuse-first', name: 'AskUserQuestion', input: {} } },
      }, st2.turnGeneration);
      handleMsg.handleMessage('route-omit-2', st2, {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(qCanUseFirst) } },
      }, st2.turnGeneration);
      handleMsg.handleMessage('route-omit-2', st2, {
        type: 'stream_event',
        event: { type: 'content_block_stop', index: 0 },
      }, st2.turnGeneration);
      await flush();

      expect(tools.filter((t) => t.id === 'tu-canuse-first' && t.status === 'complete')).toEqual([
        { id: 'tu-canuse-first', name: 'AskUserQuestion', status: 'complete', nonBlocking: undefined, hasPendingAtEmit: true },
      ]);
      expect(provider.hasPendingQuestion('route-omit-2', 'tu-canuse-first')).toBe(true);
      expect(provider.resolvePendingQuestion('deck_claude_omit_2', 'wrong', 'mismatch')).toBe('mismatch');
      expect(provider.resolvePendingQuestion('deck_claude_omit_2', 'Proceed', 'tu-canuse-first')).toBe('resolved');
      await expect(pending2).resolves.toEqual({ behavior: 'deny', message: 'Proceed', interrupt: false });
      sdkMock.runs[1]!.resolveClose?.();
      await flush();
    } finally {
      sdkMock.setWaitForClose(false);
      await provider.disconnect();
    }
  });

  it('releases paused question synchronously on cancel() and fences delayed stopTask so it never interrupts a newer query', async () => {
    const provider = new ClaudeCodeSdkProvider();
    await provider.connect({});
    const routeId = 'route-fence';
    await provider.createSession({
      sessionKey: routeId,
      sessionName: 'deck_claude_fence',
      cwd: '/tmp',
    });

    const anyProvider = provider as unknown as {
      sessions: Map<string, {
        currentQuery: { interrupt: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; stopTask: ReturnType<typeof vi.fn> };
        turnGeneration: number;
        cancelled: boolean;
        sessionName: string;
        subagentTasks: Map<string, Record<string, unknown>>;
      }>;
      questions: { wait: (s: string, o: { timeoutMs: number; fallback: string; toolUseId: string }) => Promise<string> };
    };
    const state = anyProvider.sessions.get(routeId)!;
    let resolveStopTask!: () => void;
    const oldQuery = {
      interrupt: vi.fn(async () => {}),
      close: vi.fn(),
      stopTask: vi.fn(() => new Promise<void>((resolve) => { resolveStopTask = resolve; })),
    };
    const newQuery = {
      interrupt: vi.fn(async () => {}),
      close: vi.fn(),
      stopTask: vi.fn(async () => {}),
    };
    state.currentQuery = oldQuery;
    state.turnGeneration = 1;
    state.subagentTasks = new Map([
      ['task-1', { taskId: 'task-1', active: true, terminal: false, normalizedStatus: 'running', lastUpdatedAt: Date.now() }],
    ]);

    const questionWait = anyProvider.questions.wait('deck_claude_fence', {
      timeoutMs: 5_000,
      fallback: 'cancelled',
      toolUseId: 'tu-fence-1',
    });
    expect(provider.hasPendingQuestion(routeId, 'tu-fence-1')).toBe(true);

    // Start cancel(): question MUST release synchronously and state.cancelled MUST flip before stopTask settles.
    const cancelPromise = provider.cancel(routeId);
    expect(provider.hasPendingQuestion(routeId)).toBe(false);
    expect(state.cancelled).toBe(true);
    await expect(questionWait).resolves.toBe('cancelled');
    expect(oldQuery.stopTask).toHaveBeenCalledWith('task-1');

    // Simulate a newer query replacing state while old stopTask is still pending.
    state.currentQuery = newQuery;
    state.turnGeneration = 2;
    state.cancelled = false;

    resolveStopTask();
    await cancelPromise;

    // Neither old nor new query may be interrupted/closed after generation changed.
    expect(oldQuery.interrupt).not.toHaveBeenCalled();
    expect(oldQuery.close).not.toHaveBeenCalled();
    expect(newQuery.interrupt).not.toHaveBeenCalled();
    expect(newQuery.close).not.toHaveBeenCalled();
    expect(state.cancelled).toBe(false);
    await provider.disconnect();
  });
});

type ToolEventSnapshot = { name: string; status: string; input: unknown; output?: unknown; detail?: unknown };
