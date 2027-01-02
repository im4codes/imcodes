import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';
import { TRANSPORT_QUEUE_COMMANDS } from '../../shared/transport-queue-types.js';
import { SHARE_BROWSER_COMMANDS } from '../../shared/tab-sharing.js';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { MEMORY_MCP_ENV_KEYS } from '../../shared/memory-mcp-env.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../shared/memory-mcp-server-name.js';
import {
  IMCODES_MEMORY_MCP_LAUNCH_ARGS,
  IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
} from '../../src/agent/providers/getDefaultMcpServers.js';
import { writeProcessedProjection } from '../../src/store/context-store.js';
import { timelineStore } from '../../src/daemon/timeline-store.js';
import { getLocalSessionIdentityProfile, putLocalSessionIdentityProfile, removeLocalSessionIdentityProfileQuiet } from '../../src/daemon/session-identity-local-store.js';
import { identityPromptHash } from '../../src/util/identity-prompt-hash.js';

const SESSION_CC = `deck_ccsdk_${Math.random().toString(36).slice(2, 8)}_brain`;
const SESSION_CX = `deck_cxsdk_${Math.random().toString(36).slice(2, 8)}_brain`;

const flushAsync = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => process.nextTick(resolve));
};

async function waitForCondition(check: () => boolean, timeoutMs = 3000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

/** Text the real Claude Agent SDK serializes as appendSystemPrompt at initialize. */
function claudePresetAppend(options: Record<string, unknown> | undefined): string {
  const systemPrompt = options?.systemPrompt;
  if (!systemPrompt || typeof systemPrompt !== 'object' || Array.isArray(systemPrompt)) return '';
  const candidate = systemPrompt as Record<string, unknown>;
  return candidate.type === 'preset'
    && candidate.preset === 'claude_code'
    && typeof candidate.append === 'string'
    ? candidate.append
    : '';
}

const mocks = vi.hoisted(() => {
  const store = new Map<string, Record<string, any>>();
  const emitted: Array<{ session: string; type: string; payload: Record<string, any>; opts?: Record<string, any> }> = [];
  const claudeCalls: Array<{ prompt: unknown; options: Record<string, unknown> }> = [];
  const codexCalls: Array<{ mode: 'start' | 'resume'; id: string | null; input: string; options: Record<string, unknown> }> = [];
  return { store, emitted, claudeCalls, codexCalls,
    protocolCalls: [] as Array<{ method: string; params?: Record<string, any> }>,
    holdClaudeQuery: false,
    holdClaudeForStop: false,
    claudeInputs: [] as Array<Record<string, any>>,
    claudeAppendCount: 2,
    releaseClaudeQuery: undefined as (() => void) | undefined,
    claudeInterrupts: 0,
    holdCodexTurn: false,
    acceptCodexTurn: undefined as (() => void) | undefined,
    finishCodexTurn: undefined as (() => void) | undefined,
    refuseSteer: false,
    refuseSteerText: undefined as string | undefined,
    holdSteerText: undefined as string | undefined,
    holdSteer: false,
    releaseSteer: undefined as (() => void) | undefined,
  };
});

const presetRouteMocks = vi.hoisted(() => ({
  qwen: vi.fn(async (_preset: string) => ({
    env: {
      ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
      ANTHROPIC_API_KEY: 'test-qwen-key',
      ANTHROPIC_MODEL: 'MiniMax-M3',
      OPENAI_BASE_URL: 'https://api.minimax.io/anthropic',
      OPENAI_API_KEY: 'test-qwen-key',
    },
    settings: {
      security: { auth: { selectedType: 'anthropic' } },
      model: { name: 'MiniMax-M3' },
    },
    model: 'MiniMax-M3',
    availableModels: ['MiniMax-M3'],
  })),
  dsh: vi.fn(async (_preset: string, model?: string) => ({
    env: { ANTHROPIC_MODEL: model ?? 'MiniMax-M3' },
    llm: {
      provider: 'minimax', model: model ?? 'MiniMax-M3',
      baseUrl: 'https://api.minimax.io/anthropic', apiKey: 'test-dsh-key',
    },
    model: model ?? 'MiniMax-M3',
  })),
  pi: vi.fn(async (_preset: string, model?: string) => ({
    env: { ANTHROPIC_MODEL: model ?? 'MiniMax-M3' },
    piLlm: {
      provider: 'minimax', model: model ?? 'MiniMax-M3',
      baseUrl: 'https://api.minimax.io/anthropic', apiKey: 'test-pi-key',
    },
    model: model ?? 'MiniMax-M3',
  })),
}));

const PRESET_ENV = {
  ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
  ANTHROPIC_AUTH_TOKEN: 'test-token',
  ANTHROPIC_API_KEY: 'test-token',
  ANTHROPIC_MODEL: 'MiniMax-M2.7',
  ANTHROPIC_SMALL_FAST_MODEL: 'MiniMax-M2.7',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'MiniMax-M2.7',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'MiniMax-M2.7',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'MiniMax-M2.7',
  IMCODES_CONTEXT_WINDOW: '200000',
};

const presetEnvForModel = (model: string) => ({
  ...PRESET_ENV,
  ANTHROPIC_MODEL: model,
  ANTHROPIC_SMALL_FAST_MODEL: model,
  ANTHROPIC_DEFAULT_SONNET_MODEL: model,
  ANTHROPIC_DEFAULT_OPUS_MODEL: model,
  ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
});

function expectMemoryMcpEnv(
  serverConfig: unknown,
  expected: { sessionName: string; projectName: string },
): void {
  const server = (serverConfig as Record<string, any> | undefined)?.[IMCODES_MEMORY_MCP_SERVER_NAME];
  expect(server).toMatchObject({
    command: IMCODES_MEMORY_MCP_LAUNCH_COMMAND,
    args: [...IMCODES_MEMORY_MCP_LAUNCH_ARGS],
  });
  expect(server?.env).toMatchObject({
    [MEMORY_MCP_ENV_KEYS.SESSION_NAME]: expected.sessionName,
    [MEMORY_MCP_ENV_KEYS.PROJECT_NAME]: expected.projectName,
  });
  expect(JSON.stringify(server?.env ?? {})).not.toContain('IMCODES_SERVER_TOKEN');
}

vi.mock('../../src/daemon/cc-presets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/daemon/cc-presets.js')>()),
  loadPresets: vi.fn(async () => []),
  loadPresetsWithVersion: vi.fn(async () => ({ presets: [], version: 'test-presets-v1' })),
  savePresets: vi.fn(async () => {}),
  savePresetsVersioned: vi.fn(async () => {}),
  getPreset: vi.fn(async (name: string) => (
    name.trim().toLowerCase() === 'minimax'
      ? {
          name: 'minimax',
          env: PRESET_ENV,
          contextWindow: 200000,
          availableModels: [{ id: 'MiniMax-M2.7' }, { id: 'MiniMax-M3' }],
        }
      : undefined
  )),
  resolvePresetEnv: vi.fn(async (name: string, _sessionId?: string, modelOverride?: string) => (
    name.trim().toLowerCase() === 'minimax'
      ? presetEnvForModel(modelOverride ?? 'MiniMax-M2.7')
      : {}
  )),
  getPresetTransportOverrides: vi.fn(async (name: string, modelOverride?: string) => (
    name.trim().toLowerCase() === 'minimax'
      ? {
          model: modelOverride ?? 'MiniMax-M2.7',
          systemPrompt: `Authoritative runtime model: ${modelOverride ?? 'MiniMax-M2.7'}.`,
          contextWindow: 200000,
        }
      : {}
  )),
  getPresetAvailableModelIds: vi.fn((preset: { env?: Record<string, string>; defaultModel?: string; availableModels?: Array<{ id: string }> }) => [
    preset.env?.ANTHROPIC_MODEL,
    preset.defaultModel,
    ...(preset.availableModels ?? []).map((model) => model.id),
  ].filter((model): model is string => typeof model === 'string' && model.length > 0)),
  getCachedPresetContextWindow: vi.fn((name: string) => (
    name.trim().toLowerCase() === 'minimax' ? 200000 : undefined
  )),
  getPresetInitMessage: vi.fn(() => 'preset-init'),
  getQwenPresetTransportConfig: presetRouteMocks.qwen,
  getDshPresetTransportConfig: presetRouteMocks.dsh,
  getPiPresetTransportConfig: presetRouteMocks.pi,
  getPresetEffectiveModel: vi.fn((preset: { defaultModel?: string; env?: Record<string, string> }) => (
    preset.env?.ANTHROPIC_MODEL ?? preset.defaultModel ?? preset.env?.OPENAI_MODEL
  )),
  selectPresetModel: vi.fn((preset: { defaultModel?: string; env?: Record<string, string>; availableModels?: Array<{ id: string }> }, requested?: string) => (
    requested?.trim() || preset.env?.ANTHROPIC_MODEL || preset.defaultModel || preset.env?.OPENAI_MODEL || preset.availableModels?.[0]?.id
  )),
  syncSessionContextWindow: vi.fn(),
  invalidateCache: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const { EventEmitter } = await import('node:events');
  const { PassThrough, Writable } = await import('node:stream');
  const spawn = vi.fn(() => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const lines = chunk.toString().split('\n').filter(Boolean);
        for (const line of lines) {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, any> };
          if (msg.method === 'initialize' && typeof msg.id === 'number') {
            stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'test' } }) + '\n');
          }
          if (msg.method === 'thread/start' && typeof msg.id === 'number') {
            mocks.codexCalls.push({ mode: 'start', id: null, input: '', options: msg.params ?? {} });
            stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-codex-e2e' } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'thread-codex-e2e' } } }) + '\n');
          }
          if (msg.method === 'thread/resume' && typeof msg.id === 'number') {
            const threadId = String(msg.params?.threadId ?? 'thread-codex-e2e');
            mocks.codexCalls.push({ mode: 'resume', id: threadId, input: '', options: msg.params ?? {} });
            stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: threadId } } }) + '\n');
          }
          if (msg.method) mocks.protocolCalls.push({ method: msg.method, params: msg.params });
          if (msg.method === 'turn/steer' && typeof msg.id === 'number') {
            const inputText = msg.params?.input?.[0]?.text;
            const refused = mocks.refuseSteer || inputText === mocks.refuseSteerText;
            const respond = () => stdout.write(JSON.stringify(refused
              ? { id: msg.id, error: { code: -32601, message: 'steer unsupported' } }
              : { id: msg.id, result: { turnId: 'turn-codex-e2e' } }) + '\n');
            if (mocks.holdSteer || inputText === mocks.holdSteerText) mocks.releaseSteer = respond;
            else respond();
          }
          if (msg.method === 'turn/start' && typeof msg.id === 'number') {
            if (mocks.holdCodexTurn) {
              mocks.acceptCodexTurn = () => {
                stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'turn-codex-e2e', status: 'inProgress', items: [], error: null } } }) + '\n');
                stdout.write(JSON.stringify({ method: 'item/started', params: { threadId: 'thread-codex-e2e', turnId: 'turn-codex-e2e', item: { id: 'cmd-held', type: 'commandExecution', command: 'echo fixture', aggregatedOutput: '', status: 'inProgress' } } }) + '\n');
              };
              mocks.finishCodexTurn = () => {
                stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thread-codex-e2e', turn: { id: 'turn-codex-e2e', status: 'completed', error: null } } }) + '\n');
              };
              continue;
            }

            const turnNumber = mocks.protocolCalls.filter((call) => call.method === 'turn/start').length;
            const turnId = turnNumber === 1 ? 'turn-codex-e2e' : `turn-codex-e2e-${turnNumber}`;
            stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress', items: [], error: null } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'item/started', params: { threadId: 'thread-codex-e2e', turnId: turnId, item: { id: 'cmd-codex-e2e', type: 'commandExecution', command: 'echo hi', aggregatedOutput: '', status: 'inProgress' } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'thread-codex-e2e', turnId: turnId, item: { id: 'cmd-codex-e2e', type: 'commandExecution', command: 'echo hi', aggregatedOutput: 'hi\n', status: 'completed' } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'item/started', params: { threadId: 'thread-codex-e2e', turnId: turnId, item: { id: 'msg-codex-e2e', type: 'agentMessage', text: '' } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thread-codex-e2e', turnId: turnId, itemId: 'msg-codex-e2e', delta: 'Codex' } }) + '\n');
            stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'thread-codex-e2e', turnId: turnId, itemId: 'msg-codex-e2e', delta: ': hello' } }) + '\n');
            stdout.write(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-codex-e2e', turnId: turnId, tokenUsage: { last: { inputTokens: 7, cachedInputTokens: 2, outputTokens: 4 }, total: { inputTokens: 70, cachedInputTokens: 20, outputTokens: 4, totalTokens: 94, reasoningOutputTokens: 0 }, modelContextWindow: 1000000 } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'thread-codex-e2e', turnId: turnId, item: { id: 'msg-codex-e2e', type: 'agentMessage', text: 'Codex: hello' } } }) + '\n');
            stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'thread-codex-e2e', turn: { id: turnId, status: 'completed', error: null } } }) + '\n');
          }
          if (msg.method === 'turn/interrupt' && typeof msg.id === 'number') {
            stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
          }
          if (msg.method === 'thread/unsubscribe' && typeof msg.id === 'number') {
            stdout.write(JSON.stringify({ id: msg.id, result: { status: 'unsubscribed' } }) + '\n');
          }
        }
        cb();
      },
    });
    const child = new EventEmitter() as actual.ChildProcessWithoutNullStreams;
    child.stdout = stdout as any;
    child.stderr = stderr as any;
    child.stdin = stdin as any;
    child.killed = false;
    child.kill = (() => {
      child.killed = true;
      child.emit('exit', 0);
      return true;
    }) as any;
    return child;
  });
  return {
    ...actual,
    spawn,
    execFile: Object.assign(vi.fn((
      _file: string,
      _args: string[],
      optionsOrCb?: Record<string, unknown> | ((err: Error | null, stdout: string, stderr: string) => void),
      maybeCb?: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
      cb?.(null, 'ok\n', '');
      return {} as never;
    }), {
      // Like the real execFile, a promisified call resolves `{ stdout, stderr }` (not the bare first value).
      [promisify.custom]: async () => ({ stdout: 'ok\n', stderr: '' }),
    }),
    exec: vi.fn((_cmd: string, cb?: (err: Error | null, stdout: string, stderr: string) => void) => {
      cb?.(null, '', '');
      return {} as never;
    }),
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(({ prompt, options }: { prompt: string | AsyncIterable<Record<string, any>>; options: Record<string, unknown> }) => {
    mocks.claudeCalls.push({ prompt, options });
    const sessionId = String(options.resume ?? options.sessionId ?? 'cc-session');
    async function* gen() {
      const input = (mocks.holdClaudeQuery || mocks.holdClaudeForStop) && typeof prompt !== 'string' ? prompt[Symbol.asyncIterator]() : undefined;
      if (input) mocks.claudeInputs.push((await input.next()).value);
      yield { type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-4-6' };
      yield { type: 'stream_event', session_id: sessionId, event: { type: 'message_start', message: { id: 'msg-cc-e2e' } } };
      yield { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-cc-e2e', name: 'Read', input: { file_path: 'README.md' } } } };
      yield { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_stop', index: 0 } };
      if (mocks.holdClaudeForStop) {
        await new Promise<void>((resolve) => { mocks.releaseClaudeQuery = resolve; });
      } else if (input) {
        for (let index = 0; index < mocks.claudeAppendCount; index++) mocks.claudeInputs.push((await input.next()).value);
        await new Promise<void>((resolve) => { mocks.releaseClaudeQuery = resolve; });
      }
      yield { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude' } } };
      yield { type: 'stream_event', session_id: sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: ': hello' } } };
      yield { type: 'assistant', session_id: sessionId, message: { content: [{ type: 'text', text: 'Claude: hello' }] } };
      yield { type: 'result', session_id: sessionId, subtype: 'success', is_error: false, result: 'Claude: hello', usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 1 } };
    }
    const q = gen() as AsyncGenerator<any, void> & { close(): void; interrupt(): Promise<void> };
    q.close = () => {};
    q.interrupt = async () => { mocks.claudeInterrupts++; };
    return q;
  }),
}));

vi.mock('@openai/codex-sdk', () => ({
  Codex: vi.fn().mockImplementation(() => ({
    startThread: (options: Record<string, unknown>) => ({
      get id() { return null; },
      runStreamed: async (input: string) => {
        mocks.codexCalls.push({ mode: 'start', id: null, input, options });
        return {
          events: (async function* () {
            yield { type: 'thread.started', thread_id: 'thread-codex-e2e' };
            yield { type: 'item.started', item: { id: 'cmd-codex-e2e', type: 'command_execution', command: 'echo hi', aggregated_output: '', status: 'in_progress' } };
            yield { type: 'item.completed', item: { id: 'cmd-codex-e2e', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi\n', exit_code: 0, status: 'completed' } };
            yield { type: 'item.updated', item: { id: 'msg-codex-e2e', type: 'agent_message', text: 'Codex' } };
            yield { type: 'item.completed', item: { id: 'msg-codex-e2e', type: 'agent_message', text: 'Codex: hello' } };
            yield { type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 4 } };
          })(),
        };
      },
    }),
    resumeThread: (id: string, options: Record<string, unknown>) => ({
      get id() { return id; },
      runStreamed: async (input: string) => {
        mocks.codexCalls.push({ mode: 'resume', id, input, options });
        return {
          events: (async function* () {
            yield { type: 'item.completed', item: { id: 'msg-codex-e2e', type: 'agent_message', text: 'Codex: hello' } };
            yield { type: 'turn.completed', usage: { input_tokens: 7, cached_input_tokens: 2, output_tokens: 4 } };
          })(),
        };
      },
    }),
  })),
}));

vi.mock('../../src/store/session-store.js', () => ({
  listSessions: vi.fn(() => [...mocks.store.values()]),
  getSession: vi.fn((name: string) => mocks.store.get(name) ?? null),
  upsertSession: vi.fn((record: Record<string, any>) => { if (record.name) mocks.store.set(record.name, record); }),
  removeSession: vi.fn((name: string) => { mocks.store.delete(name); }),
  updateSessionState: vi.fn((name: string, state: string) => {
    const existing = mocks.store.get(name);
    if (existing) mocks.store.set(name, { ...existing, state });
  }),
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: vi.fn((session: string, type: string, payload: Record<string, any>, opts?: Record<string, any>) => {
      mocks.emitted.push({ session, type, payload, opts });
    }),
    on: vi.fn(() => () => {}),
    epoch: 0,
    getBufferedEvents: vi.fn(() => []),
    replay: vi.fn(() => ({ events: [], truncated: false })),
  },
}));

vi.mock('../../src/daemon/transport-history.js', () => ({
  appendTransportEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/context/embedding.js', () => ({
  generateEmbedding: vi.fn(async (text: string) => {
    const normalized = text.toLowerCase();
    if (normalized.includes('recall') || normalized.includes('latency') || normalized.includes('memory.context')) {
      return [1, 0, 0];
    }
    return [0, 1, 0];
  }),
  cosineSimilarity: vi.fn((a: number[], b: number[]) => {
    const dot = a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);
    const magA = Math.sqrt(a.reduce((sum, value) => sum + value * value, 0));
    const magB = Math.sqrt(b.reduce((sum, value) => sum + value * value, 0));
    if (!magA || !magB) return 0;
    return dot / (magA * magB);
  }),
  // Persistent BLOB store helpers. Destructured eagerly at the top of
  // searchLocalMemorySemantic's try block, so missing these causes vitest's
  // strict mock to throw through the whole recall and drop back to plain
  // text search — which for this test's namespace-scoped query matches
  // nothing and hides the intended memory card. The encoded/decoded shape
  // is a pass-through because the recall path only persists after the
  // slow-path embedding is computed; the tests don't inspect BLOB bytes.
  encodeEmbedding: (vec: unknown) => Buffer.from(JSON.stringify(vec), 'utf8'),
  decodeEmbedding: (_buf: Buffer | null) => null,
}));

vi.mock('../../src/agent/agent-version.js', () => ({
  getAgentVersion: vi.fn().mockResolvedValue('test-version'),
}));

vi.mock('../../src/repo/cache.js', () => ({
  repoCache: { invalidate: vi.fn() },
}));

vi.mock('../../src/agent/signal.js', () => ({
  setupCCStopHook: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/notify-setup.js', () => ({
  setupCodexNotify: vi.fn().mockResolvedValue(undefined),
  setupOpenCodePlugin: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/agent/qwen-runtime-config.js', () => ({
  getQwenRuntimeConfig: vi.fn(async () => null),
}));

vi.mock('../../src/agent/tmux.js', () => ({
  listSessions: vi.fn().mockResolvedValue([]),
  newSession: vi.fn().mockResolvedValue(undefined),
  killSession: vi.fn().mockResolvedValue(undefined),
  sessionExists: vi.fn().mockResolvedValue(false),
  isPaneAlive: vi.fn().mockResolvedValue(false),
  respawnPane: vi.fn().mockResolvedValue(undefined),
  sendKeys: vi.fn().mockResolvedValue(undefined),
  sendKey: vi.fn().mockResolvedValue(undefined),
  capturePane: vi.fn().mockResolvedValue(''),
  showBuffer: vi.fn().mockResolvedValue(''),
  getPaneId: vi.fn().mockResolvedValue(undefined),
  getPaneCwd: vi.fn().mockResolvedValue(undefined),
  getPaneStartCommand: vi.fn().mockResolvedValue(''),
  cleanupOrphanFifos: vi.fn().mockResolvedValue(undefined), BACKEND: 'tmux',
}));
vi.mock('../../src/daemon/jsonl-watcher.js', () => ({ startWatching: vi.fn(), startWatchingFile: vi.fn(), ensureClaudeSessionFile: vi.fn(), preClaimFile: vi.fn(), reserveSessionFile: vi.fn(), reassignSessionFile: vi.fn(), stopWatching: vi.fn(), isWatching: vi.fn(() => false), findJsonlPathBySessionId: vi.fn() }));
vi.mock('../../src/daemon/codex-watcher.js', () => ({ startWatching: vi.fn(), startWatchingSpecificFile: vi.fn(), startWatchingById: vi.fn(), stopWatching: vi.fn(), isWatching: vi.fn(() => false), isFileClaimedByOther: vi.fn(() => false), findRolloutPathByUuid: vi.fn(async () => null) }));
vi.mock('../../src/daemon/opencode-watcher.js', () => ({ startWatching: vi.fn(), stopWatching: vi.fn(), isWatching: vi.fn(() => false) }));
vi.mock('../../src/agent/structured-session-bootstrap.js', () => ({ resolveStructuredSessionBootstrap: vi.fn(async (x) => x) }));
vi.mock('../../src/agent/provider-display.js', () => ({ getQwenDisplayMetadata: vi.fn(() => ({})) }));
vi.mock('../../src/agent/provider-quota.js', () => ({ getQwenOAuthQuotaUsageLabel: vi.fn(() => '') }));
vi.mock('../../src/agent/codex-runtime-config.js', () => ({
  getCodexRuntimeConfig: vi.fn(async () => ({
    planLabel: 'Pro',
    quotaLabel: '5h 11% 2h03m 4/6 14:40',
  })),
}));
vi.mock('../../src/agent/brain-dispatcher.js', () => ({ BrainDispatcher: vi.fn().mockImplementation(() => ({ start: vi.fn(), stop: vi.fn() })) }));

import { ensureTransportRuntimeAvailable, getTransportRuntime, launchSession } from '../../src/agent/session-manager.js';
import { disconnectAll } from '../../src/agent/provider-registry.js';
import { ClaudeCodeSdkProvider } from '../../src/agent/providers/claude-code-sdk.js';
import { QwenProvider } from '../../src/agent/providers/qwen.js';
import { DeepseekHarnessProvider } from '../../src/agent/providers/deepseek-harness.js';
import { PiProvider } from '../../src/agent/providers/pi.js';
import { handleWebCommand } from '../../src/daemon/command-handler.js';
import { rebuildSubSessions } from '../../src/daemon/subsession-manager.js';
import { newSession } from '../../src/agent/tmux.js';
import { dispatchSessionMessage } from '../../src/daemon/session-dispatch.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/session-send-delivery.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { join } from 'node:path';

describe('sdk transport flow e2e', () => {
  let sharedContextTempDir: string;

  it('rejects duplicate claude-code-sdk main session starts for the same project name', async () => {
    mocks.store.set('deck_ccsdk_main_brain', {
      name: 'deck_ccsdk_main_brain',
      projectName: 'ccsdk_main',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/tmp/ccsdk-main-e2e',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      providerSessionId: 'deck_ccsdk_main_brain',
      ccSessionId: 'old-cc-session-id',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.start',
      project: 'ccsdk main',
      dir: '/tmp/ccsdk-main-e2e',
      agentType: 'claude-code-sdk',
    }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'ccsdk_main',
      message: expect.stringContaining('already exists'),
    }));
    expect(mocks.claudeCalls).toEqual([]);
    expect(mocks.store.get('deck_ccsdk_main_brain')?.ccSessionId).toBe('old-cc-session-id');
  });

  it('rejects duplicate codex-sdk main session starts for the same project name', async () => {
    mocks.store.set('deck_cxsdk_main_brain', {
      name: 'deck_cxsdk_main_brain',
      projectName: 'cxsdk_main',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-main-e2e',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'deck_cxsdk_main_brain',
      codexSessionId: 'old-codex-thread-id',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.start',
      project: 'cxsdk main',
      dir: '/tmp/cxsdk-main-e2e',
      agentType: 'codex-sdk',
    }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'cxsdk_main',
      message: expect.stringContaining('already exists'),
    }));
    expect(mocks.codexCalls).toEqual([]);
    expect(mocks.store.get('deck_cxsdk_main_brain')?.codexSessionId).toBe('old-codex-thread-id');
  });

  it('emits a brain-session inline error when session.restart fails', async () => {
    const tmuxNewSession = newSession as ReturnType<typeof vi.fn>;
    tmuxNewSession.mockRejectedValueOnce(new Error('tmux create failed'));

    mocks.store.set('deck_restart_fail_brain', {
      name: 'deck_restart_fail_brain',
      projectName: 'restart_fail',
      role: 'brain',
      agentType: 'shell',
      projectDir: '/tmp/restart-fail',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.restart',
      project: 'restart_fail',
    }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session.error',
      project: 'restart_fail',
      message: 'tmux create failed',
    }));
    expect(mocks.emitted).toContainEqual(expect.objectContaining({
      session: 'deck_restart_fail_brain',
      type: 'assistant.text',
      payload: expect.objectContaining({
        text: '⚠️ Error: tmux create failed',
        streaming: false,
      }),
    }));
  });

  it('pushes an updated session_list after settings restart switches a main session to claude-code-sdk', async () => {
    mocks.store.set('deck_settings_switch_brain', {
      name: 'deck_settings_switch_brain',
      projectName: 'settings_switch',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: '/tmp/settings-switch',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      ccSessionId: 'cc-settings-switch',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.restart',
      sessionName: 'deck_settings_switch_brain',
      agentType: 'claude-code-sdk',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

    const sessionListPayload = serverLink.send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg?.type === 'session_list');
    const switched = sessionListPayload?.sessions?.find((session: any) => session.name === 'deck_settings_switch_brain');

    expect(switched).toMatchObject({
      name: 'deck_settings_switch_brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
    });
  });


  it('surfaces resolved transport bootstrap context in session_list for main transport sessions', async () => {
    const sessionName = 'deck_context_visible_brain';
    await launchSession({
      name: sessionName,
      projectName: 'context_visible',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/context-visible-main',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'personal',
          projectId: 'sdk-context-visible-main',
        },
      },
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'get_sessions' }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

    const payload = serverLink.send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg?.type === 'session_list');
    const synced = payload?.sessions?.find((session: any) => session.name === sessionName);

    expect(synced).toMatchObject({
      name: sessionName,
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      contextNamespace: {
        scope: 'personal',
        projectId: 'sdk-context-visible-main',
      },
      contextNamespaceDiagnostics: ['namespace:explicit'],
      contextLocalProcessedFreshness: 'missing',
    });
  });

  it('applies live main-session transportConfig supervision updates without restart and re-syncs session_list', async () => {
    mocks.store.set('deck_live_supervision_brain', {
      name: 'deck_live_supervision_brain',
      projectName: 'live_supervision',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/live-supervision-main',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'deck_live_supervision_brain',
      codexSessionId: 'thread-codex-live-main',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName: 'deck_live_supervision_brain',
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
          timeoutMs: 12000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
        },
      },
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

    const record = mocks.store.get('deck_live_supervision_brain');
    expect(record).toMatchObject({
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'deck_live_supervision_brain',
      codexSessionId: 'thread-codex-live-main',
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
        },
      },
    });

    const sessionListPayload = serverLink.send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg?.type === 'session_list');
    const synced = sessionListPayload?.sessions?.find((session: any) => session.name === 'deck_live_supervision_brain');
    expect(synced?.transportConfig).toMatchObject({
      supervision: {
        mode: 'supervised',
        backend: 'codex-sdk',
        model: 'gpt-5.3-codex-spark',
      },
    });
  });

  it('keeps main-session supervision in later session_list broadcasts after the initial PATCH', async () => {
    // Regression: the daemon persisted supervision on the in-memory record but a
    // subsequent session_list rebuild (e.g. sub-session rebuild, state change,
    // heartbeat) must STILL include the snapshot. If the daemon ever regressed
    // to rebuilding transportConfig from a stale source, the web would flip back
    // to off. This is the daemon half of the fix — the web half lives in
    // `web/test/session-list-merge.test.ts` and `use-sub-sessions-metadata.test.tsx`.
    const sessionName = 'deck_live_supervision_persistent_brain';
    mocks.store.set(sessionName, {
      name: sessionName,
      projectName: 'live_supervision_persistent',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/live-supervision-persistent',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: sessionName,
      codexSessionId: 'thread-codex-live-persistent',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName,
      transportConfig: {
        supervision: {
          mode: 'supervised',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
          timeoutMs: 12000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
        },
      },
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

    // Force a second session_list rebuild — simulate the broadcast chain that used
    // to cause the Auto dropdown to flip back to off on the web side.
    serverLink.send.mockClear();
    handleWebCommand({ type: 'get_sessions' }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

    const laterPayload = serverLink.send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg?.type === 'session_list');
    const laterEntry = laterPayload?.sessions?.find((session: any) => session.name === sessionName);
    expect(laterEntry?.transportConfig).toMatchObject({
      supervision: {
        mode: 'supervised',
        backend: 'codex-sdk',
        model: 'gpt-5.3-codex-spark',
      },
    });
  });

  it('preserves cc presets when settings restart switches a main session to claude-code-sdk', async () => {
    mocks.store.set('deck_settings_preset_brain', {
      name: 'deck_settings_preset_brain',
      projectName: 'settings_preset',
      role: 'brain',
      agentType: 'claude-code',
      projectDir: '/tmp/settings-preset',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      ccSessionId: 'cc-settings-preset',
      ccPreset: 'MiniMax',
    });

    // Seed the source timeline BEFORE settings restart so relaunchSessionWithSettings
    // and buildCrossVendorHandoffPack both see the prior conversation text. The resulting
    // pack resolves asynchronously while the first target dispatch waits within providerWaitMs.
    const priorTimeline = [{
      eventId: 'settings-prior-user',
      sessionId: 'deck_settings_preset_brain',
      ts: 10,
      seq: 1,
      epoch: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'prior conversation context' },
    }] as any;
    const readPreferred = vi.spyOn(timelineStore, 'readPreferred').mockResolvedValue(priorTimeline);
    const readCompletedTextTail = vi.spyOn(timelineStore, 'readCompletedTextTail').mockResolvedValue(priorTimeline);
    try {
      const serverLink = { send: vi.fn() } as any;
      handleWebCommand({
        type: 'session.restart',
        sessionName: 'deck_settings_preset_brain',
        agentType: 'claude-code-sdk',
      }, serverLink);
      await flushAsync();
      await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

      const switched = mocks.store.get('deck_settings_preset_brain');
      expect(switched?.agentType).toBe('claude-code-sdk');
      expect(switched?.ccPreset).toBe('MiniMax');

      handleWebCommand({ type: 'session.send', session: 'deck_settings_preset_brain', text: 'hello', commandId: `cmd-settings-preset-${Date.now()}` }, serverLink);
      await flushAsync();
      // Cross-vendor handoff tokenization is worker-backed. Wait for the actual
      // provider dispatch instead of assuming one microtask flush is sufficient.
      await waitForCondition(() => mocks.claudeCalls.length > 0, 5000);

      const claudeCall = mocks.claudeCalls.at(-1);
      expect(claudeCall?.options.env).toMatchObject({
        ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
        ANTHROPIC_API_KEY: expect.any(String),
        ANTHROPIC_MODEL: 'MiniMax-M2.7',
      });
      expect(claudeCall?.options.model).toBe('MiniMax-M2.7');
      expect(claudePresetAppend(claudeCall?.options)).toContain('Authoritative runtime model: MiniMax-M2.7.');
      // This is one captured first post-switch provider call: preserve both the
      // handoff context and the unchanged cc-preset routing contract together.
      const serializedPrompt = JSON.stringify(claudeCall?.prompt);
      expect(serializedPrompt).toContain('[claude-code handoff —');
      expect(serializedPrompt).toContain('IM.codes cross-vendor handoff');
    } finally {
      readPreferred.mockRestore();
      readCompletedTextTail.mockRestore();
    }
  });

  it('applies and explicitly clears ccPreset to null on same-SDK session.restart without retaining stale preset or model', async () => {
    mocks.store.set('deck_preset_switch_brain', {
      name: 'deck_preset_switch_brain',
      projectName: 'preset_switch',
      role: 'brain',
      agentType: 'claude-code-sdk',
      providerId: 'claude-code-sdk',
      runtimeType: 'transport',
      projectDir: '/tmp/preset-switch',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
      ccSessionId: 'cc-preset-switch',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.restart',
      sessionName: 'deck_preset_switch_brain',
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M2.7',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.store.get('deck_preset_switch_brain')?.ccPreset === 'MiniMax');

    const withPreset = mocks.store.get('deck_preset_switch_brain');
    expect(withPreset?.ccPreset).toBe('MiniMax');
    expect(withPreset?.requestedModel).toBe('MiniMax-M2.7');

    serverLink.send.mockClear();
    mocks.claudeCalls.length = 0;

    // Clear ccPreset back to Default (ccPreset: null, requestedModel: null)
    handleWebCommand({
      type: 'session.restart',
      sessionName: 'deck_preset_switch_brain',
      agentType: 'claude-code-sdk',
      ccPreset: null,
      requestedModel: null,
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call: any[]) => call[0]?.type === 'session_list'));

    const cleared = mocks.store.get('deck_preset_switch_brain');
    expect(cleared?.agentType).toBe('claude-code-sdk');
    expect(cleared?.ccPreset).toBeUndefined();
    expect(cleared?.requestedModel).toBeUndefined();

    handleWebCommand({ type: 'session.send', session: 'deck_preset_switch_brain', text: 'after-clear', commandId: `cmd-preset-clear-${Date.now()}` }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.claudeCalls.length > 0, 5000);

    const clearedCall = mocks.claudeCalls.at(-1);
    expect(clearedCall?.options.env?.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(clearedCall?.options.env?.ANTHROPIC_MODEL).toBeUndefined();
  });

  it('pushes a corrective session_list when settings restart fails', async () => {
    const tmuxNewSession = newSession as ReturnType<typeof vi.fn>;
    tmuxNewSession.mockRejectedValueOnce(new Error('tmux create failed'));
    mocks.store.set('deck_settings_fail_brain', {
      name: 'deck_settings_fail_brain',
      projectName: 'settings_fail',
      role: 'brain',
      agentType: 'shell',
      projectDir: '/tmp/settings-fail',
      state: 'idle',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.restart',
      sessionName: 'deck_settings_fail_brain',
      agentType: 'shell',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session.error'));
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'session_list'));

    const sessionListPayload = serverLink.send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg?.type === 'session_list');
    const session = sessionListPayload?.sessions?.find((entry: any) => entry.name === 'deck_settings_fail_brain');

    expect(session).toMatchObject({
      name: 'deck_settings_fail_brain',
      agentType: 'shell',
    });
  });

  it('switches claude-code-sdk model through /model and updates display metadata', async () => {
    await launchSession({
      name: SESSION_CC,
      projectName: 'ccsdk',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/tmp/ccsdk-e2e',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'session.send', session: SESSION_CC, text: '/model haiku', commandId: 'cmd-ccsdk-model' }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const record = mocks.store.get(SESSION_CC);
    const usage = mocks.emitted.find((e) => e.session === SESSION_CC && e.type === 'usage.update' && e.payload.model === 'haiku');
    expect(record?.modelDisplay).toBe('haiku');
    // The `haiku` alias is Haiku 5.5 since Agent SDK 0.3.293, whose runtime reports a 1M window (CLAUDE_CONTEXT_WINDOWS.HAIKU_5_FAMILY).
    expect(usage?.payload.contextWindow).toBe(1_000_000);
  });

  it('accepts /model opus as an alias for opus[1M] on claude-code-sdk', async () => {
    await launchSession({
      name: SESSION_CC,
      projectName: 'ccsdk',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/tmp/ccsdk-e2e',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'session.send', session: SESSION_CC, text: '/model opus', commandId: 'cmd-ccsdk-model-opus' }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.store.get(SESSION_CC)?.modelDisplay != null);

    const record = mocks.store.get(SESSION_CC);
    expect(record?.modelDisplay).toBe('opus[1M]');
  });



  it('includes codex-sdk quota metadata when a sub-session is created', async () => {
    const serverLink = { send: vi.fn() } as any;

    handleWebCommand({
      type: 'subsession.start',
      id: 'cxsdk_created',
      sessionType: 'codex-sdk',
      cwd: '/tmp/cxsdk-sub-created',
      parentSession: 'deck_parent_brain',
      thinking: 'high',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.length > 0, 10000);

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'subsession.sync',
      id: 'cxsdk_created',
      sessionType: 'codex-sdk',
      planLabel: 'Pro',
      quotaLabel: expect.stringContaining('5h 11%'),
      effort: 'high',
    }));
  });

  it('re-syncs codex-sdk quota metadata during sub-session rebuild', async () => {
    const sessionName = 'deck_sub_cxsdk_rebuild';
    const serverLink = { send: vi.fn() } as any;
    mocks.store.set(sessionName, {
      name: sessionName,
      projectName: sessionName,
      role: 'w1',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-sub-rebuild',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: 'deck_sub_cxsdk_rebuild',
      parentSession: 'deck_parent_brain',
      requestedModel: 'gpt-5.4-mini',
      activeModel: 'gpt-5.4-mini',
      modelDisplay: 'gpt-5.4-mini',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    handleWebCommand({
      type: 'subsession.rebuild_all',
      subSessions: [{
        id: 'cxsdk_rebuild',
        type: 'codex-sdk',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        providerSessionId: 'deck_sub_cxsdk_rebuild',
        cwd: '/tmp/cxsdk-sub-rebuild',
        parentSession: 'deck_parent_brain',
        requestedModel: 'gpt-5.4-mini',
      }],
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => {
      const record = mocks.store.get(sessionName);
      return record?.agentType === 'codex-sdk' && record?.modelDisplay === 'gpt-5.4-mini';
    }, 10000);

    const record = mocks.store.get(sessionName);
    expect(record).toEqual(expect.objectContaining({
      agentType: 'codex-sdk',
      modelDisplay: 'gpt-5.4-mini',
    }));
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'subsession.sync',
      id: 'cxsdk_rebuild',
    }));
  });

  it('rehydrates a CC preset from the durable rebuild wire before the first post-restart turn', async () => {
    const sessionName = 'deck_sub_ccsdk_preset_rebuild';
    mocks.store.set(sessionName, {
      name: sessionName,
      projectName: 'parent',
      role: 'w1',
      agentType: 'claude-code-sdk',
      projectDir: '/tmp/ccsdk-preset-rebuild',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    await rebuildSubSessions([{
      id: 'ccsdk_preset_rebuild',
      type: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'claude-code-sdk',
      cwd: '/tmp/ccsdk-preset-rebuild',
      parentSession: 'deck_parent_brain',
      ccPresetId: 'MiniMax',
      requestedModel: 'MiniMax-M3',
    }]);

    expect(mocks.store.get(sessionName)).toMatchObject({
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M3',
    });

    const createSessionSpy = vi.spyOn(ClaudeCodeSdkProvider.prototype, 'createSession');
    try {
      await ensureTransportRuntimeAvailable(sessionName);
      expect(getTransportRuntime(sessionName)).toBeDefined();
      expect(createSessionSpy).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'MiniMax-M3',
        env: expect.objectContaining({
          ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
          ANTHROPIC_API_KEY: expect.any(String),
          ANTHROPIC_MODEL: 'MiniMax-M3',
        }),
      }));
    } finally {
      createSessionSpy.mockRestore();
    }
  });

  it('rehydrates Qwen, DSH, and Pi preset routes through their real post-restart runtime assembly', async () => {
    const qwenCreate = vi.spyOn(QwenProvider.prototype, 'createSession');
    const dshCreate = vi.spyOn(DeepseekHarnessProvider.prototype, 'createSession');
    const piCreate = vi.spyOn(PiProvider.prototype, 'createSession');
    try {
      await rebuildSubSessions([
        {
          id: 'qwen_preset_rebuild', type: 'qwen', runtimeType: 'transport',
          providerId: 'qwen', cwd: '/tmp/qwen-preset-rebuild',
          ccPresetId: 'MiniMax', requestedModel: 'stale-qwen-model',
        },
        {
          id: 'dsh_preset_rebuild', type: 'deepseek-harness', runtimeType: 'transport',
          providerId: 'deepseek-harness', cwd: '/tmp/dsh-preset-rebuild',
          ccPresetId: 'MiniMax', requestedModel: 'MiniMax-M3',
        },
        {
          id: 'pi_preset_rebuild', type: 'pi', runtimeType: 'transport',
          providerId: 'pi', cwd: '/tmp/pi-preset-rebuild',
          ccPresetId: 'MiniMax', requestedModel: 'MiniMax-M3',
        },
      ]);

      await ensureTransportRuntimeAvailable('deck_sub_qwen_preset_rebuild');
      await ensureTransportRuntimeAvailable('deck_sub_dsh_preset_rebuild');
      await ensureTransportRuntimeAvailable('deck_sub_pi_preset_rebuild');

      expect(presetRouteMocks.qwen).toHaveBeenCalledWith('MiniMax');
      expect(qwenCreate).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'MiniMax-M3',
        env: expect.objectContaining({
          OPENAI_BASE_URL: 'https://api.minimax.io/anthropic',
          OPENAI_API_KEY: 'test-qwen-key',
        }),
        settings: expect.objectContaining({ model: { name: 'MiniMax-M3' } }),
      }));
      expect(presetRouteMocks.dsh).toHaveBeenCalledWith('MiniMax', 'MiniMax-M3');
      expect(dshCreate).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'MiniMax-M3',
        llm: expect.objectContaining({ provider: 'minimax', model: 'MiniMax-M3', apiKey: 'test-dsh-key' }),
      }));
      expect(presetRouteMocks.pi).toHaveBeenCalledWith('MiniMax', 'MiniMax-M3');
      expect(piCreate).toHaveBeenCalledWith(expect.objectContaining({
        agentId: 'MiniMax-M3',
        piLlm: expect.objectContaining({ provider: 'minimax', model: 'MiniMax-M3', apiKey: 'test-pi-key' }),
      }));
    } finally {
      qwenCreate.mockRestore();
      dshCreate.mockRestore();
      piCreate.mockRestore();
    }
  });

  it('does not synthesize a preset or credential route for direct DSH and Pi rebuilds', async () => {
    presetRouteMocks.dsh.mockClear();
    presetRouteMocks.pi.mockClear();
    const dshCreate = vi.spyOn(DeepseekHarnessProvider.prototype, 'createSession');
    const piCreate = vi.spyOn(PiProvider.prototype, 'createSession');
    try {
      await rebuildSubSessions([
        {
          id: 'dsh_direct_rebuild', type: 'deepseek-harness', runtimeType: 'transport',
          providerId: 'deepseek-harness', cwd: '/tmp/dsh-direct-rebuild', requestedModel: 'deepseek-v4-flash',
        },
        {
          id: 'pi_direct_rebuild', type: 'pi', runtimeType: 'transport',
          providerId: 'pi', cwd: '/tmp/pi-direct-rebuild', requestedModel: 'provider-owned-model',
        },
      ]);

      await ensureTransportRuntimeAvailable('deck_sub_dsh_direct_rebuild');
      await ensureTransportRuntimeAvailable('deck_sub_pi_direct_rebuild');

      expect(presetRouteMocks.dsh).not.toHaveBeenCalled();
      expect(presetRouteMocks.pi).not.toHaveBeenCalled();
      expect(dshCreate).toHaveBeenCalledWith(expect.not.objectContaining({ llm: expect.anything() }));
      expect(piCreate).toHaveBeenCalledWith(expect.not.objectContaining({ piLlm: expect.anything() }));
    } finally {
      dshCreate.mockRestore();
      piCreate.mockRestore();
    }
  });


  it('surfaces resolved transport bootstrap context in subsession.sync for transport sub-sessions', async () => {
    const serverLink = { send: vi.fn() } as any;

    handleWebCommand({
      type: 'subsession.start',
      id: 'context_visible_sub',
      sessionType: 'codex-sdk',
      cwd: '/tmp/context-visible-sub',
      parentSession: 'deck_parent_brain',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'personal',
          projectId: 'sdk-context-visible-sub',
        },
      },
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.some((call) => call[0]?.type === 'subsession.sync' && call[0]?.id === 'context_visible_sub'));

    const synced = serverLink.send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg?.type === 'subsession.sync' && msg?.id === 'context_visible_sub');

    expect(synced).toMatchObject({
      type: 'subsession.sync',
      id: 'context_visible_sub',
      sessionType: 'codex-sdk',
      contextNamespace: {
        scope: 'personal',
        projectId: 'sdk-context-visible-sub',
      },
      contextNamespaceDiagnostics: ['namespace:explicit'],
      contextLocalProcessedFreshness: 'missing',
    });
    expect(mocks.store.get('deck_sub_context_visible_sub')).toMatchObject({
      contextNamespace: {
        scope: 'personal',
        projectId: 'sdk-context-visible-sub',
      },
      contextNamespaceDiagnostics: ['namespace:explicit'],
      contextLocalProcessedFreshness: 'missing',
    });
  });

  it('rejects live sub-session automatic supervision updates without mutation or re-sync', async () => {
    const sessionName = 'deck_sub_live_supervision';
    mocks.store.set(sessionName, {
      name: sessionName,
      projectName: sessionName,
      role: 'w1',
      label: 'LiveAuto',
      agentType: 'codex-sdk',
      projectDir: '/tmp/live-supervision-sub',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: sessionName,
      parentSession: 'deck_parent_brain',
      codexSessionId: 'thread-codex-live-sub',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: DAEMON_COMMAND_TYPES.SUBSESSION_UPDATE_TRANSPORT_CONFIG,
      sessionName,
      transportConfig: {
        supervision: {
          mode: 'supervised_audit',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
          timeoutMs: 12000,
          promptVersion: 'supervision_decision_v1',
          taskRunPromptVersion: 'task_run_status_v1',
          maxParseRetries: 1,
          auditMode: 'audit',
          maxAuditLoops: 2,
        },
      },
    }, serverLink);
    await flushAsync();

    const record = mocks.store.get(sessionName);
    expect(record).toMatchObject({
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: sessionName,
      codexSessionId: 'thread-codex-live-sub',
    });
    expect(record?.transportConfig).toBeUndefined();

    expect(serverLink.send.mock.calls.some((call) => (
      call[0]?.type === 'subsession.sync' && call[0]?.id === 'live_supervision'
    ))).toBe(false);
  });

  it('syncs codex-sdk sub-session model changes back to the frontend', async () => {
    const SUB = 'deck_sub_cxsdk_e2e';
    mocks.store.set(SUB, {
      name: SUB,
      projectName: 'deck_sub_cxsdk_e2e',
      role: 'w1',
      label: 'Cx1',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-sub-e2e',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: SUB,
      parentSession: 'deck_parent_brain',
      codexSessionId: 'thread-codex-e2e',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });
    await launchSession({
      name: SUB,
      projectName: 'deck_sub_cxsdk_e2e',
      role: 'w1',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-sub-e2e',
      label: 'Cx1',
      fresh: false,
      codexSessionId: 'thread-codex-e2e',
      parentSession: 'deck_parent_brain',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'session.send', session: SUB, text: '/model gpt-5.4', commandId: 'cmd-cxsdk-sub-model' }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'subsession.sync',
      id: 'cxsdk_e2e',
      modelDisplay: 'gpt-5.4',
      quotaLabel: expect.stringContaining('5h 11%'),
    }));
  });

  it('syncs codex-sdk sub-session thinking changes back to the frontend', async () => {
    const SUB = 'deck_sub_cxsdk_effort';
    mocks.store.set(SUB, {
      name: SUB,
      projectName: 'deck_sub_cxsdk_effort',
      role: 'w1',
      label: 'Cx2',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-sub-e2e',
      state: 'idle',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: SUB,
      parentSession: 'deck_parent_brain',
      codexSessionId: 'thread-codex-e2e',
      restarts: 0,
      restartTimestamps: [],
      createdAt: 1,
      updatedAt: 1,
    });
    await launchSession({
      name: SUB,
      projectName: 'deck_sub_cxsdk_effort',
      role: 'w1',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-sub-e2e',
      label: 'Cx2',
      fresh: false,
      codexSessionId: 'thread-codex-e2e',
      parentSession: 'deck_parent_brain',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'session.send', session: SUB, text: '/thinking high', commandId: 'cmd-cxsdk-sub-thinking' }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'subsession.sync',
      id: 'cxsdk_effort',
      effort: 'high',
    }));
  });

  it('switches codex-sdk model through /model and updates display metadata', async () => {
    await launchSession({
      name: SESSION_CX,
      projectName: 'cxsdk',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-e2e',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'session.send', session: SESSION_CX, text: '/model gpt-5.4-mini', commandId: 'cmd-cxsdk-model' }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const record = mocks.store.get(SESSION_CX);
    const usage = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'usage.update' && e.payload.model === 'gpt-5.4-mini');
    expect(record?.modelDisplay).toBe('gpt-5.4-mini');
    expect(usage?.payload.contextWindow).toBe(1000000);
  });
  it('starts a claude-code-sdk main session through session.start without tmux driver errors', async () => {
    const serverLink = { send: vi.fn() } as any;

    handleWebCommand({
      type: 'session.start',
      project: 'ccsdk main',
      dir: '/tmp/ccsdk-main-e2e',
      agentType: 'claude-code-sdk',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => !!mocks.store.get('deck_ccsdk_main_brain'));

    const record = mocks.store.get('deck_ccsdk_main_brain');
    expect(record?.runtimeType).toBe('transport');
    expect(record?.providerId).toBe('claude-code-sdk');
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'session.error' }));
  });

  /**
   * The identity prompt is not session state: it is stored in the identity store (SESSION scope for what session.start
   * carries) and derived from there at every launch. Every path below goes through the real command handler, session
   * manager and provider to the system prompt the SDK is handed.
   */
  describe('session identity through session.start (never in the session record, always in the prompt)', () => {
    const identityKey = (sessionName: string) => `:${sessionName}`; // no server bound in this process: the SESSION key is `<serverId>:<name>`
    const cleanupProfiles: Array<[('user' | 'project' | 'session'), string]> = [];
    const track = (scope: 'user' | 'project' | 'session', scopeKey: string) => { cleanupProfiles.push([scope, scopeKey]); };
    afterEach(async () => {
      for (const [scope, scopeKey] of cleanupProfiles.splice(0)) await removeLocalSessionIdentityProfileQuiet(scope, scopeKey);
    });

    async function promptAfterSend(serverLink: any, sessionName: string, commandId: string): Promise<string> {
      const before = mocks.claudeCalls.length;
      handleWebCommand({ type: 'session.send', session: sessionName, text: 'Report your identity.', commandId }, serverLink);
      await flushAsync();
      await waitForCondition(() => mocks.claudeCalls.length > before);
      return claudePresetAppend(mocks.claudeCalls.at(-1)?.options);
    }
    async function startMain(serverLink: any, project: string, extra: Record<string, unknown> = {}): Promise<string> {
      handleWebCommand({ type: 'session.start', project, dir: `/tmp/${project.replace(/ /g, '-')}-e2e`, agentType: 'claude-code-sdk', ...extra }, serverLink);
      await flushAsync();
      const sessionName = `deck_${project.replace(/ /g, '_')}_brain`;
      await waitForCondition(() => !!mocks.store.get(sessionName));
      return sessionName;
    }
    /** Run a restart command and wait until the session has a NEW runtime (the relaunch completed). */
    async function restartAndWait(serverLink: any, sessionName: string, cmd: Record<string, unknown>): Promise<void> {
      const before = getTransportRuntime(sessionName);
      handleWebCommand({ ...cmd, sessionName }, serverLink);
      await flushAsync();
      await waitForCondition(() => {
        const runtime = getTransportRuntime(sessionName);
        return !!runtime && runtime !== before && !!runtime.providerSessionId;
      }, 6000);
    }

    it('carries a selected-file identity from session.start into the first SDK system prompt, stores it in the identity store, and keeps it out of the record', async () => {
      const serverLink = { send: vi.fn() } as any;
      const identityDocument = '中'.repeat(49_323);
      const sessionName = 'deck_identity_file_prompt_brain';
      track('session', identityKey(sessionName));
      await startMain(serverLink, 'identity file prompt', { identityPrompt: identityDocument });

      expect(await promptAfterSend(serverLink, sessionName, 'cmd-identity-file-first-turn')).toContain(identityDocument);

      const record = mocks.store.get(sessionName)!;
      expect(record).not.toHaveProperty('identityPrompt');
      expect(JSON.stringify(record)).not.toContain(identityDocument);
      expect(record.appliedIdentityHash).toBe(identityPromptHash(identityDocument));
      const stored = await getLocalSessionIdentityProfile('session', identityKey(sessionName));
      expect(stored?.content).toBe(identityDocument);
    });

    it('a restart derives the identity from the store: it survives, and an edit made while it was stopped applies', async () => {
      const serverLink = { send: vi.fn() } as any;
      const sessionName = 'deck_identity_restart_brain';
      track('session', identityKey(sessionName));
      await startMain(serverLink, 'identity restart', { identityPrompt: 'Inline identity v1: be terse.' });
      expect(await promptAfterSend(serverLink, sessionName, 'cmd-identity-restart-1')).toContain('Inline identity v1: be terse.');

      await restartAndWait(serverLink, sessionName, { type: 'session.restart', agentType: 'claude-code-sdk' });
      const afterRestart = await promptAfterSend(serverLink, sessionName, 'cmd-identity-restart-2');
      expect(afterRestart).toContain('Inline identity v1: be terse.');
      expect(JSON.stringify(mocks.store.get(sessionName))).not.toContain('Inline identity v1');

      await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: identityKey(sessionName), content: 'Edited identity v2: be verbose.', source: 'web', skipReport: true });
      await restartAndWait(serverLink, sessionName, { type: 'session.restart', agentType: 'claude-code-sdk' });
      const afterEdit = await promptAfterSend(serverLink, sessionName, 'cmd-identity-restart-3');
      expect(afterEdit).toContain('Edited identity v2: be verbose.');
      expect(afterEdit).not.toContain('Inline identity v1');
    });

    it('session.identity.refresh applies an edited identity to the running session for its next turn', async () => {
      const serverLink = { send: vi.fn() } as any;
      const sessionName = 'deck_identity_refresh_brain';
      track('session', identityKey(sessionName));
      await startMain(serverLink, 'identity refresh', { identityPrompt: 'Refresh identity v1.' });
      expect(await promptAfterSend(serverLink, sessionName, 'cmd-identity-refresh-1')).toContain('Refresh identity v1.');

      await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: identityKey(sessionName), content: 'Refresh identity v2.', source: 'web', skipReport: true });
      handleWebCommand({ type: 'session.identity.refresh', sessionName, commandId: 'identity-refresh-cmd' }, serverLink);
      await waitForCondition(() => serverLink.send.mock.calls.some((call: any[]) => call[0]?.commandId === 'identity-refresh-cmd' && call[0]?.status === 'ok'));
      const next = await promptAfterSend(serverLink, sessionName, 'cmd-identity-refresh-2');
      expect(next).toContain('Refresh identity v2.');
      expect(next).not.toContain('Refresh identity v1.');
      expect(mocks.store.get(sessionName)!.appliedIdentityHash).toBeDefined();
      expect(JSON.stringify(mocks.store.get(sessionName))).not.toContain('Refresh identity');
    });

    it('a session started WITHOUT an identity still gets the user-scope identity in its first prompt', async () => {
      const serverLink = { send: vi.fn() } as any;
      track('user', '');
      await putLocalSessionIdentityProfile({ scope: 'user', scopeKey: '', content: 'User-wide identity: answer in Chinese.', source: 'web', skipReport: true });
      const sessionName = await startMain(serverLink, 'identity user scope');
      expect(await promptAfterSend(serverLink, sessionName, 'cmd-identity-user-1')).toContain('User-wide identity: answer in Chinese.');
      expect(JSON.stringify(mocks.store.get(sessionName))).not.toContain('User-wide identity');
    });

    it('a session started with no identity anywhere has none, and the launch is not disturbed', async () => {
      const serverLink = { send: vi.fn() } as any;
      const sessionName = await startMain(serverLink, 'identity none');
      const prompt = await promptAfterSend(serverLink, sessionName, 'cmd-identity-none-1');
      expect(prompt).not.toContain('<imcodes-agent-identity>');
      expect(mocks.store.get(sessionName)!.appliedIdentityHash).toBeUndefined();
    });

    it('a sub-session gets its SESSION-scope identity at start and after a restart, like a main session', async () => {
      const serverLink = { send: vi.fn() } as any;
      const sessionName = 'deck_sub_identity_sub';
      track('session', identityKey(sessionName));
      await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: identityKey(sessionName), content: 'Sub-session identity v1.', source: 'web', skipReport: true });
      handleWebCommand({ type: 'subsession.start', id: 'identity_sub', sessionType: 'claude-code-sdk', cwd: '/tmp/identity-sub-e2e', parentSession: 'deck_parent_brain' }, serverLink);
      await flushAsync();
      await waitForCondition(() => !!mocks.store.get(sessionName));
      expect(await promptAfterSend(serverLink, sessionName, 'cmd-identity-sub-1')).toContain('Sub-session identity v1.');
      expect(JSON.stringify(mocks.store.get(sessionName))).not.toContain('Sub-session identity');

      await putLocalSessionIdentityProfile({ scope: 'session', scopeKey: identityKey(sessionName), content: 'Sub-session identity v2.', source: 'web', skipReport: true });
      await restartAndWait(serverLink, sessionName, { type: 'subsession.restart' });
      const afterRestart = await promptAfterSend(serverLink, sessionName, 'cmd-identity-sub-2');
      expect(afterRestart).toContain('Sub-session identity v2.');
      expect(afterRestart).not.toContain('Sub-session identity v1.');
    });

    it('an identity that cannot be saved to the store does not stop the session from starting with it', async () => {
      const serverLink = { send: vi.fn() } as any;
      const localStore = await import('../../src/daemon/session-identity-local-store.js');
      const spy = vi.spyOn(localStore, 'putLocalSessionIdentityProfile').mockRejectedValue(new Error('disk full'));
      try {
        const sessionName = await startMain(serverLink, 'identity unsaved', { identityPrompt: 'Unsaved identity: first run only.' });
        expect(await promptAfterSend(serverLink, sessionName, 'cmd-identity-unsaved-1')).toContain('Unsaved identity: first run only.');
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('starts a selected compatible model without duplicating the CC preset', async () => {
    const serverLink = { send: vi.fn() } as any;

    handleWebCommand({
      type: 'session.start',
      project: 'ccsdk minimax',
      dir: '/tmp/ccsdk-minimax-e2e',
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
      requestedModel: 'MiniMax-M3',
    }, serverLink);
    await flushAsync();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const sessionName = 'deck_ccsdk_minimax_brain';
    await waitForCondition(() => !!mocks.store.get(sessionName));
    const record = mocks.store.get(sessionName);
    expect(record?.ccPreset).toBe('MiniMax');

    handleWebCommand({ type: 'session.send', session: sessionName, text: 'hello', commandId: 'cmd-ccsdk-minimax' }, serverLink);
    await flushAsync();

    const claudeCall = mocks.claudeCalls.at(-1);
    expect(claudeCall?.options.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
      ANTHROPIC_API_KEY: expect.any(String),
      ANTHROPIC_MODEL: 'MiniMax-M3',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'MiniMax-M3',
    });
    expect(claudeCall?.options.model).toBe('MiniMax-M3');
    expect(claudePresetAppend(claudeCall?.options)).toContain('Authoritative runtime model: MiniMax-M3.');
  });

  it('switches among discovered models inside one CC preset for later turns', async () => {
    const serverLink = { send: vi.fn() } as any;

    handleWebCommand({
      type: 'session.start',
      project: 'ccsdk minimax model',
      dir: '/tmp/ccsdk-minimax-model-e2e',
      agentType: 'claude-code-sdk',
      ccPreset: 'MiniMax',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => !!mocks.store.get('deck_ccsdk_minimax_model_brain'));

    const sessionName = 'deck_ccsdk_minimax_model_brain';
    await waitForCondition(() => !!getTransportRuntime(sessionName));
    handleWebCommand({ type: 'session.send', session: sessionName, text: '/model MiniMax-M3', commandId: 'cmd-ccsdk-minimax-model' }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.emitted.some((e) => (
      e.session === sessionName
      && e.type === 'assistant.text'
      && e.payload.text === 'Switched model to MiniMax-M3'
    )));
    handleWebCommand({ type: 'session.send', session: sessionName, text: 'hello after switch', commandId: 'cmd-ccsdk-minimax-after-switch' }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.claudeCalls.at(-1)?.options.model === 'MiniMax-M3');

    const record = mocks.store.get(sessionName);
    const usage = mocks.emitted.filter((e) => e.session === sessionName && e.type === 'usage.update' && e.payload.model === 'MiniMax-M3').at(-1);
    expect(record?.modelDisplay).toBe('MiniMax-M3');
    expect(record?.activeModel).toBe('MiniMax-M3');
    expect(usage?.payload.contextWindow).toBe(200000);
    expect(mocks.claudeCalls.at(-1)?.options.model).toBe('MiniMax-M3');
    expect(claudePresetAppend(mocks.claudeCalls.at(-1)?.options)).toContain(
      'Authoritative runtime model: MiniMax-M3.',
    );
    expect(serverLink.send).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'command.ack',
      status: 'error',
    }));
  });

  it('persists and applies cc presets for claude-code-sdk sub-sessions', async () => {
    const serverLink = { send: vi.fn() } as any;

    handleWebCommand({
      type: 'subsession.start',
      id: 'ccsdk_minimax_sub',
      sessionType: 'claude-code-sdk',
      cwd: '/tmp/ccsdk-minimax-sub-e2e',
      parentSession: 'deck_parent_brain',
      ccPreset: 'MiniMax',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => serverLink.send.mock.calls.length > 0);

    const sessionName = 'deck_sub_ccsdk_minimax_sub';
    const record = mocks.store.get(sessionName);
    expect(record?.ccPreset).toBe('MiniMax');
    expect(serverLink.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'subsession.sync',
      id: 'ccsdk_minimax_sub',
      ccPresetId: 'MiniMax',
    }));

    handleWebCommand({ type: 'session.send', session: sessionName, text: 'hello', commandId: 'cmd-ccsdk-minimax-sub' }, serverLink);
    await flushAsync();

    const claudeCall = mocks.claudeCalls.at(-1);
    const stableEventId = `transport:${sessionName}:msg-cc-e2e`;
    const streaming = mocks.emitted.filter((e) => e.session === sessionName && e.type === 'assistant.text' && e.payload.streaming === true);
    const final = mocks.emitted.find((e) => e.session === sessionName && e.type === 'assistant.text' && e.payload.streaming === false);
    expect(claudeCall?.options.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
      ANTHROPIC_API_KEY: expect.any(String),
      ANTHROPIC_MODEL: 'MiniMax-M2.7',
    });
    expect(claudeCall?.options.model).toBe('MiniMax-M2.7');
    expect(claudePresetAppend(claudeCall?.options)).toContain('Authoritative runtime model: MiniMax-M2.7.');
    expect(streaming.map((e) => e.payload.text)).toEqual(['Claude']);
    expect(streaming[0]?.opts?.eventId).toBe(stableEventId);
    expect(final?.payload.text).toBe('Claude: hello');
    expect(final?.opts?.eventId).toBe(stableEventId);
  });

  beforeEach(async () => {
    sharedContextTempDir = await createIsolatedSharedContextDb('sdk-transport-flow');
    vi.stubEnv('IMCODES_TRANSPORT_QUEUE_DB_PATH', join(sharedContextTempDir, 'transport-queue.sqlite'));
    resetTransportQueueStoreForTests();
    mocks.store.clear();
    mocks.emitted.length = 0;
    mocks.claudeCalls.length = 0;
    mocks.codexCalls.length = 0;
    mocks.protocolCalls.length = 0;
    mocks.holdCodexTurn = false;
    mocks.holdClaudeQuery = false;
    mocks.holdClaudeForStop = false;
    mocks.claudeInputs.length = 0;
    mocks.claudeAppendCount = 2;
    mocks.releaseClaudeQuery = undefined;
    mocks.claudeInterrupts = 0;
    mocks.refuseSteer = false;
    mocks.refuseSteerText = undefined;
    mocks.holdSteerText = undefined;
    mocks.holdSteer = false;
    mocks.releaseSteer = undefined;
    mocks.acceptCodexTurn = undefined;
    mocks.finishCodexTurn = undefined;
  });

  afterEach(async () => {
    await disconnectAll();
    resetTransportQueueStoreForTests();
    vi.unstubAllEnvs();
    await cleanupIsolatedSharedContextDb(sharedContextTempDir);
    vi.clearAllMocks();
  });

  it.each([undefined, MEMORY_MCP_SEND_DELIVERY_MODES.APPEND])('dispatches inter-session native append through live Codex protocol before turn completion (%s)', async (deliveryMode) => {
    mocks.holdCodexTurn = true;
    await launchSession({ name: SESSION_CX, projectName: 'cxsdk', role: 'brain', agentType: 'codex-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CX)!;
    runtime.send('foreground 原回合', 'native-foreground');
    await waitForCondition(() => !!mocks.acceptCodexTurn);
    const target = mocks.store.get(SESSION_CX) as any;
    const beforeAccepted = await dispatchSessionMessage(target, '第一条\n中文消息', { messageId: 'native-B', deliveryMode });
    expect(beforeAccepted).toBe('queued');
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/steer')).toHaveLength(0);
    expect(mocks.emitted.some((event) => event.type === 'user.message' && event.payload.clientMessageId === 'native-B')).toBe(false);
    mocks.acceptCodexTurn!();
    await waitForCondition(() => mocks.protocolCalls.some((call) => call.method === 'turn/steer'));
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'native-B'));
    expect(runtime.hasActiveTurnWork()).toBe(true);
    expect(mocks.protocolCalls.find((call) => call.method === 'turn/steer')).toMatchObject({ params: {
      expectedTurnId: 'turn-codex-e2e', input: [{ type: 'text', text: '第一条\n中文消息' }],
    } });
    expect(mocks.emitted.filter((event) => event.type === 'user.message' && event.payload.clientMessageId === 'native-B')).toHaveLength(1);
    await dispatchSessionMessage(target, 'explicit idle FIFO', { messageId: 'native-Q', deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE });
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['native-Q']);
    await dispatchSessionMessage(target, '第二条 tool-active', { messageId: 'native-C', deliveryMode });
    await waitForCondition(() => mocks.protocolCalls.filter((call) => call.method === 'turn/steer').length === 2);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(0);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['native-Q']);
    mocks.holdCodexTurn = false;
    mocks.finishCodexTurn!();
    await waitForCondition(() => mocks.protocolCalls.filter((call) => call.method === 'turn/start').length === 2);
    expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'native-Q')).toBe(true);
  });

  it.each(['codex-sdk', 'claude-code-sdk'].flatMap((agentType) => [0, 1, 2].map((position) => ({ agentType, position }))))(
    'mixed command at $position reaches $agentType protocol in the original turn, not one idle FIFO', async ({ agentType, position }) => {
      const codex = agentType === 'codex-sdk';
      const name = codex ? SESSION_CX : SESSION_CC;
      mocks.holdCodexTurn = codex;
      mocks.holdClaudeQuery = !codex;
      const texts = ['普通第一条\n中文', '普通后续'];
      texts.splice(position, 0, 'command 原文\n  不改缩进');
      const expected = position === 0 ? [texts[0], texts.slice(1).join('\n\n')]
        : position === 2 ? [texts.slice(0, 2).join('\n\n'), texts[2]] : texts;
      mocks.claudeAppendCount = expected.length;
      await launchSession({ name, projectName: codex ? 'cxsdk' : 'ccsdk', role: 'brain', agentType: agentType as any, projectDir: sharedContextTempDir });
      const runtime = getTransportRuntime(name)!;
      runtime.send('foreground', 'mixed-protocol-A');
      if (codex) { await waitForCondition(() => !!mocks.acceptCodexTurn); mocks.acceptCodexTurn!(); }
      await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(name, 'mixed-protocol-A'));
      const target = mocks.store.get(name) as any;
      // The explicit FIFO is manually appended as a mixed selection. The
      // command marker must survive dispatch and remain a distinct native input.
      for (const [index, text] of texts.entries()) await dispatchSessionMessage(target, text, {
        messageId: `mixed-protocol-${index}`, deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE,
        ...(index === position ? { command: true } : {}),
      });
      expect(JSON.parse(getTransportQueueStore().readPrivateDispatchMaterial(name, `mixed-protocol-${position}`, runtime.recipientIdentity)!)).toMatchObject({ commandMode: true });
      const result = await runtime.appendPendingMessagesToActiveTurn(['mixed-protocol-0', 'mixed-protocol-1', 'mixed-protocol-2'], 'mixed-protocol-append');
      expect(result.status).toBe('delivered');
      if (codex) {
        expect(mocks.protocolCalls.filter((call) => call.method === 'turn/steer').map((call) => call.params?.input[0].text)).toEqual(expected);
        expect(mocks.protocolCalls.filter((call) => call.method === 'turn/steer').every((call) => call.params?.expectedTurnId === 'turn-codex-e2e')).toBe(true);
        expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
        expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(0);
      } else {
        await waitForCondition(() => mocks.claudeInputs.length === 1 + expected.length);
        expect(mocks.claudeInputs.slice(1).map((input) => input.message.content)).toEqual(expected);
        expect(mocks.claudeInputs.slice(1).every((input) => input.priority === 'next')).toBe(true);
        expect(mocks.claudeCalls).toHaveLength(1);
        expect(mocks.claudeInterrupts).toBe(0);
      }
      expect(runtime.hasActiveTurnWork()).toBe(true);
      expect(runtime.pendingEntries).toEqual([]);
      for (let index = 0; index < 3; index++) {
        const id = `mixed-protocol-${index}`;
        expect(getTransportQueueStore().hasDeliveryTombstone(name, id)).toBe(true);
        expect(mocks.emitted.filter((event) => event.type === 'user.message' && event.payload.clientMessageId === id)).toHaveLength(1);
      }
      if (codex) { mocks.holdCodexTurn = false; mocks.finishCodexTurn!(); }
      else { await waitForCondition(() => !!mocks.releaseClaudeQuery); mocks.holdClaudeQuery = false; mocks.releaseClaudeQuery!(); }
    },
  );

  it.each(['codex-sdk', 'claude-code-sdk'])('default MCP command append reaches %s current native input verbatim', async (agentType) => {
    const codex = agentType === 'codex-sdk';
    const name = codex ? SESSION_CX : SESSION_CC;
    mocks.holdCodexTurn = codex;
    mocks.holdClaudeQuery = !codex;
    mocks.claudeAppendCount = 1;
    await launchSession({ name, projectName: codex ? 'cxsdk' : 'ccsdk', role: 'brain', agentType: agentType as any, projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(name)!;
    runtime.send('foreground', 'command-protocol-A');
    if (codex) { await waitForCondition(() => !!mocks.acceptCodexTurn); mocks.acceptCodexTurn!(); }
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(name, 'command-protocol-A'));
    const raw = 'command 中文\n  原样缩进';
    expect(await dispatchSessionMessage(mocks.store.get(name) as any, raw, { messageId: 'command-protocol-B', command: true })).toBe('queued');
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(name, 'command-protocol-B'));
    if (codex) {
      expect(mocks.protocolCalls.filter((call) => call.method === 'turn/steer')).toMatchObject([{ params: { expectedTurnId: 'turn-codex-e2e', input: [{ type: 'text', text: raw }] } }]);
      expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(0);
      mocks.holdCodexTurn = false; mocks.finishCodexTurn!();
    } else {
      await waitForCondition(() => mocks.claudeInputs.length === 2 && !!mocks.releaseClaudeQuery);
      expect(mocks.claudeInputs[1]).toMatchObject({ message: { content: raw }, priority: 'next' });
      expect(mocks.claudeInterrupts).toBe(0);
      mocks.holdClaudeQuery = false; mocks.releaseClaudeQuery!();
    }
    expect(mocks.emitted.filter((event) => event.type === 'user.message' && event.payload.clientMessageId === 'command-protocol-B')).toHaveLength(1);
  });

  it('a delayed refused command reports partial protocol/UI facts without parking later ordinary append', async () => {
    mocks.holdCodexTurn = true;
    mocks.refuseSteerText = 'refused raw command';
    mocks.holdSteerText = 'refused raw command';
    await launchSession({ name: SESSION_CX, projectName: 'cxsdk', role: 'brain', agentType: 'codex-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CX)!;
    runtime.send('foreground', 'partial-protocol-A');
    await waitForCondition(() => !!mocks.acceptCodexTurn); mocks.acceptCodexTurn!();
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'partial-protocol-A'));
    const target = mocks.store.get(SESSION_CX) as any;
    for (const [id, text] of [['before', 'ordinary before'], ['cmd', 'refused raw command'], ['after', 'ordinary after']]) {
      await dispatchSessionMessage(target, text!, { messageId: id!, deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE, ...(id === 'cmd' ? { command: true } : {}) });
    }
    const link = { send: vi.fn() } as any;
    handleWebCommand({ type: TRANSPORT_QUEUE_COMMANDS.APPEND_MESSAGES, sessionName: SESSION_CX, commandId: 'partial-protocol-click', clientMessageIds: ['before', 'cmd', 'after'] }, link);
    await waitForCondition(() => !!mocks.releaseSteer);
    expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'before')).toBe(true);
    expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'cmd')).toBe(false);
    expect(link.send.mock.calls.some(([frame]) => frame.commandId === 'partial-protocol-click' && frame.status === 'accepted')).toBe(false);
    mocks.releaseSteer!();
    await waitForCondition(() => link.send.mock.calls.some(([frame]) => frame.commandId === 'partial-protocol-click' && frame.status === 'error'));
    const ack = link.send.mock.calls.find(([frame]) => frame.commandId === 'partial-protocol-click' && frame.status === 'error')[0];
    expect(ack).toMatchObject({ queueReconcilesCommandId: 'partial-protocol-click', pendingMessageEntries: [{ clientMessageId: 'cmd', text: 'refused raw command', appendFallbackReason: 'unsupported' }] });
    expect(ack.pendingMessageEntries).toHaveLength(1);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/steer').map((call) => call.params?.input[0].text)).toEqual(['ordinary before', 'refused raw command', 'ordinary after']);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(0);
    for (const id of ['before', 'after']) expect(mocks.emitted.filter((event) => event.type === 'user.message' && event.payload.clientMessageId === id)).toHaveLength(1);
    mocks.holdCodexTurn = false; mocks.finishCodexTurn!();
  });

  it('does not strand a later real Codex steer behind a refused same-owner append admission', async () => {
    mocks.holdCodexTurn = true;
    await launchSession({ name: SESSION_CX, projectName: 'cxsdk', role: 'brain', agentType: 'codex-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CX)!;
    runtime.send('foreground', 'refusal-protocol-A');
    await waitForCondition(() => !!mocks.acceptCodexTurn);
    mocks.acceptCodexTurn!();
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'refusal-protocol-A'));
    mocks.refuseSteer = true;
    mocks.holdSteer = true;
    const target = mocks.store.get(SESSION_CX) as any;
    await dispatchSessionMessage(target, 'refused B', { messageId: 'refusal-protocol-B' });
    await waitForCondition(() => !!mocks.releaseSteer);
    await dispatchSessionMessage(target, 'later C', { messageId: 'refusal-protocol-C' });
    mocks.holdSteer = false;
    mocks.refuseSteer = false;
    mocks.refuseSteerText = undefined;
    mocks.holdSteerText = undefined;
    mocks.releaseSteer!();
    await waitForCondition(() => mocks.protocolCalls.filter((call) => call.method === 'turn/steer').length === 2);
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'refusal-protocol-C'));
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['refusal-protocol-B']);
    expect(getTransportQueueStore().readSnapshot(SESSION_CX).pendingMessageEntries[0]).toMatchObject({ appendFallbackReason: 'unsupported' });
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(0);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    mocks.holdCodexTurn = false;
    mocks.finishCodexTurn!();
  });

  it.each([DAEMON_COMMAND_TYPES.SESSION_CANCEL, '/stop'] as const)('Stop keeps its terminal barrier after later ordinary %s receipts', async (ordinary) => {
    mocks.holdCodexTurn = true;
    mocks.refuseSteer = true;
    await launchSession({ name: SESSION_CX, projectName: 'cxsdk', role: 'brain', agentType: 'codex-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CX)!;
    runtime.send('foreground', 'stop-terminal-A');
    await waitForCondition(() => !!mocks.acceptCodexTurn);
    mocks.acceptCodexTurn!();
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'stop-terminal-A'));
    runtime.send('retained B', 'stop-terminal-B');
    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sessionName: SESSION_CX, commandId: 'stop-terminal-click', stopAndSendPendingMessageIds: ['stop-terminal-B'] }, serverLink);
    await waitForCondition(() => serverLink.send.mock.calls.some(([frame]) => frame.type === 'command.ack' && frame.commandId === 'stop-terminal-click' && frame.status === 'error'), 8_000);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(1);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-terminal-B']);
    expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'stop-terminal-B')).toBe(false);
    expect(runtime.cancelStaleActiveTurnWithPending({ nowMs: Date.now() + 3_600_000, staleMs: 1 })).toBe(false);
    for (let index = 0; index < 2; index++) {
      const commandId = `stop-terminal-ordinary-${index}`;
      handleWebCommand(ordinary === '/stop'
        ? { type: SHARE_BROWSER_COMMANDS.SESSION_SEND, session: SESSION_CX, text: '/stop', commandId }
        : { type: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sessionName: SESSION_CX, commandId }, serverLink);
      await waitForCondition(() => mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt').length === index + 2);
      await flushAsync();
      expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
      expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['stop-terminal-B']);
      expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'stop-terminal-B')).toBe(false);
    }
    mocks.holdCodexTurn = false;
    mocks.finishCodexTurn!();
    await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'stop-terminal-B'));
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(2);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(3);
    await flushAsync();
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(2);
  });

  it('dispatches busy/tool-active Claude append into the current SDK input stream at next safe boundary', async () => {
    mocks.holdClaudeQuery = true;
    await launchSession({ name: SESSION_CC, projectName: 'ccsdk', role: 'brain', agentType: 'claude-code-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CC)!;
    runtime.send('foreground', 'claude-native-A');
    await waitForCondition(() => mocks.claudeInputs.length === 1);
    const target = mocks.store.get(SESSION_CC) as any;
    await dispatchSessionMessage(target, '中文\n第一条', { messageId: 'claude-native-B' });
    await waitForCondition(() => mocks.claudeInputs.length === 2);
    await dispatchSessionMessage(target, 'idle FIFO', { messageId: 'claude-native-Q', deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE });
    await dispatchSessionMessage(target, '第二条', { messageId: 'claude-native-C', deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND });
    await waitForCondition(() => mocks.claudeInputs.length === 3 && !!mocks.releaseClaudeQuery);
    expect(mocks.claudeInputs.slice(1)).toMatchObject([
      { message: { content: '中文\n第一条' }, uuid: 'claude-native-B', priority: 'next' },
      { message: { content: '第二条' }, uuid: 'claude-native-C', priority: 'next' },
    ]);
    expect(mocks.claudeCalls).toHaveLength(1);
    expect(mocks.claudeInterrupts).toBe(0);
    expect(runtime.hasActiveTurnWork()).toBe(true);
    expect(runtime.pendingEntries.map((entry) => entry.clientMessageId)).toEqual(['claude-native-Q']);
    mocks.holdClaudeQuery = false;
    mocks.releaseClaudeQuery!();
    await waitForCondition(() => mocks.claudeCalls.length === 2);
  });

  it('Stop on Claude control fallback waits for actual captured query termination, not interrupt receipt', async () => {
    mocks.holdClaudeForStop = true;
    await launchSession({ name: SESSION_CC, projectName: 'ccsdk', role: 'brain', agentType: 'claude-code-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CC)!;
    runtime.send('foreground', 'stop-claude-A');
    await waitForCondition(() => !!mocks.releaseClaudeQuery && getTransportQueueStore().hasDeliveryTombstone(SESSION_CC, 'stop-claude-A'));
    runtime.send('/compact', 'stop-claude-B');
    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sessionName: SESSION_CC, commandId: 'stop-claude-click', stopAndSendPendingMessageIds: ['stop-claude-B'] }, serverLink);
    await waitForCondition(() => mocks.claudeInterrupts === 1);
    expect(mocks.claudeCalls).toHaveLength(1);
    expect(serverLink.send.mock.calls.some(([frame]) => frame.type === 'command.ack' && frame.commandId === 'stop-claude-click' && frame.status === 'accepted')).toBe(false);
    mocks.holdClaudeForStop = false;
    mocks.releaseClaudeQuery!();
    await waitForCondition(() => serverLink.send.mock.calls.some(([frame]) => frame.type === 'command.ack' && frame.commandId === 'stop-claude-click' && frame.stopQueueOutcome === 'stopped_and_dispatched'));
    await waitForCondition(() => mocks.claudeCalls.length === 2);
    expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CC, 'stop-claude-B')).toBe(true);
    expect(mocks.claudeInterrupts).toBe(1);
  });

  it.each([true, false])('Stop waits for Codex terminal proof across acceptance/refusal, retaining original ids (preaccept=%s)', async (preaccept) => {
    mocks.holdCodexTurn = true;
    mocks.refuseSteer = true;
    await launchSession({ name: SESSION_CX, projectName: 'cxsdk', role: 'brain', agentType: 'codex-sdk', projectDir: sharedContextTempDir });
    const runtime = getTransportRuntime(SESSION_CX)!;
    runtime.send('foreground', 'stop-protocol-A');
    await waitForCondition(() => !!mocks.acceptCodexTurn);
    mocks.acceptCodexTurn!();
    await waitForCondition(() => mocks.emitted.some((event) => event.session === SESSION_CX && event.type === 'tool.call'));
    if (!preaccept) await waitForCondition(() => getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'stop-protocol-A'));
    runtime.send('pending 原消息', 'stop-protocol-B', undefined, undefined, { deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.QUEUE });
    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: DAEMON_COMMAND_TYPES.SESSION_CANCEL, sessionName: SESSION_CX, commandId: 'stop-protocol-click', stopAndSendPendingMessageIds: ['stop-protocol-B'] }, serverLink);
    await waitForCondition(() => mocks.protocolCalls.some((call) => call.method === 'turn/interrupt'));
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/start')).toHaveLength(1);
    expect(serverLink.send.mock.calls.some(([frame]) => frame.type === 'command.ack' && frame.commandId === 'stop-protocol-click' && frame.status === 'accepted')).toBe(false);
    mocks.holdCodexTurn = false;
    mocks.finishCodexTurn!();
    await waitForCondition(() => serverLink.send.mock.calls.some(([frame]) => frame.type === 'command.ack' && frame.commandId === 'stop-protocol-click' && frame.stopQueueOutcome === 'stopped_and_dispatched'));

    await waitForCondition(() => mocks.protocolCalls.filter((call) => call.method === 'turn/start').length === 2);
    expect(mocks.protocolCalls.filter((call) => call.method === 'turn/interrupt')).toHaveLength(1);
    expect(getTransportQueueStore().hasDeliveryTombstone(SESSION_CX, 'stop-protocol-B')).toBe(true);
  });

  it('launches claude-code-sdk session and emits streaming + final transport timeline events', async () => {
    await launchSession({
      name: SESSION_CC,
      projectName: 'ccsdk',
      role: 'brain',
      agentType: 'claude-code-sdk',
      projectDir: '/tmp/ccsdk-e2e',
      extraEnv: { ANTHROPIC_BASE_URL: 'https://example.invalid' },
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({ type: 'session.send', session: SESSION_CC, text: 'hello', commandId: 'cmd-ccsdk-e2e' }, serverLink);
    await flushAsync();

    const record = mocks.store.get(SESSION_CC);
    expect(record?.runtimeType).toBe('transport');
    expect(record?.providerId).toBe('claude-code-sdk');
    expect(record?.ccSessionId).toBeTruthy();

    const stableEventId = `transport:${SESSION_CC}:msg-cc-e2e`;
    const streaming = mocks.emitted.filter((e) => e.session === SESSION_CC && e.type === 'assistant.text' && e.payload.streaming === true);
    const final = mocks.emitted.find((e) => e.session === SESSION_CC && e.type === 'assistant.text' && e.payload.streaming === false);
    const usage = mocks.emitted.find((e) => e.session === SESSION_CC && e.type === 'usage.update');
    const ack = mocks.emitted.find((e) => e.session === SESSION_CC && e.type === 'command.ack');
    const toolCall = mocks.emitted.find((e) => e.session === SESSION_CC && e.type === 'tool.call');
    const toolResult = mocks.emitted.find((e) => e.session === SESSION_CC && e.type === 'tool.result');
    const claudeCall = mocks.claudeCalls.at(-1);

    expect(streaming.map((e) => e.payload.text)).toEqual(['Claude']);
    expect(streaming[0]?.opts?.eventId).toBe(stableEventId);
    expect(final?.payload.text).toBe('Claude: hello');
    expect(final?.opts?.eventId).toBe(stableEventId);
    expect(usage?.payload.model).toBe('claude-sonnet-4-6');
    expect(toolCall?.payload.tool).toBe('Read');
    expect(toolResult?.payload).toEqual(expect.objectContaining({
      detail: expect.objectContaining({ kind: 'tool_use_complete' }),
    }));
    expect(claudeCall?.options.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://example.invalid' });
    expectMemoryMcpEnv(claudeCall?.options.mcpServers, {
      sessionName: SESSION_CC,
      projectName: 'ccsdk',
    });
    expect(ack?.payload.status).toBe('accepted');
  });

  it('launches codex-sdk session and emits startup memory.context for transport bootstrap', async () => {
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'sdk-cxsdk-startup-repo',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-cxsdk-startup'],
      summary: 'Seeded transport startup memory for e2e observability',
      content: { kind: 'startup' },
      createdAt: Date.now() - 1_000,
      updatedAt: Date.now(),
    });

    await launchSession({
      name: SESSION_CX,
      projectName: 'cxsdk',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-e2e',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'personal',
          projectId: 'sdk-cxsdk-startup-repo',
        },
      },
    });

    // The "Historical context · injected" card is now emitted at the same
    // commit boundary as the persisted `startupMemoryInjected` flag — i.e.
    // when the first turn actually carries the preamble to the provider.
    // Launch alone is no longer enough, so send a message to trigger it.
    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.send',
      session: SESSION_CX,
      text: 'Surface the seeded startup memory through the first turn',
      commandId: 'cmd-cxsdk-startup',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.emitted.some((event) => event.session === SESSION_CX && event.type === 'memory.context' && event.payload.reason === 'startup'));

    const startupMemoryEvent = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'memory.context' && e.payload.reason === 'startup');

    expect(startupMemoryEvent).toEqual(expect.objectContaining({
      session: SESSION_CX,
      type: 'memory.context',
      payload: expect.objectContaining({
        reason: 'startup',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: expect.stringMatching(/^(message-preamble|normalized-payload|degraded-message-side)$/),
        injectedText: expect.stringContaining('# Recent project memory'),
        items: expect.arrayContaining([
          expect.objectContaining({
            projectId: 'sdk-cxsdk-startup-repo',
            summary: 'Seeded transport startup memory for e2e observability',
          }),
        ]),
      }),
    }));
  });

  it('launches codex-sdk session and surfaces transport memory recall through timeline evidence', async () => {
    writeProcessedProjection({
      namespace: {
        scope: 'personal',
        projectId: 'sdk-cxsdk-recall-repo',
      },
      class: 'recent_summary',
      sourceEventIds: ['evt-cxsdk-recall'],
      summary: 'Fixed transport recall latency by emitting explicit memory.context cards',
      content: { kind: 'recall' },
      createdAt: Date.now() - 1_000,
      updatedAt: Date.now(),
    });

    await launchSession({
      name: SESSION_CX,
      projectName: 'cxsdk',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-e2e',
      transportConfig: {
        sharedContextNamespace: {
          scope: 'personal',
          projectId: 'sdk-cxsdk-recall-repo',
        },
      },
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.send',
      session: SESSION_CX,
      text: 'Please recall recent transport memory around recall runtime',
      commandId: 'cmd-cxsdk-recall',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.emitted.some((event) => event.session === SESSION_CX && event.type === 'memory.context' && event.payload.reason === 'message'));

    const record = mocks.store.get(SESSION_CX);
    expect(record?.runtimeType).toBe('transport');
    expect(record?.providerId).toBe('codex-sdk');
    expect(record?.contextNamespace).toEqual({ scope: 'personal', projectId: 'sdk-cxsdk-recall-repo' });
    expect(record?.contextNamespaceDiagnostics).toEqual(['namespace:explicit']);
    expect(record?.contextLocalProcessedFreshness).toBe('fresh');

    const recallMemoryEvent = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'memory.context' && e.payload.reason === 'message');
    expect(recallMemoryEvent).toEqual(expect.objectContaining({
      session: SESSION_CX,
      type: 'memory.context',
      payload: expect.objectContaining({
        reason: 'message',
        runtimeFamily: 'transport',
        authoritySource: 'processed_local',
        sourceKind: 'local_processed',
        injectionSurface: expect.stringMatching(/^(normalized-payload|degraded-message-side)$/),
        relatedToEventId: 'transport-user:cmd-cxsdk-recall',
        query: 'Please recall recent transport memory around recall runtime',
        items: expect.arrayContaining([
          expect.objectContaining({
            projectId: 'sdk-cxsdk-recall-repo',
            summary: 'Fixed transport recall latency by emitting explicit memory.context cards',
          }),
        ]),
      }),
    }));
  });

  it('launches codex-sdk session and emits final/tool timeline events with learned thread id', async () => {
    await launchSession({
      name: SESSION_CX,
      projectName: 'cxsdk',
      role: 'brain',
      agentType: 'codex-sdk',
      projectDir: '/tmp/cxsdk-e2e',
    });

    const serverLink = { send: vi.fn() } as any;
    handleWebCommand({
      type: 'session.send',
      session: SESSION_CX,
      text: 'hello',
      commandId: 'cmd-cxsdk-e2e',
    }, serverLink);
    await flushAsync();
    await waitForCondition(() => mocks.store.get(SESSION_CX)?.codexSessionId === 'thread-codex-e2e');
    // The thread id arrives on thread.started, which PRECEDES every item this
    // test then asserts. Waiting only for the id returns in the window before
    // the turn has produced anything, and the assertions below read an empty
    // timeline -- invisible on an idle machine, wide open on a loaded runner.
    // Wait for the settled final message, which is the last thing the turn
    // emits.
    await waitForCondition(() => mocks.emitted.some((e) => e.session === SESSION_CX
      && e.type === 'assistant.text'
      && e.payload.streaming === false));

    const record = mocks.store.get(SESSION_CX);
    expect(record?.runtimeType).toBe('transport');
    expect(record?.providerId).toBe('codex-sdk');
    expect(record?.contextNamespace).toMatchObject({ scope: 'personal' });
    expect(record?.contextNamespaceDiagnostics).toBeTruthy();
    expect(record?.codexSessionId).toBe('thread-codex-e2e');

    const streaming = mocks.emitted.filter((e) => e.session === SESSION_CX && e.type === 'assistant.text' && e.payload.streaming === true);
    const final = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'assistant.text' && e.payload.streaming === false);
    const usage = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'usage.update');
    const toolCall = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'tool.call');
    const toolResult = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'tool.result');
    const ack = mocks.emitted.find((e) => e.session === SESSION_CX && e.type === 'command.ack');

    expect(streaming.map((e) => e.payload.text)).toEqual(['Codex']);
    expect(streaming[0]?.opts?.eventId).toBe(`transport:${SESSION_CX}:msg-codex-e2e`);
    expect(final?.payload.text).toBe('Codex: hello');
    expect(final?.opts?.eventId).toBe(`transport:${SESSION_CX}:msg-codex-e2e`);
    expect(usage?.payload.inputTokens).toBe(5);
    expect(usage?.payload.cacheTokens).toBe(2);
    expect(Number(usage?.payload.inputTokens) + Number(usage?.payload.cacheTokens)).toBe(7);
    expect(usage?.payload.contextWindow).toBe(1000000);
    expect(usage?.payload.contextWindowSource).toBe('provider');
    expect(toolCall?.payload.tool).toBe('Bash');
    expect(toolResult?.payload.output).toBe('hi\n');
    expect(ack?.payload.status).toBe('accepted');

    const codexStart = mocks.codexCalls.find((call) => call.mode === 'start');
    expectMemoryMcpEnv((codexStart?.options.config as Record<string, any> | undefined)?.mcp_servers, {
      sessionName: SESSION_CX,
      projectName: 'cxsdk',
    });
  });
});
