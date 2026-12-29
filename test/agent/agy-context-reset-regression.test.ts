import { describe, expect, it, vi } from 'vitest';
import { AgyContextUsage } from '../../src/agent/agy-context-usage.js';
import { AgyAcpProvider } from '../../src/agent/providers/agy-acp.js';
import type { ProviderUsageUpdate } from '../../src/agent/transport-provider.js';

function createProviderWithState(sessionId = 'deck_test_agy_ctx') {
  const provider = new AgyAcpProvider();
  const usageUpdates: ProviderUsageUpdate[] = [];
  provider.onUsage((_sid, update) => usageUpdates.push(update));
  const nativeId = 'native-conv-ctx-1';
  const state: Record<string, any> = {
    routeId: sessionId,
    acpSessionId: nativeId,
    model: 'gemini-4-hydrogen-high',
    confirmedModel: 'gemini-4-hydrogen-high',
    turnModel: 'gemini-4-hydrogen-high',
    currentText: '',
    currentMessageId: `${nativeId}:step:968`,
    toolCalls: new Map(),
    toolCallSignatures: new Map(),
    emittedToolSignatures: new Map(),
    promptInFlight: true,
    agyReactive: false,
    agyTurnStartedAtMs: Date.now() - 1000,
    turnGeneration: 1,
    activePromptGenerations: new Set([1]),
    agyContextUsage: new AgyContextUsage(),
  };
  (provider as any).sessions.set(sessionId, state);
  return { provider, sessionId, nativeId, state, usageUpdates };
}

describe('AGY context reset and cumulative billing regressions', () => {
  it('AgyContextUsage.normalize lets explicit snake_case step readings supersede nativeUsed and rejects >1.05x cumulative sums', () => {
    const meter = new AgyContextUsage();

    // Seed native used/size from ACP usage_update
    const seeded = meter.normalize({ used: 45_000, size: 1_048_576 });
    expect(seeded).toMatchObject({
      input_tokens: 45_000,
      cache_read_input_tokens: 0,
      model_context_window: 1_048_576,
    });

    // Legacy camelCase billing fields must NOT override sticky nativeUsed
    expect(meter.normalize({ inputTokens: 10, outputTokens: 5 })).toMatchObject({
      input_tokens: 45_000,
      output_tokens: 5,
    });

    // Explicit snake_case PLANNER_RESPONSE step reading supersedes nativeUsed
    const step = meter.normalize({ input_tokens: 3_130, cache_read_tokens: 431_468, output_tokens: 210 });
    expect(step).toEqual({
      input_tokens: 3_130,
      cache_read_input_tokens: 431_468,
      output_tokens: 210,
      model_context_window: 1_048_576,
    });

    // Implausible cumulative billing total (2,469,834 > 1,048,576 * 1.05) must NOT clobber valid 434,598 occupancy
    const afterCumulative = meter.normalize({
      input_tokens: 436_652,
      cache_read_input_tokens: 2_033_182,
      output_tokens: 999,
    });
    expect(afterCumulative.input_tokens).toBe(3_130);
    expect(afterCumulative.cache_read_input_tokens).toBe(431_468);
    expect(afterCumulative.output_tokens).toBe(999);
    expect(afterCumulative.model_context_window).toBe(1_048_576);

    // Implausible `used` must NOT clobber valid occupancy either
    const afterHugeUsed = meter.normalize({ used: 2_500_000, size: 1_048_576 });
    expect(afterHugeUsed.input_tokens).toBe(3_130);
    expect(afterHugeUsed.cache_read_input_tokens).toBe(431_468);

    // Fresh meter with no prior native occupancy omits implausible >1.05x raw tokens
    const fresh = new AgyContextUsage();
    const freshBad = fresh.normalize({ input_tokens: 436_652, cache_read_tokens: 2_033_182, model_context_window: 1_048_576, output_tokens: 120 });
    expect(freshBad.input_tokens).toBeUndefined();
    expect(freshBad.cache_read_input_tokens).toBeUndefined();
    expect(freshBad.output_tokens).toBe(120);
    expect(fresh.hasNativeOccupancy).toBe(false);
  });

  it('recovers context occupancy on PLANNER_RESPONSE during reactive-overlap compaction without polluting turn output billing', () => {
    const { provider, sessionId, nativeId, state, usageUpdates } = createProviderWithState();
    state.agyContextUsage.normalize({ size: 1_048_576 });
    state.agyReactive = true;
    state.promptInFlight = true;
    state.agyTurnOutputTokens = 50;
    state.agyTurnOutputComplete = true;

    // 1. Compaction CHECKPOINT resets meter to ~12k and sets agyCompactedInTurn
    (provider as any).handleAgyTranscriptRow(sessionId, state, nativeId, {
      step_index: 428,
      type: 'CHECKPOINT',
      source: 'SYSTEM',
      status: 'DONE',
      content: `# Resuming from a compaction\n${'summary '.repeat(3_000)}`,
    });
    expect(state.agyCompactedInTurn).toBe(true);
    expect(state.agyLatestStepUsage).toBeUndefined();

    // 2. Two consecutive overlapping reactive PLANNER_RESPONSE steps climb 115,000 -> 224,331
    //    while belongsToCurrentTurn is false
    const emitReactiveStep = (stepIndex: number, inputTokens: number, cacheTokens: number, outputTokens: number) => {
      (provider as any).handleAgyTranscriptRow(sessionId, state, nativeId, {
        step_index: stepIndex,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        content: 'working...',
        tool_calls: [{ name: 'read_file', args: {} }],
        input_tokens: inputTokens,
        cache_read_tokens: cacheTokens,
        output_tokens: outputTokens,
      });
    };

    emitReactiveStep(430, 5_000, 110_000, 400);
    expect(state.agyCompactedInTurn).toBe(false);
    expect(state.agyLatestStepUsage).toEqual({
      input_tokens: 5_000,
      cache_read_tokens: 110_000,
    });
    expect(usageUpdates[usageUpdates.length - 1]!.usage).toMatchObject({
      input_tokens: 5_000,
      cache_read_input_tokens: 110_000,
      model_context_window: 1_048_576,
    });

    emitReactiveStep(432, 4_331, 220_000, 900);
    expect(state.agyLatestStepUsage).toEqual({
      input_tokens: 4_331,
      cache_read_tokens: 220_000,
    });
    // Per-turn output billing must stay scoped to belongsToCurrentTurn
    expect(state.agyTurnOutputTokens).toBe(50);
    expect(state.agyTurnOutputComplete).toBe(true);

    const lastUsage = usageUpdates[usageUpdates.length - 1]!.usage;
    expect(lastUsage.input_tokens).toBe(4_331);
    expect(lastUsage.cache_read_input_tokens).toBe(220_000);
    expect(lastUsage.context_usage_estimated).toBeUndefined();
    expect(lastUsage.model_context_window).toBe(1_048_576);

    // 3. Successor foreground turn (new turnGeneration) must stay isolated from late reactive usage
    state.turnGeneration = 2;
    state.agyLatestStepUsage = { input_tokens: 700, cache_read_tokens: 0 };
    const countBeforeLate = usageUpdates.length;
    emitReactiveStep(434, 120, 0, 3);
    expect(state.agyLatestStepUsage).toEqual({ input_tokens: 700, cache_read_tokens: 0 });
    expect(usageUpdates).toHaveLength(countBeforeLate);
  });

  it('settleTurn prefers single-step agyLatestStepUsage over cumulative PromptResponse.usage even when agyNativeUsedInTurn is true, and emits the resolved messageId', () => {
    const { provider, sessionId, nativeId, state, usageUpdates } = createProviderWithState();
    const expectedMessageId = `${nativeId}:step:968`;
    state.currentMessageId = expectedMessageId;
    state.currentText = 'Done';
    state.agyContextUsage.normalize({ used: 100_000, size: 1_048_576 });
    state.agyNativeUsedInTurn = true;
    state.agyLatestStepUsage = {
      input_tokens: 3_130,
      cache_read_tokens: 431_468,
      output_tokens: 200,
    };
    state.agyTurnOutputTokens = 1_500;
    state.agyTurnOutputComplete = true;
    // Simulate cumulative 6-step billing total summed by capturePromptUsage
    state.lastTurnUsage = {
      inputTokens: 436_652,
      cachedReadTokens: 2_033_182,
      outputTokens: 1_800,
    };

    const completeSpy = vi.fn();
    provider.onComplete(completeSpy);

    (provider as any).settleTurn(sessionId, state, 1, 'end_turn');

    const finalized = usageUpdates.filter((u) => u.finalized === true);
    expect(finalized).toHaveLength(1);
    expect(finalized[0]!.messageId).toBe(expectedMessageId);
    expect(finalized[0]!.usage.input_tokens).toBe(3_130);
    expect(finalized[0]!.usage.cache_read_input_tokens).toBe(431_468);
    expect(finalized[0]!.usage.output_tokens).toBe(1_500);
    expect(finalized[0]!.usage.model_context_window).toBe(1_048_576);
  });
});
