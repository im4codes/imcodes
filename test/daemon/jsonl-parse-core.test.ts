/**
 * Unit tests for the pure Claude-Code JSONL parser.
 *
 * Focus: the parser emits the same instruction sequence that the
 * (historical) inline `parseLine` in jsonl-watcher emitted. jsonl-watcher's
 * own test file remains the source of truth for end-to-end watcher behavior;
 * here we verify the pure module in isolation — no timers, no fs.
 */

import { describe, it, expect } from 'vitest';
import {
  createParseContext,
  parseLines,
  forgetSession,
  type EmitInstruction,
} from '../../src/daemon/jsonl-parse-core.js';

function jsonlLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function typesOf(emits: EmitInstruction[]): string[] {
  return emits.map((e) => e.type);
}

describe('jsonl-parse-core', () => {
  it('emits assistant.text for string content (no usage for string form)', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      // String-form content short-circuits before the usage extraction path,
      // matching the original jsonl-watcher behavior.
      message: { content: 'hello', usage: { input_tokens: 5 }, model: 'claude' },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
    });
    expect(typesOf(emits)).toEqual(['assistant.text']);
    expect(emits[0].payload.text).toBe('hello');
    expect(emits[0].payload.streaming).toBe(false);
  });

  it('emits usage.update after array-form assistant content', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{ type: 'text', text: 'hello' }],
        usage: { input_tokens: 5 },
        model: 'claude',
      },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
    });
    expect(typesOf(emits)).toEqual(['assistant.text', 'usage.update']);
  });

  it('suppresses the Claude resume synthetic seed assistant line', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        id: 'msg_seed',
        model: '<synthetic>',
        role: 'assistant',
        content: [{ type: 'text', text: 'No response requested.' }],
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });

    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
      presetContextWindow: 200_000,
    });

    expect(emits).toEqual([]);
  });

  it('emits assistant.thinking for thinking blocks', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: { content: [{ type: 'thinking', thinking: 'pondering' }] },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
    });
    expect(typesOf(emits)).toEqual(['assistant.thinking']);
    expect(emits[0].payload.text).toBe('pondering');
  });

  it('emits user.message for plain user text', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: { content: 'hi' },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
    });
    expect(typesOf(emits)).toEqual(['user.message']);
    expect(emits[0].payload.text).toBe('hi');
  });

  it('replaces system-injected user text with agent.status processing', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: { content: '<system-reminder>refresh memory</system-reminder>' },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
    });
    expect(typesOf(emits)).toEqual(['agent.status']);
    expect(emits[0].payload.status).toBe('processing');
  });

  it('correlates tool_use with tool_result via pending map', () => {
    const ctx = createParseContext();
    const useLine = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }],
      },
    });
    const resultLine = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:01.000Z',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'output' }],
      },
    });

    const { emits: firstEmits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line: useLine, lineByteOffset: 0 }],
    });
    expect(typesOf(firstEmits)).toEqual(['tool.call']);
    expect(firstEmits[0].payload.tool).toBe('Bash');
    expect(ctx.pendingToolCalls.get('s1')?.has('tu_1')).toBe(true);

    const { emits: secondEmits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line: resultLine, lineByteOffset: 1 }],
    });
    expect(typesOf(secondEmits)).toEqual(['tool.result']);
    // After a successful take, pending map entry is cleared.
    expect(ctx.pendingToolCalls.get('s1')?.has('tu_1') ?? false).toBe(false);
  });

  it('preserves complete multiline commands and long tool output', () => {
    const ctx = createParseContext();
    const command = `printf 'FIRST_LINE'\n${'printf command-segment\n'.repeat(20)}printf 'COMMAND_TAIL_9f6e'`;
    const output = `${'output-segment-'.repeat(40)}OUTPUT_TAIL_4c21`;
    const useLine = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{ type: 'tool_use', id: 'tu_long', name: 'Bash', input: { command } }],
      },
    });
    const resultLine = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:01.000Z',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_long', content: output }],
      },
    });

    const { emits: callEmits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line: useLine, lineByteOffset: 0 }],
    });
    const { emits: resultEmits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line: resultLine, lineByteOffset: 1 }],
    });

    expect(command.length).toBeGreaterThan(240);
    expect(output.length).toBeGreaterThan(200);
    expect(callEmits[0].payload.input).toBe(command);
    expect(resultEmits[0].payload.output).toBe(output);
    expect(String(callEmits[0].payload.input)).toContain('COMMAND_TAIL_9f6e');
    expect(String(resultEmits[0].payload.output)).toContain('OUTPUT_TAIL_4c21');
  });

  it('emits file.change + hidden tool rows for Edit tool once the result arrives', () => {
    const ctx = createParseContext();
    const editUse = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{
          type: 'tool_use',
          id: 'tu_edit',
          name: 'Edit',
          input: { file_path: '/tmp/x.ts', old_string: 'a', new_string: 'b' },
        }],
      },
    });
    const editResult = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:01.000Z',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tu_edit',
          content: 'Edited',
          toolUseResult: {
            type: 'update',
            filePath: '/tmp/x.ts',
            oldString: 'a',
            newString: 'b',
          },
        }],
      },
    });

    // Edit's call is DEFERRED — no tool.call emitted here, just state tracked.
    const { emits: useEmits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line: editUse, lineByteOffset: 0 }],
    });
    expect(typesOf(useEmits)).toEqual([]);

    const { emits: resultEmits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line: editResult, lineByteOffset: 1 }],
    });
    // Expect (hidden) tool.call + (hidden) tool.result + file.change
    expect(typesOf(resultEmits)).toEqual(['tool.call', 'tool.result', 'file.change']);
    expect(resultEmits[0].metadata.hidden).toBe(true);
    expect(resultEmits[1].metadata.hidden).toBe(true);
    expect(resultEmits[2].type).toBe('file.change');
  });

  it('emits usage.update with preset context window when model is unknown', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
        // Unknown model name → inferContextWindow returns undefined → preset wins.
        model: 'custom-model-xyz',
      },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
      presetContextWindow: 400_000,
    });
    const usage = emits.find((e) => e.type === 'usage.update');
    expect(usage).toBeDefined();
    expect(usage!.payload.contextWindow).toBe(400_000);
    expect(usage!.payload.inputTokens).toBe(110); // 100 + cache_creation_input_tokens
    expect(usage!.payload.cacheTokens).toBe(50);
    expect(usage!.payload.model).toBe('custom-model-xyz');
  });

  it('keeps configured preset context window authoritative over model-family inference', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1 },
        model: 'claude-sonnet-4',
      },
    });
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [{ line, lineByteOffset: 0 }],
      presetContextWindow: 400_000,
    });
    const usage = emits.find((e) => e.type === 'usage.update');
    expect(usage!.payload.contextWindow).toBe(400_000);
    expect(usage!.payload.contextWindowSource).toBe('preset');
  });

  it('ignores invalid JSON and empty lines', () => {
    const ctx = createParseContext();
    const { emits } = parseLines(ctx, {
      sessionName: 's1',
      items: [
        { line: '', lineByteOffset: 0 },
        { line: '   ', lineByteOffset: 1 },
        { line: '{not-json}', lineByteOffset: 2 },
      ],
    });
    expect(emits).toEqual([]);
  });

  it('generates stable eventIds tied to byte offset', () => {
    const ctx = createParseContext();
    const line = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: { content: 'hello' },
    });
    const first = parseLines(ctx, { sessionName: 's1', items: [{ line, lineByteOffset: 42 }] });
    const second = parseLines(createParseContext(), { sessionName: 's1', items: [{ line, lineByteOffset: 42 }] });
    // Same session + offset + line → same eventId regardless of ctx
    expect(first.emits[0].metadata.eventId).toBe(second.emits[0].metadata.eventId);
    expect(first.emits[0].metadata.eventId).toContain(':42:');
  });

  it('forgetSession drops pending tool state for that session only', () => {
    const ctx = createParseContext();
    const useA = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: { content: [{ type: 'tool_use', id: 'tu_a', name: 'Bash', input: { command: 'a' } }] },
    });
    const useB = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: { content: [{ type: 'tool_use', id: 'tu_b', name: 'Bash', input: { command: 'b' } }] },
    });
    parseLines(ctx, { sessionName: 'sA', items: [{ line: useA, lineByteOffset: 0 }] });
    parseLines(ctx, { sessionName: 'sB', items: [{ line: useB, lineByteOffset: 0 }] });
    expect(ctx.pendingToolCalls.get('sA')?.has('tu_a')).toBe(true);
    expect(ctx.pendingToolCalls.get('sB')?.has('tu_b')).toBe(true);
    forgetSession(ctx, 'sA');
    expect(ctx.pendingToolCalls.has('sA')).toBe(false);
    expect(ctx.pendingToolCalls.get('sB')?.has('tu_b')).toBe(true);
  });
  it('puts the tool_use_id on both tool.call and tool.result payloads', () => {
    // The web view pairs call/result by `toolCallId`. This producer already
    // knew the id (it builds the eventId from it) but kept it off the payload,
    // so the view fell back to adjacency and mispaired concurrent tools.
    const ctx = createParseContext();
    const useLine = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:00.000Z',
      message: {
        content: [{ type: 'tool_use', id: 'tu_pair', name: 'Bash', input: { command: 'ls' } }],
      },
    });
    const resultLine = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:01.000Z',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_pair', content: 'output' }],
      },
    });

    const { emits: callEmits } = parseLines(ctx, {
      sessionName: 'pair1',
      items: [{ line: useLine, lineByteOffset: 0 }],
    });
    expect(callEmits[0].payload.toolCallId).toBe('tu_pair');

    const { emits: resultEmits } = parseLines(ctx, {
      sessionName: 'pair1',
      items: [{ line: resultLine, lineByteOffset: 1 }],
    });
    expect(resultEmits[0].payload.toolCallId).toBe('tu_pair');

    forgetSession(ctx, 'pair1');
  });

  it('surfaces MCP-prefixed ask_user and call_mcp_tool wrappers as ask.question and suppresses paired tool_result', () => {
    const ctx = createParseContext();
    const calls = [
      { id: 'tu_mcp_1', name: 'mcp__imcodes-memory__ask_user', input: { questions: [{ question: 'Pick 1?', options: [{ label: 'A (Recommended)' }] }] } },
      { id: 'tu_mcp_2', name: 'mcp_imcodes-memory_ask_user', input: { questions: [{ question: 'Pick 2?', options: [{ label: 'B' }] }] } },
      { id: 'tu_mcp_3', name: 'imcodes-memory/ask_user', input: { questions: [{ question: 'Pick 3?' }] } },
      {
        id: 'tu_mcp_4',
        name: 'call_mcp_tool',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: [{ question: 'Pick 4?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] }] },
        },
      },
    ];
    for (const [idx, call] of calls.entries()) {
      const useLine = jsonlLine({
        type: 'assistant',
        timestamp: '2026-04-24T00:00:00.000Z',
        message: { content: [{ type: 'tool_use', ...call }] },
      });
      const resLine = jsonlLine({
        type: 'user',
        timestamp: '2026-04-24T00:00:01.000Z',
        message: { content: [{ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify({ status: 'ok', surfaced: true }) }] },
      });
      const { emits } = parseLines(ctx, {
        sessionName: 's_mcp',
        items: [
          { line: useLine, lineByteOffset: idx * 2 },
          { line: resLine, lineByteOffset: idx * 2 + 1 },
        ],
      });
      expect(typesOf(emits)).toEqual(['ask.question']);
      expect(emits[0].payload.toolUseId).toBe(call.id);
      expect(emits[0].payload.nonBlocking).toBe(true);
    }

    // Rejected ask_user inputs ({ questions: [] }, { question: 'Choose' }, string options) fail closed
    // to generic tool.call + tool.result (no empty or invalid card, error stays visible).
    for (const [idx, badInput] of [
      { questions: [] },
      { question: 'Choose' },
      { questions: [{ question: 'Pick?', options: ['A'] }] },
    ].entries()) {
      const id = `tu_mcp_bad_${idx}`;
      const badUse = jsonlLine({
        type: 'assistant',
        timestamp: '2026-04-24T00:00:02.000Z',
        message: { content: [{ type: 'tool_use', id, name: 'mcp__imcodes-memory__ask_user', input: badInput }] },
      });
      const badRes = jsonlLine({
        type: 'user',
        timestamp: '2026-04-24T00:00:03.000Z',
        message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'validation_failed' }] },
      });
      const { emits: badEmits } = parseLines(ctx, {
        sessionName: 's_mcp',
        items: [
          { line: badUse, lineByteOffset: 10 + idx * 2 },
          { line: badRes, lineByteOffset: 11 + idx * 2 },
        ],
      });
      expect(typesOf(badEmits)).toEqual(['tool.call', 'tool.result']);
    }

    // Host-injected string toolSummary surfaces ask.question; non-string toolSummary / unknown root key fail closed.
    const summaryOkUse = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:04.000Z',
      message: {
        content: [{
          type: 'tool_use',
          id: 'tu_mcp_summary_ok',
          name: 'Run mcp_imcodes-memory_ask_user',
          input: { questions: [{ question: 'Proceed?' }], toolSummary: 'Confirm proceeding' },
        }],
      },
    });
    const summaryOkRes = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:05.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_mcp_summary_ok', content: '{}' }] },
    });
    const { emits: summaryOkEmits } = parseLines(ctx, {
      sessionName: 's_mcp',
      items: [
        { line: summaryOkUse, lineByteOffset: 20 },
        { line: summaryOkRes, lineByteOffset: 21 },
      ],
    });
    expect(typesOf(summaryOkEmits)).toEqual(['ask.question']);
    expect(summaryOkEmits[0].payload.questions).toEqual([{ question: 'Proceed?' }]);

    const summaryBadUse = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:06.000Z',
      message: {
        content: [{
          type: 'tool_use',
          id: 'tu_mcp_summary_bad',
          name: 'Run mcp_imcodes-memory_ask_user',
          input: { questions: [{ question: 'Proceed?' }], toolSummary: 123 },
        }],
      },
    });
    const summaryBadRes = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:07.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_mcp_summary_bad', is_error: true, content: 'validation_failed' }] },
    });
    const { emits: summaryBadEmits } = parseLines(ctx, {
      sessionName: 's_mcp',
      items: [
        { line: summaryBadUse, lineByteOffset: 22 },
        { line: summaryBadRes, lineByteOffset: 23 },
      ],
    });
    expect(typesOf(summaryBadEmits)).toEqual(['tool.call', 'tool.result']);

    const mcpToolWrappedUse = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:00:08.000Z',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'call_9924740466854945939',
            name: 'MCP Tool ask_user',
            input: {
              ServerName: 'imcodes-memory',
              ToolName: 'ask_user',
              Arguments: {
                questions: [{ question: 'Proceed via MCP Tool?', options: [{ label: 'Yes (Recommended)' }, { label: 'No' }] }],
                toolSummary: 'Proceed?',
              },
            },
          },
          {
            type: 'tool_use',
            id: 'tu_codex_mcp_ask',
            name: 'mcp:imcodes-memory:ask_user',
            input: { questions: [{ question: 'Codex colon MCP?' }] },
          },
          {
            type: 'tool_use',
            id: 'tu_opencode_mcp_ask',
            name: 'imcodes_memory_ask_user',
            input: { questions: [{ question: 'OpenCode underscore MCP?' }] },
          },
          {
            type: 'tool_use',
            id: 'tu_mcp_tool_search',
            name: 'MCP Tool search_memory',
            input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
          },
        ],
      },
    });
    const mcpToolWrappedRes = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:00:09.000Z',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'call_9924740466854945939', content: '{"status":"ok"}' },
          { type: 'tool_result', tool_use_id: 'tu_codex_mcp_ask', content: '{"status":"ok"}' },
          { type: 'tool_result', tool_use_id: 'tu_opencode_mcp_ask', content: '{"status":"ok"}' },
          { type: 'tool_result', tool_use_id: 'tu_mcp_tool_search', content: '{"results":[]}' },
        ],
      },
    });
    const { emits: mcpToolEmits } = parseLines(ctx, {
      sessionName: 's_mcp',
      items: [
        { line: mcpToolWrappedUse, lineByteOffset: 24 },
        { line: mcpToolWrappedRes, lineByteOffset: 25 },
      ],
    });
    expect(typesOf(mcpToolEmits)).toEqual(['ask.question', 'ask.question', 'ask.question', 'tool.call', 'tool.result']);
    expect(mcpToolEmits[0].payload.toolUseId).toBe('call_9924740466854945939');
    expect(mcpToolEmits[0].payload.nonBlocking).toBe(true);
    expect(mcpToolEmits[1].payload.nonBlocking).toBe(true);
    expect(mcpToolEmits[2].payload.nonBlocking).toBe(true);
    expect(mcpToolEmits[0].payload.questions).toEqual([{
      question: 'Proceed via MCP Tool?',
      options: [{ label: 'Yes (Recommended)' }, { label: 'No' }],
    }]);

    forgetSession(ctx, 's_mcp');
    expect(ctx.surfacedAskToolIds?.has('s_mcp') ?? false).toBe(false);
  });

  it('deduplicates repeated JSONL ask_user/AskUserQuestion tool_use and suppresses repeated tool_result while keeping distinct IDs independent and bounded', () => {
    const ctx = createParseContext();
    const askInput = { questions: [{ question: 'Confirm?', options: [{ label: 'Yes' }] }] };
    const dupUse = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:01:00.000Z',
      message: { content: [{ type: 'tool_use', id: 'tu_dup', name: 'mcp__imcodes-memory__ask_user', input: askInput }] },
    });
    const dupRes = jsonlLine({
      type: 'user',
      timestamp: '2026-04-24T00:01:01.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_dup', content: '{"status":"ok"}' }] },
    });
    const distinctUse = jsonlLine({
      type: 'assistant',
      timestamp: '2026-04-24T00:01:02.000Z',
      message: { content: [{ type: 'tool_use', id: 'tu_other', name: 'mcp__imcodes-memory__ask_user', input: askInput }] },
    });

    const first = parseLines(ctx, {
      sessionName: 's_dedup',
      items: [
        { line: dupUse, lineByteOffset: 0 },
        { line: dupRes, lineByteOffset: 1 },
        // Duplicate tool_use + duplicate tool_result for the same tu_dup ID:
        { line: dupUse, lineByteOffset: 2 },
        { line: dupRes, lineByteOffset: 3 },
        // Distinct tool_use ID in the same session still emits independently:
        { line: distinctUse, lineByteOffset: 4 },
      ],
    });
    expect(typesOf(first.emits)).toEqual(['ask.question', 'ask.question']);
    expect(first.emits.map((e) => e.payload.toolUseId)).toEqual(['tu_dup', 'tu_other']);

    // Verify per-session tracking is bounded (evicts oldest beyond 512 IDs).
    for (let i = 0; i < 600; i += 1) {
      const line = jsonlLine({
        type: 'assistant',
        timestamp: '2026-04-24T00:02:00.000Z',
        message: { content: [{ type: 'tool_use', id: `tu_bound_${i}`, name: 'mcp__imcodes-memory__ask_user', input: askInput }] },
      });
      parseLines(ctx, { sessionName: 's_bound', items: [{ line, lineByteOffset: i }] });
    }
    expect(ctx.surfacedAskToolIds?.get('s_bound')?.size).toBe(512);
    forgetSession(ctx, 's_dedup');
    forgetSession(ctx, 's_bound');
    expect(ctx.surfacedAskToolIds?.has('s_dedup') ?? false).toBe(false);
    expect(ctx.surfacedAskToolIds?.has('s_bound') ?? false).toBe(false);
  });
});
