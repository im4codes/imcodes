import { describe, expect, it } from 'vitest';
import {
  buildDefaultAskQuestionAnswer,
  canonicalAskQuestionToolName,
  extractAskQuestionsFromToolCallPayload,
  extractAskQuestionsFromToolName,
  getAskQuestionSignature,
  getDefaultAskQuestionSelections,
  isAskQuestionToolCallPayload,
  isAskQuestionToolName,
  isAsyncFallbackMcpAskToolCallEvent,
  isMcpAskUserToolCallPayload,
  isRecommendedAskOption,
  normalizeAskQuestionsPayload,
  parseAskQuestionAnswers,
  parseMcpAskUserInput,
  resolveAskQuestionToolCall,
} from '../shared/ask-question-normalize.js';

describe('shared ask-question normalization', () => {
  it('canonicalizes exact and Antigravity ACP AskUserQuestion / ask_question tool names', () => {
    expect(canonicalAskQuestionToolName('AskUserQuestion')).toBe('AskUserQuestion');
    expect(canonicalAskQuestionToolName('ask_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run ask_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('run ask_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run AskUserQuestion')).toBe('AskUserQuestion');
    expect(canonicalAskQuestionToolName('default_api:ask_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run default_api:ask_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('DEFAULT_API:ask_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run ask_question {"question":"Proceed?"}')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run ask_question{"is_multi_select":false,"options":["A","B"],"question":"Pick?"}')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run default_api:ask_question {"questions":[{"question":"Q"}]}')).toBe('ask_question');

    expect(isAskQuestionToolName('Run ask_question')).toBe(true);
    expect(isAskQuestionToolName('default_api:ask_question')).toBe(true);
    expect(isAskQuestionToolName('Run ask_question {"question":"Q"}')).toBe(true);
  });

  it('rejects shell commands, substrings, suffixed names, and non-strings', () => {
    for (const candidate of [
      'Run echo ask_question',
      'Run cat ask_question.json',
      'Bash',
      'Read ask_question.ts',
      'ask_question_v2',
      'ask_question_helper',
      '{"question":"Bare json"}',
      '',
      '   ',
      null,
      undefined,
      123,
    ]) {
      expect(canonicalAskQuestionToolName(candidate)).toBeNull();
      expect(isAskQuestionToolName(candidate)).toBe(false);
    }
  });

  it('extracts inline JSON questions from ACP tool title only when structured input yields none', () => {
    const inlineTool = 'Run ask_question {"is_multi_select":false,"options":["Alpha","Beta"],"question":"Pick env?"}';
    expect(extractAskQuestionsFromToolName(inlineTool)).toEqual([{
      question: 'Pick env?',
      multiSelect: false,
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    }]);

    expect(extractAskQuestionsFromToolCallPayload({ tool: inlineTool })).toEqual([{
      question: 'Pick env?',
      multiSelect: false,
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    }]);

    // Structured input takes precedence over inline JSON
    expect(extractAskQuestionsFromToolCallPayload({
      tool: inlineTool,
      input: { question: 'Structured wins?', options: ['Yes'] },
    })).toEqual([{
      question: 'Structured wins?',
      options: [{ label: 'Yes' }],
    }]);

    // Non-ask_question tool never extracts inline JSON
    expect(extractAskQuestionsFromToolName('Run echo {"question":"fake"}')).toEqual([]);
    expect(extractAskQuestionsFromToolCallPayload({ tool: 'Run echo {"question":"fake"}' })).toEqual([]);
  });

  it('canonicalizes ask_user, ask_user_question, and request_user_input while rejecting lookalikes', () => {
    expect(canonicalAskQuestionToolName('ask_user')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('ask_user_question')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('request_user_input')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run ask_user')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('default_api:request_user_input')).toBe('ask_question');
    expect(canonicalAskQuestionToolName('Run ask_user {"question":"Proceed?"}')).toBe('ask_question');

    for (const candidate of [
      'Run echo ask_user',
      'Run cat ask_user.json',
      'Read ask_user.json',
      'MCP Tool echo ask_user',
      'MCP Tool ask_user_helper',
      'MCP Tool search_memory',
      'ask_user_helper',
      'request_user_input_v2',
      'ask_user_question_tool',
      'search_memory',
      'mcp__imcodes-memory__search_memory',
      'mcp_imcodes-memory_search_memory',
      'mcp:imcodes-memory:search_memory',
      'imcodes_memory_search_memory',
      'imcodes-memory-search_memory',
      'not_mcp_ask_user',
      'mcp__ask_user',
    ]) {
      expect(canonicalAskQuestionToolName(candidate)).toBeNull();
      expect(isAskQuestionToolName(candidate)).toBe(false);
    }

    for (const prefixed of [
      'mcp__imcodes-memory__ask_user',
      'mcp__imcodes-memory_858acb19__ask_user',
      'mcp_imcodes-memory_ask_user',
      'mcp_imcodes-memory_858acb19_ask_user',
      'mcp:imcodes-memory:ask_user',
      'mcp:imcodes-memory_cd944a2f:ask_user',
      'imcodes_memory_ask_user',
      'imcodes_memory_cd944a2f_ask_user',
      'imcodes-memory-ask_user',
      'imcodes-memory_ask_user',
      'imcodes-memory_cd944a2f-ask_user',
      'imcodes-memory_cd944a2f_ask_user',
      'imcodes-memory/ask_user',
      'imcodes-memory:ask_user',
      'imcodes-memory.ask_user',
      'Run mcp_imcodes-memory_ask_user',
      'default_api:mcp_imcodes-memory_ask_user',
      'MCP Tool ask_user',
      'mcp tool ask_user',
      'Run MCP Tool ask_user',
      'MCP Tool imcodes-memory/ask_user',
      'MCP Tool mcp_imcodes-memory_ask_user',
      'MCP Tool default_api:ask_user',
      'mcp__imcodes-memory__ask_user {"questions":[{"question":"Proceed?"}]}',
    ]) {
      expect(canonicalAskQuestionToolName(prefixed)).toBe('ask_question');
      expect(isAskQuestionToolName(prefixed)).toBe(true);
    }
    expect(canonicalAskQuestionToolName('mcp__imcodes__AskUserQuestion')).toBe('AskUserQuestion');
    expect(canonicalAskQuestionToolName('mcp_imcodes_AskUserQuestion')).toBe('AskUserQuestion');

    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: {
        questions: [{ question: 'Pick target?', options: [{ label: 'A (Recommended)' }, { label: 'B' }] }],
      },
    })).toEqual({
      canonicalToolName: 'ask_question',
      isWrapper: true,
      inputForEmptyCheck: {
        questions: [{ question: 'Pick target?', options: [{ label: 'A (Recommended)' }, { label: 'B' }] }],
      },
      isMcpAskUser: true,
      questions: [{
        question: 'Pick target?',
        options: [{ label: 'A (Recommended)' }, { label: 'B' }],
      }],
    });

    expect(resolveAskQuestionToolCall('default_api:call_mcp_tool', JSON.stringify({
      ToolName: 'imcodes-memory/ask_user',
      Arguments: JSON.stringify({ questions: [{ question: 'Confirm?' }] }),
    }))?.questions).toEqual([{ question: 'Confirm?' }]);

    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'search_memory',
      Arguments: { query: 'test' },
    })).toBeNull();

    // Strict ask_user validation parity: shapes rejected by ask_user MCP schema
    // must NOT extract interactive questions or render ask cards in relay/web.
    for (const rejectedAskUserInput of [
      { question: 'Choose' },
      { questions: [] },
      { questions: [{ question: '   ' }] },
      { questions: [{ question: 'Pick?', options: ['A', 'B'] }] },
      { questions: [{ question: 'Pick?', is_multi_select: true }] },
      { questions: [{ question: 'Pick?', options: [{ label: 123 }] }] },
      { questions: [{ question: 'Pick?', unknownField: true }] },
    ]) {
      expect(parseMcpAskUserInput(rejectedAskUserInput).ok).toBe(false);
      expect(resolveAskQuestionToolCall('mcp__imcodes-memory__ask_user', rejectedAskUserInput)?.questions).toEqual([]);
      expect(resolveAskQuestionToolCall('call_mcp_tool', {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: rejectedAskUserInput,
      })?.questions).toEqual([]);
      expect(extractAskQuestionsFromToolCallPayload({
        tool: 'mcp__imcodes-memory__ask_user',
        input: rejectedAskUserInput,
      })).toEqual([]);
    }
    expect(extractAskQuestionsFromToolName('Run mcp_imcodes-memory_ask_user {"question":"Choose"}')).toEqual([]);
  });

  it('accepts host-injected string toolSummary wrapper metadata on ask_user calls while rejecting non-string toolSummary and unknown fields', () => {
    const liveQuestions = [
      {
        question: 'Confirm pricing formula?',
        header: 'Pricing',
        options: [{ label: 'Formula A (Recommended)' }, { label: 'Formula B' }],
      },
      {
        question: 'Confirm target environment?',
        header: 'Environment',
        options: [{ label: 'Staging' }, { label: 'Prod' }],
      },
    ];
    const withToolSummary = {
      questions: liveQuestions,
      toolSummary: 'Confirm pricing formula and target environment for 50 QIDD points-zone goods',
    };

    // Direct ACP Run mcp_imcodes-memory_ask_user
    const direct = resolveAskQuestionToolCall('Run mcp_imcodes-memory_ask_user', withToolSummary);
    expect(direct).toEqual({
      canonicalToolName: 'ask_question',
      isWrapper: false,
      isMcpAskUser: true,
      inputForEmptyCheck: { questions: liveQuestions },
      questions: [
        {
          question: 'Confirm pricing formula?',
          header: 'Pricing',
          options: [{ label: 'Formula A (Recommended)' }, { label: 'Formula B' }],
        },
        {
          question: 'Confirm target environment?',
          header: 'Environment',
          options: [{ label: 'Staging' }, { label: 'Prod' }],
        },
      ],
    });

    // Inline JSON tool title with toolSummary
    const inlineWithSummary = `Run mcp_imcodes-memory_ask_user ${JSON.stringify(withToolSummary)}`;
    expect(extractAskQuestionsFromToolName(inlineWithSummary)).toHaveLength(2);
    expect(resolveAskQuestionToolCall(inlineWithSummary, undefined)?.questions).toHaveLength(2);

    // call_mcp_tool wrapper with toolSummary on outer wrapper and/or inside Arguments
    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions },
      toolSummary: 'Confirm pricing formula',
    })?.questions).toHaveLength(2);
    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: withToolSummary,
      toolSummary: 'Outer summary',
    })?.questions).toHaveLength(2);

    // Web/App fallback payload extraction (object, _callPayloadInput, JSON string, and call_mcp_tool wrappers + inline JSON)
    expect(extractAskQuestionsFromToolCallPayload({
      tool: 'Run mcp_imcodes-memory_ask_user',
      input: withToolSummary,
    })).toHaveLength(2);
    expect(extractAskQuestionsFromToolCallPayload({
      tool: 'mcp_imcodes-memory_ask_user',
      _callPayloadInput: JSON.stringify(withToolSummary),
    })).toHaveLength(2);
    const wrappedCallPayload = {
      tool: 'call_mcp_tool',
      input: {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: withToolSummary,
        toolSummary: 'Outer summary',
      },
    };
    expect(isAskQuestionToolCallPayload(wrappedCallPayload)).toBe(true);
    expect(extractAskQuestionsFromToolCallPayload(wrappedCallPayload)).toHaveLength(2);

    const inlineWrapperTool = `Run call_mcp_tool ${JSON.stringify({
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: withToolSummary,
      toolSummary: 'Outer inline summary',
    })}`;
    expect(resolveAskQuestionToolCall(inlineWrapperTool, undefined)?.questions).toHaveLength(2);
    expect(extractAskQuestionsFromToolName(inlineWrapperTool)).toHaveLength(2);
    expect(isAskQuestionToolCallPayload({ tool: inlineWrapperTool })).toBe(true);
    expect(extractAskQuestionsFromToolCallPayload({ tool: inlineWrapperTool })).toHaveLength(2);

    // Ordinary non-ask call_mcp_tool must never match as ask-question
    const nonAskWrapperPayload = {
      tool: 'call_mcp_tool',
      input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
    };
    expect(isAskQuestionToolCallPayload(nonAskWrapperPayload)).toBe(false);
    expect(extractAskQuestionsFromToolCallPayload(nonAskWrapperPayload)).toEqual([]);

    // toolSummary alone without questions yields empty inputForEmptyCheck ONLY for MCP ask_user;
    // native AskUserQuestion / ask_question retain original inputForEmptyCheck unchanged.
    const waitingOnly = resolveAskQuestionToolCall('Run mcp_imcodes-memory_ask_user', {
      toolSummary: 'Waiting for parameters...',
    });
    expect(waitingOnly?.questions).toEqual([]);
    expect(waitingOnly?.inputForEmptyCheck).toEqual({});

    const nativeAskUser = resolveAskQuestionToolCall('AskUserQuestion', { toolSummary: 'Metadata' });
    expect(nativeAskUser?.questions).toEqual([]);
    expect(nativeAskUser?.inputForEmptyCheck).toEqual({ toolSummary: 'Metadata' });

    const nativeWrapped = resolveAskQuestionToolCall('call_mcp_tool', {
      ToolName: 'AskUserQuestion',
      Arguments: { toolSummary: 'Metadata' },
    });
    expect(nativeWrapped?.questions).toEqual([]);
    expect(nativeWrapped?.inputForEmptyCheck).toEqual({ toolSummary: 'Metadata' });

    // Direct parseMcpAskUserInput remains strict, and extractor paths reject non-string toolSummary (inner OR outer) or extra unknown keys
    expect(parseMcpAskUserInput(withToolSummary).ok).toBe(false);
    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions },
      toolSummary: 123,
    })?.questions).toEqual([]);
    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: withToolSummary,
      toolSummary: null,
    })?.questions).toEqual([]);
    expect(extractAskQuestionsFromToolCallPayload({
      tool: 'call_mcp_tool',
      input: {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: withToolSummary,
        toolSummary: 123,
      },
    })).toEqual([]);
    for (const invalidInput of [
      { questions: liveQuestions, toolSummary: 123 },
      { questions: liveQuestions, toolSummary: 'Valid summary', unknownRootKey: 'x' },
      { questions: liveQuestions, extraUnknown: 'foo' },
      { questions: [{ question: 'Pick?', unknownField: true }], toolSummary: 'Valid summary' },
    ]) {
      expect(resolveAskQuestionToolCall('Run mcp_imcodes-memory_ask_user', invalidInput)?.questions).toEqual([]);
      expect(resolveAskQuestionToolCall('call_mcp_tool', {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: invalidInput,
      })?.questions).toEqual([]);
      expect(extractAskQuestionsFromToolCallPayload({
        tool: 'Run mcp_imcodes-memory_ask_user',
        input: invalidInput,
      })).toEqual([]);
    }

    // Inline JSON + host-placeholder input falls back identically on daemon and Web,
    // while explicit non-empty invalid input stops fallback on BOTH daemon and Web.
    const inlineDirectTool = `Run mcp_imcodes-memory_ask_user ${JSON.stringify({ questions: liveQuestions })}`;
    const inlineWrappedTool = `Run call_mcp_tool ${JSON.stringify({
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions },
    })}`;
    expect(resolveAskQuestionToolCall(inlineDirectTool, { toolSummary: 'Host metadata only' })?.questions).toHaveLength(2);
    expect(resolveAskQuestionToolCall(inlineWrappedTool, { toolSummary: 'Host metadata only' })?.questions).toHaveLength(2);
    expect(extractAskQuestionsFromToolCallPayload(
      { tool: inlineDirectTool, input: { toolSummary: 'Host metadata only' } },
      'toolSummary: Host metadata only',
    )).toHaveLength(2);
    expect(extractAskQuestionsFromToolCallPayload(
      { tool: inlineWrappedTool, input: { toolSummary: 'Host metadata only' } },
      'toolSummary: Host metadata only',
    )).toHaveLength(2);
    expect(isAskQuestionToolCallPayload(
      { tool: inlineWrappedTool, input: { toolSummary: 'Host metadata only' } },
      'toolSummary: Host metadata only',
    )).toBe(true);

    // Explicit non-empty invalid input must stop fallback even when inline JSON is valid
    for (const invalidInput of [
      { questions: liveQuestions, toolSummary: 123 },
      { questions: [] },
      { questions: liveQuestions, extraUnknown: 'foo' },
    ]) {
      expect(resolveAskQuestionToolCall(inlineDirectTool, invalidInput)?.questions).toEqual([]);
      expect(extractAskQuestionsFromToolCallPayload({ tool: inlineDirectTool, input: invalidInput })).toEqual([]);
    }
    const invalidWrappedWithInline = {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions, toolSummary: 123 },
    };
    expect(resolveAskQuestionToolCall(inlineWrappedTool, invalidWrappedWithInline)?.questions).toEqual([]);
    expect(extractAskQuestionsFromToolCallPayload({ tool: inlineWrappedTool, input: invalidWrappedWithInline })).toEqual([]);
    const nonAskWrappedWithInline = {
      ServerName: 'imcodes-memory',
      ToolName: 'search_memory',
      Arguments: { query: 'test' },
    };
    expect(resolveAskQuestionToolCall(inlineWrappedTool, nonAskWrappedWithInline)).toBeNull();
    expect(isAskQuestionToolCallPayload({ tool: inlineWrappedTool, input: nonAskWrappedWithInline })).toBe(false);
    expect(extractAskQuestionsFromToolCallPayload({ tool: inlineWrappedTool, input: nonAskWrappedWithInline })).toEqual([]);

    // Merged ChatView payloads overwrite `input` with synthetic display text ("... ✓") while keeping `_callPayloadInput`.
    // Synthetic `payload.input` must NEVER preempt inline JSON or `_resultDetail.input`.
    expect(extractAskQuestionsFromToolCallPayload({
      tool: inlineDirectTool,
      input: 'Host metadata only ✓',
      _merged: true,
      _callPayloadInput: { toolSummary: 'Host metadata only' },
    })).toHaveLength(2);
    expect(extractAskQuestionsFromToolCallPayload({
      tool: 'Run mcp_imcodes-memory_ask_user',
      input: 'Host metadata only ✓',
      _merged: true,
      _callPayloadInput: { toolSummary: 'Host metadata only' },
      _resultDetail: { input: withToolSummary },
    })).toHaveLength(2);
    expect(extractAskQuestionsFromToolCallPayload({
      tool: inlineWrappedTool,
      input: 'Host metadata only ✓',
      _merged: true,
      _callPayloadInput: { toolSummary: 'Host metadata only' },
      _resultDetail: {
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: withToolSummary,
        },
      },
    })).toHaveLength(2);
    // Explicit invalid `_callPayloadInput` or `_resultDetail.input` on merged payloads still fails closed without falling back to inline JSON
    expect(extractAskQuestionsFromToolCallPayload({
      tool: inlineDirectTool,
      input: '✓',
      _merged: true,
      _callPayloadInput: { questions: liveQuestions, toolSummary: 123 },
      _resultDetail: { input: withToolSummary },
    })).toEqual([]);
    expect(extractAskQuestionsFromToolCallPayload({
      tool: inlineDirectTool,
      input: '✓',
      _merged: true,
      _callPayloadInput: { toolSummary: 'Host metadata only' },
      _resultDetail: { input: { questions: liveQuestions, toolSummary: 123 } },
    })).toEqual([]);

    // Antigravity ACP "MCP Tool ask_user" + call_mcp_tool wrapper payload (live call_9924740466854945939 shape)
    const mcpToolWrapperInput = {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions },
    };
    const mcpToolWrapperWithSummary = {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: withToolSummary,
      toolSummary: 'Outer ACP summary',
    };
    for (const toolTitle of [
      'MCP Tool ask_user',
      'MCP Tool imcodes-memory/ask_user',
      'MCP Tool mcp_imcodes-memory_ask_user',
      'MCP Tool call_mcp_tool',
      'mcp:imcodes-memory:call_mcp_tool',
      'imcodes_memory_call_mcp_tool',
    ]) {
      const resolved = resolveAskQuestionToolCall(toolTitle, mcpToolWrapperInput);
      expect(resolved?.canonicalToolName).toBe('ask_question');
      expect(resolved?.isWrapper).toBe(true);
      expect(resolved?.isMcpAskUser).toBe(true);
      expect(resolved?.questions).toHaveLength(2);
      expect(resolveAskQuestionToolCall(toolTitle, mcpToolWrapperWithSummary)?.questions).toHaveLength(2);
      expect(isAskQuestionToolCallPayload({ tool: toolTitle, input: mcpToolWrapperInput })).toBe(true);
      expect(extractAskQuestionsFromToolCallPayload({ tool: toolTitle, input: mcpToolWrapperInput })).toHaveLength(2);
    }
    // Unwrapped direct { questions } under "MCP Tool ask_user" and provider-prefixed namespaces also resolve cleanly
    for (const directTitle of ['MCP Tool ask_user', 'mcp:imcodes-memory:ask_user', 'imcodes_memory_ask_user', 'imcodes-memory-ask_user']) {
      expect(resolveAskQuestionToolCall(directTitle, { questions: liveQuestions })?.questions).toHaveLength(2);
      expect(extractAskQuestionsFromToolCallPayload({ tool: directTitle, input: withToolSummary })).toHaveLength(2);
    }

    // Negative boundary checks for "MCP Tool *" and strict wrapper/unwrapped rejection
    expect(resolveAskQuestionToolCall('MCP Tool search_memory', {
      ServerName: 'imcodes-memory',
      ToolName: 'search_memory',
      Arguments: { query: 'test' },
    })).toBeNull();
    expect(isAskQuestionToolCallPayload({
      tool: 'MCP Tool search_memory',
      input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
    })).toBe(false);
    expect(resolveAskQuestionToolCall('MCP Tool ask_user', {
      ServerName: 'imcodes-memory',
      ToolName: 'search_memory',
      Arguments: { query: 'test' },
    })).toBeNull();
    expect(isAskQuestionToolCallPayload({
      tool: 'MCP Tool ask_user',
      input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
    })).toBe(false);
    expect(resolveAskQuestionToolCall('MCP Tool ask_user', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions, unknownField: true },
    })?.questions).toEqual([]);
    expect(resolveAskQuestionToolCall('MCP Tool ask_user', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { question: 'bad' },
    })?.questions).toEqual([]);
    expect(resolveAskQuestionToolCall('ask_user', {
      questions: liveQuestions,
      ToolName: 'ask_user',
    })?.questions).toEqual([]);

    // Outer strict ask_user identity MUST NOT be bypassed by a mismatched inner native alias
    // (e.g. ToolName: 'ask_question') or by unexpected keys / invalid toolSummary on the outer wrapper.
    for (const bypassAttempt of [
      {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_question',
        Arguments: { questions: liveQuestions, unknownField: true },
        toolSummary: 123,
      },
      {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_question',
        Arguments: { questions: liveQuestions },
      },
      {
        ServerName: 'imcodes-memory',
        ToolName: 'AskUserQuestion',
        Arguments: { question: 'Bypass?', options: ['Yes', 'No'] },
      },
      {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: { questions: liveQuestions },
        unknownField: true,
      },
      {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: { questions: liveQuestions },
        toolSummary: 123,
      },
    ]) {
      expect(resolveAskQuestionToolCall('MCP Tool ask_user', bypassAttempt)?.questions).toEqual([]);
      expect(extractAskQuestionsFromToolCallPayload({ tool: 'MCP Tool ask_user', input: bypassAttempt })).toEqual([]);
    }
    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ServerName: 'imcodes-memory',
      ToolName: 'ask_user',
      Arguments: { questions: liveQuestions },
      unknownOuter: true,
    })?.questions).toEqual([]);
    expect(extractAskQuestionsFromToolCallPayload({
      tool: 'call_mcp_tool',
      input: {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: { questions: liveQuestions },
        unknownOuter: true,
      },
    })).toEqual([]);

    // Existing call_mcp_tool wrapping native AskUserQuestion still preserves permissive extraction
    expect(resolveAskQuestionToolCall('call_mcp_tool', {
      ToolName: 'AskUserQuestion',
      Arguments: { question: 'Pick?', options: ['A', 'B'] },
    })?.questions).toEqual([{ question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }]);
  });

  it('normalizes OpenCode multiple + Copilot choices and parses ordered answers', () => {
    expect(normalizeAskQuestionsPayload([
      {
        question: 'Select modules',
        header: 'Modules',
        multiple: true,
        options: [{ label: 'Web', description: 'UI' }, { label: 'Daemon', description: 'Core' }],
      },
      {
        question: 'Choose runtime',
        choices: ['Local', 'Cloud'],
      },
    ])).toEqual([
      {
        question: 'Select modules',
        header: 'Modules',
        multiSelect: true,
        options: [{ label: 'Web', description: 'UI' }, { label: 'Daemon', description: 'Core' }],
      },
      {
        question: 'Choose runtime',
        options: [{ label: 'Local' }, { label: 'Cloud' }],
      },
    ]);

    expect(parseAskQuestionAnswers(
      [
        { header: 'Modules', multiSelect: true },
        { header: 'Env', multiSelect: false },
        { header: 'Optional' },
      ],
      '[Modules] Web, Daemon\n[Env] Prod, US-East\n[Optional] skip',
    )).toEqual([
      ['Web', 'Daemon'],
      ['Prod, US-East'],
      [],
    ]);
  });

  it('preserves explicit recommended flags and detects EN/ZH recommended option markers without negative false positives', () => {
    expect(normalizeAskQuestionsPayload([
      {
        question: 'Deploy?',
        options: [
          { label: 'Proceed safely', recommended: true },
          { label: 'Abort', isRecommended: false },
          { label: 'Force', is_recommended: false },
        ],
      },
    ])).toEqual([
      {
        question: 'Deploy?',
        options: [
          { label: 'Proceed safely', recommended: true },
          { label: 'Abort', recommended: false },
          { label: 'Force', recommended: false },
        ],
      },
    ]);

    for (const positive of [
      { label: '(Recommended) Use SQLite' },
      { label: '(recommended) Use SQLite' },
      { label: 'Use SQLite (Recommended)' },
      { label: '[Recommended] Staging' },
      { label: 'Staging [Recommended]' },
      { label: '（推荐）继续执行' },
      { label: '继续执行（推荐）' },
      { label: '(推荐) 方案 A' },
      { label: '【推荐】默认模式' },
      { label: '默认模式[推荐]' },
      { label: 'Any label', recommended: true },
    ]) {
      expect(isRecommendedAskOption(positive), JSON.stringify(positive)).toBe(true);
    }

    for (const negative of [
      { label: '(Not recommended) Delete everything' },
      { label: 'Delete everything (Not recommended)' },
      { label: '高风险（不推荐）' },
      { label: '（不推荐）跳过检查' },
      { label: 'Do not recommend this option' },
      { label: 'Skip recommended setup' },
      { label: 'Plain option' },
      { label: 'Plain option', recommended: false },
    ]) {
      expect(isRecommendedAskOption(negative), JSON.stringify(negative)).toBe(false);
    }
  });

  it('builds default selection sets respecting single-select, multi-select, non-recommended, and free-text boundaries', () => {
    const defaults = getDefaultAskQuestionSelections([
      {
        header: 'Single',
        question: 'Pick one',
        options: [
          { label: 'Not recommended' },
          { label: '(Recommended) First safe' },
          { label: 'Second (Recommended)' },
        ],
      },
      {
        header: 'Multi',
        question: 'Pick many',
        multiSelect: true,
        options: [
          { label: 'Lint (Recommended)' },
          { label: 'Manual only' },
          { label: '（推荐）Typecheck' },
        ],
      },
      {
        header: 'Plain',
        question: 'No recommended choice here',
        options: [{ label: 'Alpha' }, { label: 'Beta' }],
      },
      {
        header: 'Free',
        question: 'Enter details',
      },
    ]);

    expect(defaults.map((s) => [...s])).toEqual([
      [1],    // single-select picks only the first recommended option
      [0, 2], // multi-select picks all recommended options
      [],     // no recommended marker -> unselected
      [],     // free-text -> empty set
    ]);

    const sigBase = getAskQuestionSignature([
      { header: 'Env', question: 'Pick env', options: [{ label: '(Recommended) Staging' }, { label: 'Prod' }] },
    ]);
    const sigClone = getAskQuestionSignature([
      { header: 'Env', question: 'Pick env', options: [{ label: '(Recommended) Staging' }, { label: 'Prod' }] },
    ]);
    const sigMovedRec = getAskQuestionSignature([
      { header: 'Env', question: 'Pick env', options: [{ label: 'Staging' }, { label: '(Recommended) Prod' }] },
    ]);
    const sigBoolRec = getAskQuestionSignature([
      { header: 'Env', question: 'Pick env', options: [{ label: 'Staging', recommended: true }, { label: 'Prod' }] },
    ]);
    expect(sigClone).toBe(sigBase);
    expect(sigMovedRec).not.toBe(sigBase);
    expect(sigBoolRec).not.toBe(sigMovedRec);
  });

  it('buildDefaultAskQuestionAnswer returns answer and label only when every question has a recommended option', () => {
    expect(buildDefaultAskQuestionAnswer([])).toBeNull();

    expect(buildDefaultAskQuestionAnswer([
      {
        header: 'Deploy',
        question: 'Proceed to staging?',
        options: [{ label: 'Staging (Recommended)' }, { label: 'Abort' }],
      },
    ])).toEqual({
      answer: '[Deploy] Staging (Recommended)',
      summaryLabel: 'Staging (Recommended)',
    });

    expect(buildDefaultAskQuestionAnswer([
      {
        header: 'Env',
        question: 'Choose environment',
        options: [{ label: 'Alpha' }, { label: 'Beta (推荐)' }],
      },
      {
        header: 'Checks',
        question: 'Which checks?',
        multiSelect: true,
        options: [
          { label: 'Unit', recommended: true },
          { label: 'Lint', recommended: true },
          { label: 'Manual' },
        ],
      },
    ])).toEqual({
      answer: '[Env] Beta (推荐)\n[Checks] Unit, Lint',
      summaryLabel: 'Beta (推荐) · Unit, Lint',
    });

    expect(buildDefaultAskQuestionAnswer([
      {
        header: 'Env',
        question: 'Choose environment',
        options: [{ label: 'Staging (Recommended)' }, { label: 'Prod' }],
      },
      {
        header: 'Branch',
        question: 'Pick branch',
        options: [{ label: 'main' }, { label: 'dev' }],
      },
    ])).toBeNull();

    expect(buildDefaultAskQuestionAnswer([
      {
        header: 'Reason',
        question: 'Why?',
      },
    ])).toBeNull();

    const longLabel = 'A'.repeat(75);
    expect(buildDefaultAskQuestionAnswer([
      {
        question: 'Confirm?',
        options: [{ label: longLabel, recommended: true }],
      },
    ])).toEqual({
      answer: longLabel,
      summaryLabel: `${'A'.repeat(57)}...`,
    });
  });

  it('distinguishes strict MCP ask_user payloads from blocking native ask tools and non-ask MCP tools', () => {
    const validQuestions = [{ question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }];
    expect(isMcpAskUserToolCallPayload({ tool: 'mcp__imcodes-memory__ask_user', input: { questions: validQuestions } })).toBe(true);
    expect(isMcpAskUserToolCallPayload({
      tool: 'MCP Tool ask_user',
      input: { ServerName: 'imcodes-memory', ToolName: 'ask_user', Arguments: { questions: validQuestions } },
    })).toBe(true);
    expect(isMcpAskUserToolCallPayload({
      tool: 'call_mcp_tool',
      input: { ServerName: 'imcodes-memory', ToolName: 'ask_user', Arguments: { questions: validQuestions } },
    })).toBe(true);

    // Blocking native tools, invalid schemas, empty inputs, and non-ask MCP tools return false
    expect(isMcpAskUserToolCallPayload({ tool: 'AskUserQuestion', input: { questions: validQuestions } })).toBe(false);
    expect(isMcpAskUserToolCallPayload({ tool: 'Run ask_question', input: { question: 'Proceed?', options: ['Yes', 'No'] } })).toBe(false);
    expect(isMcpAskUserToolCallPayload({ tool: 'mcp__imcodes-memory__ask_user', input: { questions: [] } })).toBe(false);
    expect(isMcpAskUserToolCallPayload({ tool: 'mcp__imcodes-memory__ask_user', input: { question: 'Invalid top-level' } })).toBe(false);
    expect(isMcpAskUserToolCallPayload({
      tool: 'call_mcp_tool',
      input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
    })).toBe(false);

    expect(isAsyncFallbackMcpAskToolCallEvent({
      type: 'tool.call',
      payload: { tool: 'Run mcp_imcodes-memory_ask_user', input: { questions: validQuestions } },
    })).toBe(true);
    expect(isAsyncFallbackMcpAskToolCallEvent({
      type: 'tool.call',
      payload: { tool: 'Run mcp_imcodes-memory_ask_user', _toolFailed: true, input: { questions: validQuestions } },
    })).toBe(false);
    expect(isAsyncFallbackMcpAskToolCallEvent({
      type: 'ask.question',
      payload: { nonBlocking: true, questions: validQuestions },
    })).toBe(false);
  });
});
