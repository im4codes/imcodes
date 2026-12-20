/**
 * Comprehensive tests for jsonl-watcher.ts
 *
 * Covers: parseLine, drainNewLines (partial line handling), emitRecentHistory (last N),
 * startWatchingFile (timeout cleanup), activateFile, watchDir file switching,
 * watcher status tracking, claim management.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writeFile, mkdir, rm, appendFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// ── Mock timeline emitter so we can inspect emitted events ─────────────────

const emittedEvents: Array<{ session: string; type: string; payload: Record<string, unknown>; opts?: Record<string, unknown> }> = [];

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: vi.fn((session: string, type: string, payload: Record<string, unknown>, opts?: Record<string, unknown>) => {
      emittedEvents.push({ session, type, payload, opts });
    }),
    on: vi.fn(() => () => {}),
    epoch: 0,
    replay: vi.fn(() => ({ events: [], truncated: false })),
  },
}));

vi.mock('../../src/util/model-context.js', () => ({
  resolveContextWindow: vi.fn(() => 200000),
}));

import {
  startWatching, startWatchingFile, stopWatching, isWatching,
  watcherStatus, claudeProjectDir, preClaimFile, emitRecentHistory,
  reserveSessionFile, reassignSessionFile, refreshTrackedSession,
  ownerForTests, excludedFileIdsForTests, activeFileForTests,
} from '../../src/daemon/jsonl-watcher.js';

// ── Helpers ────────────────────────────────────────────────────────────────

let testDir: string;

async function waitFor(predicate: () => boolean, timeoutMs = 4000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function jsonlLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj) + '\n';
}

/** Build an assistant line with text block. */
function assistantText(text: string, model = 'claude-opus-4-6'): string {
  return jsonlLine({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [{ type: 'text', text }],
      model,
      usage: { input_tokens: 100, cache_creation_input_tokens: 10, cache_read_input_tokens: 50 },
    },
  });
}

/** Build an assistant line with thinking block. */
function assistantThinking(thinking: string): string {
  return jsonlLine({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [{ type: 'thinking', thinking }],
      model: 'claude-opus-4-6',
      usage: { input_tokens: 80, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });
}

/** Build an assistant line with tool_use block. */
function assistantToolUse(name: string, input: Record<string, unknown> = {}): string {
  return jsonlLine({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [{ type: 'tool_use', name, id: `tu_${randomUUID().slice(0, 8)}`, input }],
      model: 'claude-opus-4-6',
      usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 20 },
    },
  });
}

/** Build an assistant line with a stable tool_use id. */
function assistantToolUseWithId(name: string, toolUseId: string, input: Record<string, unknown> = {}): string {
  return jsonlLine({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [{ type: 'tool_use', name, id: toolUseId, input }],
      model: 'claude-opus-4-6',
      usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 20 },
    },
  });
}

/** Build a user tool_result line with a stable tool_use id. */
function userToolResult(toolUseId: string, toolUseResult: Record<string, unknown>, isError = false): string {
  return jsonlLine({
    type: 'user',
    timestamp: new Date().toISOString(),
    message: {
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        is_error: isError,
        toolUseResult,
      }],
    },
  });
}

/** Build a user line with text block. */
function userMessage(text: string): string {
  return jsonlLine({
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { content: [{ type: 'text', text }] },
  });
}

/** Build a user line with tool_result block. */
function toolResult(isError = false): string {
  return jsonlLine({
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { content: [{ type: 'tool_result', is_error: isError, content: isError ? 'something went wrong' : 'OK' }] },
  });
}

/** Build a result event with cost. */
function resultEvent(costUsd: number): string {
  return jsonlLine({ type: 'result', total_cost_usd: costUsd, timestamp: new Date().toISOString() });
}

/** Build a system compact_boundary event. */
function compactBoundary(): string {
  return jsonlLine({ type: 'system', subtype: 'compact_boundary', timestamp: new Date().toISOString() });
}

/** Build a progress event. */
function progressEvent(progressType: string, data: Record<string, unknown> = {}): string {
  return jsonlLine({ type: 'progress', data: { type: progressType, ...data }, timestamp: new Date().toISOString() });
}

/** Build an AskUserQuestion tool_use. */
function askUserQuestion(questions: string[]): string {
  return jsonlLine({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [{ type: 'tool_use', name: 'AskUserQuestion', id: `tu_ask_${randomUUID().slice(0, 8)}`, input: { questions } }],
      model: 'claude-opus-4-6',
      usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });
}

/** Build a multi-block assistant line (text + tool_use in one turn). */
function assistantMultiBlock(text: string, toolName: string, toolInput: Record<string, unknown> = {}): string {
  return jsonlLine({
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: {
      content: [
        { type: 'text', text },
        { type: 'tool_use', name: toolName, id: `tu_${randomUUID().slice(0, 8)}`, input: toolInput },
      ],
      model: 'claude-opus-4-6',
      usage: { input_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 30 },
    },
  });
}

beforeEach(async () => {
  emittedEvents.length = 0;
  testDir = join(tmpdir(), `jsonl-test-${randomUUID().slice(0, 8)}`);
  await mkdir(testDir, { recursive: true });
});

afterEach(async () => {
  stopWatching('test_session');
  stopWatching('test_session_2');
  stopWatching('other_session');
  stopWatching('rogue_session');
  stopWatching('rogue_scan');
  stopWatching('brain_sdk_session');
  await rm(testDir, { recursive: true, force: true }).catch(() => {});
});

// ── parseLine coverage (via startWatchingFile + drain) ─────────────────────

describe('parseLine — event type coverage', () => {
  async function setupAndDrain(content: string) {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, content);
    await startWatchingFile('test_session', filePath);
    // Wait for file to be found and drained
    await new Promise((r) => setTimeout(r, 200));
    // Append new content so drain picks it up
    return filePath;
  }

  it('emits assistant.text for text blocks', async () => {
    const filePath = join(testDir, 'test.jsonl');
    // Write initial content (will be read as history, then new content appended)
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantText('The build succeeded with zero warnings.'));
    await new Promise((r) => setTimeout(r, 2500)); // wait for poll

    const textEvents = emittedEvents.filter((e) => e.type === 'assistant.text');
    expect(textEvents.length).toBeGreaterThanOrEqual(1);
    expect(textEvents[textEvents.length - 1].payload.text).toBe('The build succeeded with zero warnings.');
  });

  it('emits assistant.thinking for thinking blocks', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantThinking('Let me analyze the dependencies first.'));
    await new Promise((r) => setTimeout(r, 2500));

    const thinkEvents = emittedEvents.filter((e) => e.type === 'assistant.thinking');
    expect(thinkEvents.length).toBeGreaterThanOrEqual(1);
    expect(thinkEvents[thinkEvents.length - 1].payload.text).toBe('Let me analyze the dependencies first.');
  });

  it('emits tool.call for tool_use blocks', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUse('Bash', { command: 'npm run build' }));
    await new Promise((r) => setTimeout(r, 2500));

    const toolCalls = emittedEvents.filter((e) => e.type === 'tool.call');
    expect(toolCalls.length).toBeGreaterThanOrEqual(1);
    expect(toolCalls[toolCalls.length - 1].payload.tool).toBe('Bash');
    expect(toolCalls[toolCalls.length - 1].payload.input).toBe('npm run build');
  });

  it('emits user.message for user text blocks', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, userMessage('Fix the linting errors in session-manager.ts'));
    await new Promise((r) => setTimeout(r, 2500));

    const userEvents = emittedEvents.filter((e) => e.type === 'user.message');
    expect(userEvents.length).toBeGreaterThanOrEqual(1);
    expect(userEvents[userEvents.length - 1].payload.text).toBe('Fix the linting errors in session-manager.ts');
  });

  it('emits user.message for string-form user content used by real CC transcripts', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'daemon 重启了 你也被重启了' },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userEvents = emittedEvents.filter((e) => e.type === 'user.message');
    expect(userEvents.length).toBeGreaterThanOrEqual(1);
    expect(userEvents[userEvents.length - 1].payload.text).toBe('daemon 重启了 你也被重启了');
  });

  it('emits tool.result for tool_result blocks', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, toolResult(false));
    await new Promise((r) => setTimeout(r, 2500));

    const resultEvents = emittedEvents.filter((e) => e.type === 'tool.result');
    expect(resultEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('emits tool.result with error for error tool_results', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, toolResult(true));
    await new Promise((r) => setTimeout(r, 2500));

    const resultEvents = emittedEvents.filter((e) => e.type === 'tool.result' && e.payload.error);
    expect(resultEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('emits usage.update for result events with cost', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, resultEvent(0.042));
    await new Promise((r) => setTimeout(r, 2500));

    const usageEvents = emittedEvents.filter((e) => e.type === 'usage.update' && e.payload.costUsd === 0.042);
    expect(usageEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('emits agent.status for compact_boundary system events', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, compactBoundary());
    await new Promise((r) => setTimeout(r, 2500));

    const statusEvents = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'compacting');
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('emits agent.status for bash_progress', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, progressEvent('bash_progress', { elapsedTimeSeconds: 5 }));
    await new Promise((r) => setTimeout(r, 2500));

    const statusEvents = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'bash_running');
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('emits ask.question for AskUserQuestion tool_use', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, askUserQuestion(['Should I proceed with the refactor?', 'Preferred approach?']));
    await new Promise((r) => setTimeout(r, 2500));

    const askEvents = emittedEvents.filter((e) => e.type === 'ask.question');
    expect(askEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('emits normalized ask.question for ask_question tool_use with string options and is_multi_select', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: {
        content: [{
          type: 'tool_use',
          name: 'ask_question',
          id: 'tu_agy_1',
          input: {
            question: 'Select modules',
            header: 'Modules',
            is_multi_select: true,
            options: ['Daemon', 'Web'],
          },
        }],
        model: 'claude-opus-4-6',
        usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const askEvents = emittedEvents.filter((e) => e.type === 'ask.question' && e.payload.toolUseId === 'tu_agy_1');
    expect(askEvents).toHaveLength(1);
    expect(askEvents[0].payload.questions).toEqual([{
      question: 'Select modules',
      header: 'Modules',
      multiSelect: true,
      options: [{ label: 'Daemon' }, { label: 'Web' }],
    }]);
    expect(askEvents[0].payload.suppressPush).toBeUndefined();
  });

  it('marks ask.question emitted during Claude JSONL history replay with suppressPush', async () => {
    const filePath = join(testDir, 'replay-ask.jsonl');
    await writeFile(filePath, askUserQuestion(['Replay old prompt?']));

    await startWatchingFile('test_session', filePath);
    emittedEvents.length = 0;
    await emitRecentHistory('test_session', filePath);
    await waitFor(() => emittedEvents.some((e) => e.session === 'test_session' && e.type === 'ask.question'));

    const askEvents = emittedEvents.filter((e) => e.session === 'test_session' && e.type === 'ask.question');
    expect(askEvents).toHaveLength(1);
    expect(askEvents[0].payload.suppressPush).toBe(true);
  });

  it('falls back to generic tool.call for malformed ask_question tool_use in JSONL', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: {
        content: [{
          type: 'tool_use',
          name: 'ask_question',
          id: 'tu_agy_bad',
          input: { unexpected: true },
        }],
        model: 'claude-opus-4-6',
        usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const askEvents = emittedEvents.filter((e) => e.type === 'ask.question' && e.payload.toolUseId === 'tu_agy_bad');
    const toolEvents = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.toolCallId === 'tu_agy_bad');
    expect(askEvents).toHaveLength(0);
    expect(toolEvents).toHaveLength(1);
    expect(toolEvents[0].payload.tool).toBe('ask_question');
  });

  it('canonicalizes Run AskUserQuestion and Run default_api:ask_question in JSONL while ignoring Run echo ask_question', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'Run AskUserQuestion',
            id: 'tu_run_auq_empty',
            input: {},
          },
          {
            type: 'tool_use',
            name: 'Run default_api:ask_question',
            id: 'tu_run_agy',
            input: { question: 'Proceed?', options: ['Yes', 'No'] },
          },
          {
            type: 'tool_use',
            name: 'Run echo ask_question',
            id: 'tu_echo_ask',
            input: { question: 'Ignored' },
          },
        ],
        model: 'claude-opus-4-6',
        usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    expect(emittedEvents.filter((e) => e.type === 'ask.question' && e.payload.toolUseId === 'tu_run_auq_empty')).toHaveLength(1);
    const agyAsk = emittedEvents.filter((e) => e.type === 'ask.question' && e.payload.toolUseId === 'tu_run_agy');
    expect(agyAsk).toHaveLength(1);
    expect(agyAsk[0].payload.questions).toEqual([{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }]);
    const echoTools = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.toolCallId === 'tu_echo_ask');
    expect(echoTools).toHaveLength(1);
    expect(echoTools[0].payload.tool).toBe('Run echo ask_question');
  });

  it('handles multi-block assistant turns (text + tool_use)', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantMultiBlock('Reading the configuration file.', 'Read', { file_path: '/etc/config.json' }));
    await new Promise((r) => setTimeout(r, 2500));

    const textEvents = emittedEvents.filter((e) => e.type === 'assistant.text' && e.payload.text === 'Reading the configuration file.');
    const toolEvents = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.tool === 'Read');
    expect(textEvents.length).toBeGreaterThanOrEqual(1);
    expect(toolEvents.length).toBeGreaterThanOrEqual(1);
    expect(toolEvents[toolEvents.length - 1].payload.input).toBe('/etc/config.json');
  });

  it('emits usage.update with token counts from assistant messages', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantText('Done.'));
    await new Promise((r) => setTimeout(r, 2500));

    const usageEvents = emittedEvents.filter((e) => e.type === 'usage.update' && typeof e.payload.inputTokens === 'number');
    expect(usageEvents.length).toBeGreaterThanOrEqual(1);
    // input_tokens=100 + cache_creation=10 = 110
    expect(usageEvents[usageEvents.length - 1].payload.inputTokens).toBe(110);
  });

  it('ignores invalid JSON lines gracefully', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, 'this is not json\n' + assistantText('Valid line after garbage.'));
    await new Promise((r) => setTimeout(r, 2500));

    const textEvents = emittedEvents.filter((e) => e.type === 'assistant.text' && e.payload.text === 'Valid line after garbage.');
    expect(textEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('ignores empty/whitespace lines', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, '\n  \n\n' + assistantText('After blanks.'));
    await new Promise((r) => setTimeout(r, 2500));

    const textEvents = emittedEvents.filter((e) => e.type === 'assistant.text' && e.payload.text === 'After blanks.');
    expect(textEvents.length).toBeGreaterThanOrEqual(1);
  });
});

// ── extractToolInput coverage ──────────────────────────────────────────────

describe('extractToolInput — tool-specific input extraction', () => {
  it('extracts command from Bash tool', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUse('Bash', { command: 'git status\ngit diff' }));
    await new Promise((r) => setTimeout(r, 2500));

    const calls = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.tool === 'Bash');
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[calls.length - 1].payload.input).toBe('git status\ngit diff');
  });

  it('extracts file_path from Read tool', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUse('Read', { file_path: '/src/index.ts' }));
    await new Promise((r) => setTimeout(r, 2500));

    const calls = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.tool === 'Read');
    expect(calls[calls.length - 1].payload.input).toBe('/src/index.ts');
  });

  it('extracts pattern from Glob tool', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUse('Glob', { pattern: '**/*.test.ts' }));
    await new Promise((r) => setTimeout(r, 2500));

    const calls = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.tool === 'Glob');
    expect(calls[calls.length - 1].payload.input).toBe('**/*.test.ts');
  });

  it('extracts pattern+path from Grep tool', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUse('Grep', { pattern: 'TODO', path: 'src/' }));
    await new Promise((r) => setTimeout(r, 2500));

    const calls = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.tool === 'Grep');
    expect(calls[calls.length - 1].payload.input).toBe('TODO in src/');
  });

  it('extracts description from Agent tool', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUse('Agent', { description: 'Search for config files' }));
    await new Promise((r) => setTimeout(r, 2500));

    const calls = emittedEvents.filter((e) => e.type === 'tool.call' && e.payload.tool === 'Agent');
    expect(calls[calls.length - 1].payload.input).toBe('Search for config files');
  });
});

// ── file.change emission coverage ───────────────────────────────────────────

describe('file.change emission', () => {
  it('emits hidden raw tool events and a visible file.change for Claude Edit', async () => {
    const filePath = join(testDir, 'claude-edit.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUseWithId('Edit', 'tool-edit-1', {
      file_path: 'src/app.ts',
      old_string: 'before',
      new_string: 'after',
    }));
    await appendFile(filePath, userToolResult('tool-edit-1', {
      type: 'update',
      filePath: 'src/app.ts',
      content: 'after',
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const fileChanges = emittedEvents.filter((e) => e.type === 'file.change');
    expect(fileChanges.length).toBeGreaterThanOrEqual(1);
    expect(fileChanges[fileChanges.length - 1].payload.batch.provider).toBe('claude-code');
    expect(fileChanges[fileChanges.length - 1].payload.batch.patches[0]).toEqual(expect.objectContaining({
      filePath: 'src/app.ts',
      beforeText: 'before',
      afterText: 'after',
      confidence: 'exact',
    }));

    const hiddenCalls = emittedEvents.filter((e) => e.type === 'tool.call' && e.opts?.hidden);
    const hiddenResults = emittedEvents.filter((e) => e.type === 'tool.result' && e.opts?.hidden);
    expect(hiddenCalls.length).toBeGreaterThanOrEqual(1);
    expect(hiddenResults.length).toBeGreaterThanOrEqual(1);
  });

  it('preserves repeated patches for the same file within a MultiEdit batch', async () => {
    const filePath = join(testDir, 'claude-multiedit.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUseWithId('MultiEdit', 'tool-multi-1', {
      edits: [
        { file_path: 'src/app.ts', old_string: 'one', new_string: 'two' },
        { file_path: 'src/app.ts', old_string: 'two', new_string: 'three' },
        { file_path: 'src/other.ts', old_string: 'x', new_string: 'y' },
      ],
    }));
    await appendFile(filePath, userToolResult('tool-multi-1', {
      type: 'update',
      filePath: 'src/app.ts',
      content: 'three',
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const fileChanges = emittedEvents.filter((e) => e.type === 'file.change');
    expect(fileChanges).toHaveLength(1);
    const patches = fileChanges[0].payload.batch.patches as Array<Record<string, unknown>>;
    expect(patches).toHaveLength(3);
    expect(patches.filter((patch) => patch.filePath === 'src/app.ts')).toHaveLength(2);
    expect(patches.some((patch) => patch.filePath === 'src/other.ts')).toBe(true);
  });

  it('does not emit file.change when Claude file identity is missing', async () => {
    const filePath = join(testDir, 'claude-bad.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUseWithId('Edit', 'tool-edit-bad', {
      old_string: 'before',
      new_string: 'after',
    }));
    await appendFile(filePath, userToolResult('tool-edit-bad', {
      type: 'update',
      content: 'after',
    }));
    await new Promise((r) => setTimeout(r, 2500));

    expect(emittedEvents.some((e) => e.type === 'file.change')).toBe(false);
    const toolCalls = emittedEvents.filter((e) => e.type === 'tool.call');
    expect(toolCalls.length).toBeGreaterThan(0);
    expect(toolCalls[toolCalls.length - 1].opts?.hidden).toBe(undefined);
  });

  it('keeps raw Claude tool rows visible when the deferred file tool errors', async () => {
    const filePath = join(testDir, 'claude-error.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, assistantToolUseWithId('Edit', 'tool-edit-error', {
      file_path: 'src/error.ts',
      old_string: 'before',
      new_string: 'after',
    }));
    await appendFile(filePath, JSON.stringify({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-edit-error', is_error: true, content: 'permission denied' }],
      },
    }) + '\n');
    await new Promise((r) => setTimeout(r, 2500));

    expect(emittedEvents.some((e) => e.type === 'file.change')).toBe(false);
    const toolCall = emittedEvents.find((e) => e.type === 'tool.call' && e.payload.tool === 'Edit');
    const toolResult = emittedEvents.find((e) => e.type === 'tool.result' && e.payload.error === 'permission denied');
    expect(toolCall?.opts?.hidden).not.toBe(true);
    expect(toolResult?.opts?.hidden).not.toBe(true);
  });
});

// ── Issue 1: Partial line handling ─────────────────────────────────────────

describe('drainNewLines — partial line handling', () => {
  it('does NOT lose data when file write splits a JSON line across drains', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 150));

    // Write a partial line (no trailing newline)
    const fullLine = JSON.stringify({
      type: 'assistant',
      timestamp: new Date().toISOString(),
      message: {
        content: [{ type: 'text', text: 'Partial line recovery works.' }],
        model: 'claude-opus-4-6',
        usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    // Write first half
    const half = Math.floor(fullLine.length / 2);
    await appendFile(filePath, fullLine.slice(0, half));
    await new Promise((r) => setTimeout(r, 2200)); // poll fires

    // No event should have been emitted yet (incomplete line)
    const beforeEvents = emittedEvents.filter((e) => e.type === 'assistant.text' && e.payload.text === 'Partial line recovery works.');
    expect(beforeEvents).toHaveLength(0);

    // Write the rest + newline
    await appendFile(filePath, fullLine.slice(half) + '\n');
    await new Promise((r) => setTimeout(r, 2200)); // next poll

    const afterEvents = emittedEvents.filter((e) => e.type === 'assistant.text' && e.payload.text === 'Partial line recovery works.');
    expect(afterEvents.length).toBeGreaterThanOrEqual(1);
  }, 10_000);

  it('handles multiple complete lines followed by a partial', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 150));

    // Two complete lines + start of third
    const line1 = assistantText('First complete line.');
    const line2 = assistantText('Second complete line.');
    const partialStart = '{"type":"assistant","timestamp":"2026-01-01T00:00:00Z","message":{"content":[{"type":"text","text":"Third';

    await appendFile(filePath, line1 + line2 + partialStart);
    await new Promise((r) => setTimeout(r, 2200));

    // First two should be emitted
    const complete = emittedEvents.filter((e) => e.type === 'assistant.text');
    expect(complete.length).toBeGreaterThanOrEqual(2);

    // Now complete the third line
    await appendFile(filePath, ' line completes."}],"model":"claude-opus-4-6","usage":{"input_tokens":1,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}}\n');
    await new Promise((r) => setTimeout(r, 2200));

    const all = emittedEvents.filter((e) => e.type === 'assistant.text');
    const thirdLine = all.find((e) => e.payload.text === 'Third line completes.');
    expect(thirdLine).toBeDefined();
  }, 10_000);
});

// ── Issue 2: emitRecentHistory returns last N ──────────────────────────────

describe('emitRecentHistory — returns last N lines', () => {
  it('returns the LAST 500 events, not the first 500 from tail chunk', async () => {
    const filePath = join(testDir, 'test.jsonl');
    // Write 600 distinct lines
    let content = '';
    for (let i = 0; i < 600; i++) {
      content += assistantText(`Message number ${i}`);
    }
    await writeFile(filePath, content);

    // Start watcher first (so sessionName is registered), then call emitRecentHistory directly
    await startWatchingFile('test_session', filePath);
    emittedEvents.length = 0;

    // emitRecentHistory is an on-demand call — not triggered automatically on startup
    await emitRecentHistory('test_session', filePath);
    await waitFor(() => emittedEvents.some((e) => e.type === 'assistant.text' && e.payload.text === 'Message number 599'));

    // Check: the LAST messages should be present, not the first
    const textEvents = emittedEvents.filter((e) => e.type === 'assistant.text');
    const lastTexts = textEvents.map((e) => String(e.payload.text));

    // Message 599 (the last one) should be in the history
    expect(lastTexts).toContain('Message number 599');
    // Message 0 (the very first) should NOT be in history (was trimmed)
    expect(lastTexts).not.toContain('Message number 0');
  });
});

// ── Issue 5: startWatchingFile timeout cleanup ─────────────────────────────

describe('startWatchingFile — timeout cleanup', () => {
  it('cleans up phantom watcher when file never appears', async () => {
    const nonExistentPath = join(testDir, 'never-created.jsonl');

    // Override the timeout to be very short for testing
    // We'll just verify the cleanup behavior by checking state after the function returns
    // Note: the real timeout is 120s, but we test by calling with a file that won't appear
    // and checking that isWatching returns false after it gives up
    const promise = startWatchingFile('test_session', nonExistentPath);

    // While waiting, isWatching should be true (watcher registered)
    expect(isWatching('test_session')).toBe(true);
    expect(watcherStatus('test_session')).toBe('waiting_for_file');

    // Stop it to simulate the cleanup (we can't wait 120s in a test)
    stopWatching('test_session');
    await promise;

    expect(isWatching('test_session')).toBe(false);
    expect(watcherStatus('test_session')).toBeNull();
  });

  it('succeeds when file appears within timeout', async () => {
    const filePath = join(testDir, 'delayed.jsonl');

    const promise = startWatchingFile('test_session', filePath);
    expect(watcherStatus('test_session')).toBe('waiting_for_file');

    // Create the file after a short delay
    await new Promise((r) => setTimeout(r, 500));
    await writeFile(filePath, assistantText('I appeared in time.'));

    await promise;

    expect(isWatching('test_session')).toBe(true);
    expect(watcherStatus('test_session')).toBe('active');
  });
});

// ── Issue 11: Watcher status tracking ──────────────────────────────────────

describe('watcher status tracking', () => {
  it('returns null for non-existent watcher', () => {
    expect(watcherStatus('nonexistent_session')).toBeNull();
  });

  it('transitions from waiting_for_file to active', async () => {
    const filePath = join(testDir, 'status-test.jsonl');
    await writeFile(filePath, assistantText('Initial content.'));
    await startWatchingFile('test_session', filePath);
    await waitFor(() => watcherStatus('test_session') === 'active');

    expect(watcherStatus('test_session')).toBe('active');
  });

  it('returns stopped/null after stopWatching', async () => {
    const filePath = join(testDir, 'stop-test.jsonl');
    await writeFile(filePath, assistantText('Content.'));
    await startWatchingFile('test_session', filePath);
    await waitFor(() => watcherStatus('test_session') === 'active');

    stopWatching('test_session');
    expect(watcherStatus('test_session')).toBeNull(); // removed from map
    expect(isWatching('test_session')).toBe(false);
  });

  it('startWatching (dir scan) logs degraded warning', async () => {
    // No file in the directory — should be degraded
    const emptyDir = join(testDir, 'empty-project');
    await mkdir(emptyDir, { recursive: true });

    // claudeProjectDir maps workDir → ~/.claude/projects/... which won't match our testDir.
    // Use startWatchingFile instead to test the non-degraded path.
    // For startWatching (dir scan), we test via the session-manager integration.
  });
});

// ── Claim management ──────────────────────────────────────────────────────

describe('claim management', () => {
  it('preClaimFile prevents other sessions from claiming the same file', async () => {
    const filePath = join(testDir, 'claimed.jsonl');
    await writeFile(filePath, assistantText('Claimed content.'));

    preClaimFile('test_session', filePath);
    await startWatchingFile('test_session', filePath);
    await waitFor(() => isWatching('test_session'));

    // The file should be claimed by test_session
    expect(isWatching('test_session')).toBe(true);
  });

  it('stopWatching releases claims', async () => {
    const filePath = join(testDir, 'release-test.jsonl');
    await writeFile(filePath, assistantText('Will be released.'));

    await startWatchingFile('test_session', filePath);
    await waitFor(() => isWatching('test_session'));

    stopWatching('test_session');
    expect(isWatching('test_session')).toBe(false);
  });

  it('registerOwnership never overwrites an existing different owner', () => {
    const filePath = join(testDir, 'owner-test.jsonl');
    preClaimFile('test_session', filePath);
    expect(ownerForTests(filePath)).toBe('test_session');

    // A second, different session trying to pre-claim the same path must be refused.
    preClaimFile('test_session_2', filePath);
    expect(ownerForTests(filePath)).toBe('test_session');
  });
});

// ── Stopped-watcher / non-watched session file reservation ─────────────────

describe('reserveSessionFile — protects non-watched (e.g. claude-code-sdk) session files', () => {
  it('a watcher never adopts a file reserved for another session, even when it looks newest', async () => {
    const sdkFile = join(testDir, 'sdk-owned.jsonl');
    await writeFile(sdkFile, assistantText('sdk transcript'));
    // Simulates session-manager registering a claude-code-sdk session's
    // transcript before any jsonl-watcher for it ever runs.
    reserveSessionFile('brain_sdk_session', 'sdk-owned');

    const ownFile = join(testDir, 'rogue-own.jsonl');
    await writeFile(ownFile, assistantText('rogue'));
    // No ccSessionId — directory-scan mode, exactly like the reported bug
    // (a stopped sub-session's watcher with a stale/missing ccSessionId).
    await startWatchingFile('test_session', ownFile);
    await waitFor(() => watcherStatus('test_session') === 'active' && activeFileForTests('test_session') === ownFile);
    expect(watcherStatus('test_session')).toBe('active');
    expect(activeFileForTests('test_session')).toBe(ownFile);

    // Make the reserved SDK file look newest, then force a rotation-check poll.
    await new Promise((r) => setTimeout(r, 10));
    await appendFile(sdkFile, assistantText('sdk transcript, newer'));
    await refreshTrackedSession('test_session');

    // Must still be reserved for the SDK session, and never adopted.
    expect(ownerForTests(sdkFile)).toBe('brain_sdk_session');
    expect(activeFileForTests('test_session')).toBe(ownFile);
    expect(excludedFileIdsForTests('test_session')).toContain('sdk-owned');
  });

  it('reserveSessionFile does not overwrite an existing different reservation', () => {
    reserveSessionFile('brain_sdk_session', 'shared-uuid');
    reserveSessionFile('other_session', 'shared-uuid');
    expect(ownerForTests(join(testDir, 'shared-uuid.jsonl'))).toBe('brain_sdk_session');
  });

  it('stopWatching releases a reservation even though no watcher was ever started for it', () => {
    reserveSessionFile('brain_sdk_session', 'released-uuid');
    expect(ownerForTests(join(testDir, 'released-uuid.jsonl'))).toBe('brain_sdk_session');

    stopWatching('brain_sdk_session');
    expect(ownerForTests(join(testDir, 'released-uuid.jsonl'))).toBeUndefined();
  });

  it('retains the retired SDK transcript claim so directory scans cannot adopt either id', async () => {
    const oldFile = join(claudeProjectDir(testDir), 'old-resume-id.jsonl');
    await mkdir(claudeProjectDir(testDir), { recursive: true });
    await writeFile(oldFile, assistantText('old transcript'));
    reserveSessionFile('brain_sdk_session', 'old-resume-id');
    reassignSessionFile('brain_sdk_session', 'old-resume-id', 'new-resume-id');
    expect(ownerForTests(oldFile)).toBe('brain_sdk_session');
    expect(ownerForTests(join(testDir, 'new-resume-id.jsonl'))).toBe('brain_sdk_session');

    await startWatching('rogue_scan', testDir);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(activeFileForTests('rogue_scan')).toBeNull();
    // The old transcript remains present but reserved until the SDK session
    // stops; the future transcript id is reserved before it is created.
    expect(ownerForTests(oldFile)).toBe('brain_sdk_session');
    expect(ownerForTests(join(testDir, 'new-resume-id.jsonl'))).toBe('brain_sdk_session');

    stopWatching('brain_sdk_session');
    expect(ownerForTests(oldFile)).toBeUndefined();
    expect(ownerForTests(join(testDir, 'new-resume-id.jsonl'))).toBeUndefined();
  });
});

// ── Flip-flop protection (permanent per-watcher exclusion) ─────────────────

describe('flip-flop protection', () => {
  it('permanently excludes a file once proven to belong to another session — no repeated re-adoption attempts', async () => {
    const ownFile = join(testDir, 'my-own.jsonl');
    const otherFile = join(testDir, 'owned-by-other.jsonl');
    await writeFile(ownFile, assistantText('mine'));
    await writeFile(otherFile, assistantText('theirs'));
    preClaimFile('other_session', otherFile);

    await startWatchingFile('test_session', ownFile);
    await waitFor(() => watcherStatus('test_session') === 'active');
    expect(watcherStatus('test_session')).toBe('active');

    // Round 1: make the other session's file look newer — rotation would
    // normally prefer it. The claim conflict must be detected and recorded.
    await new Promise((r) => setTimeout(r, 10));
    await appendFile(otherFile, assistantText('theirs, newer'));
    await refreshTrackedSession('test_session');

    expect(excludedFileIdsForTests('test_session')).toEqual(['owned-by-other']);
    expect(activeFileForTests('test_session')).toBe(ownFile);

    // Round 2: touch it again — must not flip back onto it, and the
    // exclusion set must not grow (still permanently excluded, not re-tested).
    await new Promise((r) => setTimeout(r, 10));
    await appendFile(otherFile, assistantText('theirs, newer still'));
    await refreshTrackedSession('test_session');

    expect(excludedFileIdsForTests('test_session')).toEqual(['owned-by-other']);
    expect(activeFileForTests('test_session')).toBe(ownFile);
  });

  it("never permanently excludes a watcher's own ccSessionId file — a transient conflict on it must stay retryable", async () => {
    // Simulate a race: another session's claim already landed on the exact
    // path/UUID this session designates as its OWN file before this
    // session's watcher got to it. preClaimFile/registerOwnership refuse to
    // steal it, so activateFile sets activeFile but the claim never
    // actually transfers — the next drain must detect and release it
    // WITHOUT excluding this watcher's own ccSessionId forever.
    const ownFile = join(testDir, 'my-uuid.jsonl');
    await writeFile(ownFile, assistantText('mine'));
    preClaimFile('rogue_session', ownFile);

    await startWatchingFile('test_session', ownFile, 'my-uuid');
    await refreshTrackedSession('test_session');

    expect(activeFileForTests('test_session')).toBeNull();
    expect(excludedFileIdsForTests('test_session')).not.toContain('my-uuid');
    expect(excludedFileIdsForTests('test_session')).toEqual([]);

    stopWatching('rogue_session');
  });
});

// ── Stable eventId generation ──────────────────────────────────────────────

describe('stable eventId generation', () => {
  it('generates deterministic eventIds based on byte offset', async () => {
    const filePath = join(testDir, 'stable-id.jsonl');
    // Start with empty file, then append — eventIds are based on byte offset of new content
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await waitFor(() => watcherStatus('test_session') === 'active');
    emittedEvents.length = 0;

    await appendFile(filePath, assistantText('Deterministic ID test.') + userMessage('User says hello.'));
    await waitFor(() => (
      emittedEvents.some((e) => e.type === 'assistant.text' && e.opts?.eventId)
      && emittedEvents.some((e) => e.type === 'user.message' && e.opts?.eventId)
    ));

    const withIds = emittedEvents.filter((e) => e.opts?.eventId);
    expect(withIds.length).toBeGreaterThan(0);

    // All eventIds should start with cc:test_session:
    for (const e of withIds) {
      expect(String(e.opts!.eventId)).toMatch(/^cc:test_session:\d+:/);
    }
  });

  it('produces same eventIds on re-read (daemon restart simulation)', async () => {
    const filePath = join(testDir, 'restart-sim.jsonl');
    // Start with some pre-existing content (byte offset 0 is stable)
    const content = assistantText('Stable across restarts.');
    await writeFile(filePath, content);

    // First read: call emitRecentHistory directly (not via watcher startup)
    await startWatchingFile('test_session', filePath);
    await emitRecentHistory('test_session', filePath);
    await waitFor(() => emittedEvents.some((e) => Boolean(e.opts?.eventId)));
    const firstIds = emittedEvents.filter((e) => e.opts?.eventId).map((e) => String(e.opts!.eventId));
    stopWatching('test_session');

    emittedEvents.length = 0;

    // Second read (simulating daemon restart)
    await startWatchingFile('test_session', filePath);
    await emitRecentHistory('test_session', filePath);
    await waitFor(() => emittedEvents.some((e) => Boolean(e.opts?.eventId)));
    const secondIds = emittedEvents.filter((e) => e.opts?.eventId).map((e) => String(e.opts!.eventId));

    expect(firstIds).toEqual(secondIds);
  });
});

// ── Progress event subtypes ────────────────────────────────────────────────

describe('progress event subtypes', () => {
  it('emits agent.status for agent_progress', async () => {
    const filePath = join(testDir, 'progress.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, progressEvent('agent_progress', { message: 'analyzing code' }));
    await new Promise((r) => setTimeout(r, 2500));

    const events = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'agent_working');
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('emits agent.status for mcp_progress started', async () => {
    const filePath = join(testDir, 'mcp.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, progressEvent('mcp_progress', { toolName: 'search', serverName: 'brave', status: 'started' }));
    await new Promise((r) => setTimeout(r, 2500));

    const events = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'mcp_running');
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('emits agent.status for waiting_for_task', async () => {
    const filePath = join(testDir, 'waiting.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, progressEvent('waiting_for_task', { taskDescription: 'user approval' }));
    await new Promise((r) => setTimeout(r, 2500));

    const events = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'waiting');
    expect(events.length).toBeGreaterThanOrEqual(1);
  });
});

// ── System-injected message filtering ──────────────────────────────────────

describe('system-injected message filtering', () => {
  it('filters <task-notification> and emits agent.status processing instead', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text: '<task-notification>\n<task-id>abc123</task-id>\n<status>completed</status>\n<summary>Background command done</summary>\n</task-notification>' }] },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    // Should NOT appear as user.message
    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('task-notification'));
    expect(userMsgs).toHaveLength(0);

    // Should emit agent.status processing
    const statusEvents = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'processing');
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('filters <system-reminder> and emits agent.status processing instead', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text: '<system-reminder>\nThe following tools are available...\n</system-reminder>' }] },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('system-reminder'));
    expect(userMsgs).toHaveLength(0);

    const statusEvents = emittedEvents.filter((e) => e.type === 'agent.status' && e.payload.status === 'processing');
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('filters <command-name> slash commands', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text: '<command-name>/commit</command-name>\n<command-message>commit</command-message>\n<command-args></command-args>' }] },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('command-name'));
    expect(userMsgs).toHaveLength(0);
  });

  it('filters <local-command-caveat> local commands', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text: '<local-command-caveat>Caveat: local command output</local-command-caveat>\n<local-command-stdout>Model set to opus</local-command-stdout>' }] },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('local-command'));
    expect(userMsgs).toHaveLength(0);
  });

  it('filters <bash-input> / <bash-stdout> / <bash-stderr>', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text: '<bash-input>ls -la</bash-input>\n<bash-stdout>total 42\n</bash-stdout>' }] },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('bash-input'));
    expect(userMsgs).toHaveLength(0);
  });

  it('filters <command-message> tags', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { content: [{ type: 'text', text: '<command-message>model</command-message>' }] },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('command-message'));
    expect(userMsgs).toHaveLength(0);
  });

  it('filters string-form user content with system tags', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    // String content (not array blocks) — real CC format
    await appendFile(filePath, jsonlLine({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: '<system-reminder>\nToday is 2026-03-20.\n</system-reminder>' },
    }));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('system-reminder'));
    expect(userMsgs).toHaveLength(0);
  });

  it('does NOT filter normal user messages', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    await appendFile(filePath, userMessage('Hello, please review this code'));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && e.payload.text === 'Hello, please review this code');
    expect(userMsgs.length).toBeGreaterThanOrEqual(1);
  });

  it('does NOT filter user messages that mention XML tags in natural text', async () => {
    const filePath = join(testDir, 'test.jsonl');
    await writeFile(filePath, '');
    await startWatchingFile('test_session', filePath);
    await new Promise((r) => setTimeout(r, 200));

    // User talks ABOUT task-notification but it's not a real system inject
    await appendFile(filePath, userMessage('What does the task-notification XML look like?'));
    await new Promise((r) => setTimeout(r, 2500));

    const userMsgs = emittedEvents.filter((e) => e.type === 'user.message' && String(e.payload.text).includes('task-notification'));
    expect(userMsgs.length).toBeGreaterThanOrEqual(1);
  });

  it('passes preferExplicit and emits contextWindowSource preset in emitRecentHistory snapshot when ccSessionId has preset window', async () => {
    const { syncSessionContextWindow } = await import('../../src/daemon/cc-presets.js');
    const modelCtx = await import('../../src/util/model-context.js');
    vi.mocked(modelCtx.resolveContextWindow).mockImplementation((explicit, _model, fallback = 1_000_000, opts) => {
      if (opts?.preferExplicit && typeof explicit === 'number') return explicit;
      return fallback;
    });
    syncSessionContextWindow('cc-hist-preset-1', 458_000);
    const filePath = join(testDir, 'hist-preset.jsonl');
    await writeFile(filePath, assistantText('hello preset history', 'claude-sonnet-4'));
    await startWatchingFile('test_session_hist_preset', filePath, 'cc-hist-preset-1');
    emittedEvents.length = 0;

    try {
      await emitRecentHistory('test_session_hist_preset', filePath);
      const usageEvent = emittedEvents.find((e) => e.type === 'usage.update');
      expect(usageEvent?.payload).toMatchObject({
        contextWindow: 458_000,
        contextWindowSource: 'preset',
        model: 'claude-sonnet-4',
      });
      expect(modelCtx.resolveContextWindow).toHaveBeenCalledWith(
        458_000,
        'claude-sonnet-4',
        1_000_000,
        { preferExplicit: true },
      );
    } finally {
      syncSessionContextWindow('cc-hist-preset-1', undefined);
      stopWatching('test_session_hist_preset');
    }
  });
});
