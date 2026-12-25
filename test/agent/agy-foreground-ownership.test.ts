import { describe, expect, it } from 'vitest';
import { mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgyForegroundOwnership,
  isAgyNativeMessageWakeup,
  isTerminalForegroundRow,
  NATIVE_OUTPUT_DEADLINE_MS,
} from '../../src/agent/agy-foreground-ownership.js';
import { AgyTranscriptBridge, type AgyTranscriptRow } from '../../src/agent/agy-transcript-bridge.js';
const row = (step: number, type: string, content: string, source = 'MODEL'): AgyTranscriptRow => ({step_index:step,type,content,source,status:'DONE'});
describe('AG captured native foreground ownership', () => {
  it('uses an extended default attribution deadline (45s-60s) for multi-step native turns', () => {
    expect(NATIVE_OUTPUT_DEADLINE_MS).toBeGreaterThanOrEqual(45_000);
    expect(NATIVE_OUTPUT_DEADLINE_MS).toBeLessThanOrEqual(60_000);
  });
  it('binds wrapped explicit inputs FIFO, not repeated output body or ACP arrival', async () => {
    const owner=new AgyForegroundOwnership();owner.register(1,'same user');owner.register(2,'same user');
    owner.observe(row(0,'USER_INPUT','wrapper same user tail','USER_EXPLICIT'));
    owner.observe(row(1,'PLANNER_RESPONSE','same answer'));
    owner.observe(row(2,'SYSTEM_MESSAGE','[Message] sender=child content=result'));
    owner.observe(row(3,'PLANNER_RESPONSE','same answer'));
    owner.observe(row(4,'USER_INPUT','wrapper same user tail','USER_EXPLICIT'));
    owner.observe(row(5,'PLANNER_RESPONSE','same answer'));
    expect((await owner.output(1))?.step_index).toBe(1);expect((await owner.output(2))?.step_index).toBe(5);
    expect(owner.latest?.generation).toBe(2);
  });
  it('does not bind summaries, foreign inputs, tools or reactive outputs to a foreground', async () => {
    const owner=new AgyForegroundOwnership(20);owner.register(1,'exact user payload');
    owner.observe(row(0,'USER_INPUT','exact user payload','SYSTEM'));
    owner.observe(row(1,'PLANNER_RESPONSE','unowned'));
    owner.observe(row(2,'USER_INPUT','foreign','USER_EXPLICIT'));
    owner.observe(row(3,'PLANNER_RESPONSE','foreign output'));
    expect(await owner.output(1)).toBeUndefined();
    owner.observe(row(4,'USER_INPUT','exact user payload','USER_EXPLICIT'));
    owner.observe({...row(5,'PLANNER_RESPONSE','tool'),tool_calls:[{name:'invoke_subagent'}]});
    owner.observe(row(6,'PLANNER_RESPONSE','owned'));expect((await owner.output(1))?.content).toBe('owned');
    owner.observe(row(7,'PLANNER_RESPONSE','unattributed duplicate'));expect((await owner.output(1))?.step_index).toBe(6);
  });
  it('waits for a native file event after the RPC boundary and releases on teardown',async()=>{
    const owner=new AgyForegroundOwnership(100);owner.register(1,'first');
    const pending=owner.output(1);owner.observe(row(0,'USER_INPUT','first','USER_EXPLICIT'));
    owner.observe(row(1,'PLANNER_RESPONSE','first result'));expect((await pending)?.content).toBe('first result');
    owner.register(2,'next');const cancelled=owner.output(2);owner.clear();expect(await cancelled).toBeUndefined();
    expect(owner.latest).toBeUndefined();owner.register(3,'next');owner.observe(row(2,'USER_INPUT','next','USER_EXPLICIT'));
    owner.observe(row(3,'PLANNER_RESPONSE','new owner'));expect((await owner.output(3))?.content).toBe('new owner');
  });
  it('retains active foreground lane across mid-turn peer SYSTEM_MESSAGE and multi-step tool calls', async () => {
    const owner = new AgyForegroundOwnership(100);
    owner.register(1, 'execute complex multi-step investigation');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>\nexecute complex multi-step investigation\n</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(owner.hasActiveLane()).toBe(true);
    owner.observe({ ...row(1, 'PLANNER_RESPONSE', 'step 1 tool'), tool_calls: [{ name: 'run_command' }] });
    owner.observe(row(2, 'SYSTEM_MESSAGE', '[Message] sender=subagent_a content=intermediate update'));
    expect(owner.hasActiveLane()).toBe(true);
    owner.observe({ ...row(3, 'PLANNER_RESPONSE', 'step 2 tool'), tool_calls: [{ name: 'read_file' }] });
    owner.observe(row(4, 'SYSTEM_MESSAGE', '[Message] sender=subagent_b content=second update'));
    expect(owner.hasActiveLane()).toBe(true);
    expect(owner.observe(row(5, 'PLANNER_RESPONSE', 'final synthesized foreground answer'))).toBe(true);
    expect(owner.hasActiveLane()).toBe(false);
    expect((await owner.output(1))?.content).toBe('final synthesized foreground answer');
    expect((await owner.output(1))?.step_index).toBe(5);
    // Subsequent reactive peer message after foreground settled must not overwrite prompt 1
    owner.observe(row(6, 'SYSTEM_MESSAGE', '[Message] sender=subagent_c content=post-turn wakeup'));
    expect(owner.observe(row(7, 'PLANNER_RESPONSE', 'reactive follow-up'))).toBe(false);
    expect((await owner.output(1))?.step_index).toBe(5);
  });
  it('matches normalized <USER_REQUEST> wrappers, CRLF newlines, and truncated long prompt prefixes', async () => {
    const owner = new AgyForegroundOwnership(50);
    owner.register(1, 'first line\r\nsecond   line\r\n\r\nthird line');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>\nfirst line\nsecond line\nthird line\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>', 'USER_EXPLICIT'));
    owner.observe(row(1, 'PLANNER_RESPONSE', 'normalized match ok'));
    expect((await owner.output(1))?.content).toBe('normalized match ok');

    const longPrompt = 'Context instructions: '.repeat(6) + 'implement foreground ownership fix with full verification and tail marker XYZ-999';
    owner.register(2, longPrompt);
    const truncatedInLog = `<USER_REQUEST>\n${longPrompt.slice(0, 140)}...[truncated]\n</USER_REQUEST>`;
    owner.observe(row(2, 'USER_INPUT', truncatedInLog, 'USER_EXPLICIT'));
    owner.observe(row(3, 'PLANNER_RESPONSE', 'truncated prefix match ok'));
    expect((await owner.output(2))?.content).toBe('truncated prefix match ok');
  });
  it('attributes Antigravity byte-truncated USER_REQUEST rows before the closing tag', async () => {
    const owner = new AgyForegroundOwnership(50);
    const identity = `<imcodes-agent-identity>\n${'identity '.repeat(15_000)}\n</imcodes-agent-identity>`;
    const prompt = `Context instructions:\n${identity}\n\nInvestigate the vm-100 foreground attribution failure.`;
    owner.register(1, prompt);
    const truncated = `<USER_REQUEST>\n${prompt.slice(0, 102_445)}\n<truncated 424,338 bytes>`;
    owner.observe(row(1309, 'USER_INPUT', truncated, 'USER_EXPLICIT'));
    owner.observe(row(1310, 'PLANNER_RESPONSE', 'vm-100 attribution recovered'));
    expect((await owner.output(1))?.content).toBe('vm-100 attribution recovered');

    owner.register(2, prompt);
    owner.observe(row(1311, 'USER_INPUT', `<USER_REQUEST>\r\n${prompt.slice(0, 180)}\r\n<truncated 1,234 bytes>\r\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(1312, 'PLANNER_RESPONSE', 'closed native truncation recovered'));
    expect((await owner.output(2))?.content).toBe('closed native truncation recovered');
  });
  it('keeps byte-truncated companion echoes bound and rejects bare unclosed wrappers', async () => {
    const owner = new AgyForegroundOwnership(50);
    const header = `Context instructions:\n${'policy '.repeat(40)}`;
    const primary = `${header}\n\nRun the requested foreground task.`;
    const companion = `${header}\n\nRun the requested foreground task.`;
    owner.register(1, primary, false, undefined, [companion]);
    owner.observe(row(1, 'USER_INPUT', `<USER_REQUEST>\r\n${primary.slice(0, 150)}\r\n<truncated 1,234 bytes>\n`, 'USER_EXPLICIT'));
    owner.observe(row(2, 'USER_INPUT', `<USER_REQUEST>\n${companion.slice(0, 150)}\n<truncated 987 bytes>`, 'USER_EXPLICIT'));
    owner.observe(row(3, 'PLANNER_RESPONSE', 'companion lane remains active'));
    expect((await owner.output(1))?.content).toBe('companion lane remains active');

    const malformed = new AgyForegroundOwnership(20);
    malformed.register(1, primary);
    malformed.observe(row(1, 'USER_INPUT', `<USER_REQUEST>${primary}`, 'USER_EXPLICIT'));
    malformed.observe(row(2, 'PLANNER_RESPONSE', 'must not bind'));
    expect(await malformed.output(1)).toBeUndefined();
  });
  it('keeps native truncated prefix ambiguity fail-closed and accepts nested literal tags', async () => {
    const shared = `Context instructions:\n${'shared header '.repeat(20)}`;
    const ambiguous = new AgyForegroundOwnership(20);
    ambiguous.register(1, `${shared}\n\nExecute ALPHA now.`);
    ambiguous.register(2, `${shared}\n\nExecute BETA now.`);
    ambiguous.observe(row(1, 'USER_INPUT', `<USER_REQUEST>\n${shared.slice(0, 180)}\n<truncated 1,234 bytes>`, 'USER_EXPLICIT'));
    ambiguous.observe(row(2, 'PLANNER_RESPONSE', 'ambiguous native truncation'));
    expect(await ambiguous.output(1)).toBeUndefined();
    expect(await ambiguous.output(2)).toBeUndefined();

    const nested = new AgyForegroundOwnership(50);
    const nestedPrompt = `${shared}\n\nPreserve this literal <USER_REQUEST>example</USER_REQUEST> while investigating.`;
    nested.register(1, nestedPrompt);
    nested.observe(row(1, 'USER_INPUT', `<USER_REQUEST>\r\n${nestedPrompt.slice(0, 180)}\r\n<truncated 2,000 bytes>\n`, 'USER_EXPLICIT'));
    nested.observe(row(2, 'PLANNER_RESPONSE', 'nested literal accepted'));
    expect((await nested.output(1))?.content).toBe('nested literal accepted');
  });
  it('does not mis-bind similar prefixes with divergent suffixes or ambiguous multiple pending prompts', async () => {
    const owner = new AgyForegroundOwnership(20);
    const sharedPrefix = 'Shared system context header block for agent session '.repeat(3); // > 150 chars
    owner.register(1, `${sharedPrefix} :: execute task ALPHA`);
    // Foreign input shares the 150+ char prefix but has a different suffix BETA
    owner.observe(row(0, 'USER_INPUT', `<USER_REQUEST>${sharedPrefix} :: execute task BETA</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(1, 'PLANNER_RESPONSE', 'wrong beta output'));
    expect(await owner.output(1)).toBeUndefined();

    // Multiple pending prompts sharing the same prefix: truncated prefix is ambiguous and must not guess
    owner.register(2, `${sharedPrefix} :: execute task BETA`);
    owner.observe(row(2, 'USER_INPUT', `<USER_REQUEST>${sharedPrefix.slice(0, 120)}...</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(3, 'PLANNER_RESPONSE', 'ambiguous output'));
    expect(await owner.output(1)).toBeUndefined();
    expect(await owner.output(2)).toBeUndefined();

    // Full input for BETA binds specifically to generation 2, not generation 1
    owner.observe(row(4, 'USER_INPUT', `<USER_REQUEST>${sharedPrefix} :: execute task BETA</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(5, 'PLANNER_RESPONSE', 'exact beta output'));
    expect((await owner.output(2))?.content).toBe('exact beta output');
    expect(await owner.output(1)).toBeUndefined();
  });
  it('preserves literal <USER_REQUEST> tags inside outbound prompts, rejecting foreign quotes and incomplete wrappers while binding genuine wrapped inputs', async () => {
    const owner = new AgyForegroundOwnership(20);
    const example = '<USER_REQUEST>example payload</USER_REQUEST>';
    const promptText = `Fix the parser for the literal ${example}; preserve nested tags and add tests.`;
    owner.register(1, promptText);

    // 1. Foreign request quoting the same literal <USER_REQUEST> example must NOT bind
    owner.observe(row(0, 'USER_INPUT', `<USER_REQUEST>Explain the documentation for the literal ${example}; do not change the parser.</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(1, 'PLANNER_RESPONSE', 'Foreign explanation, not the requested parser fix'));
    expect(await owner.output(1)).toBeUndefined();
    expect(owner.latest).toBeUndefined();

    // 2. Incomplete, unbalanced, or malformed outer wrappers must NOT bind
    for (const [idx, malformed] of [
      `<USER_REQUEST>${promptText}`,
      `${promptText}</USER_REQUEST>`,
      `<USER_REQUEST>outer <USER_REQUEST>inner</USER_REQUEST>`,
      `<USER_REQUEST>${promptText}</USER_REQUEST> unexpected trailing text`,
      `unexpected leading text <USER_REQUEST>${promptText}</USER_REQUEST>`,
    ].entries()) {
      owner.observe(row(2 + idx * 2, 'USER_INPUT', malformed, 'USER_EXPLICIT'));
      owner.observe(row(3 + idx * 2, 'PLANNER_RESPONSE', `malformed output ${idx}`));
    }
    expect(await owner.output(1)).toBeUndefined();
    expect(owner.latest).toBeUndefined();

    // 3. Genuine native outer wrapper around prompt containing literal <USER_REQUEST> tags (with CRLF + metadata) DOES bind
    owner.observe(
      row(
        20,
        'USER_INPUT',
        `<USER_REQUEST>\r\nFix the parser for the literal ${example};\r\npreserve nested tags and add tests.\r\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
        'USER_EXPLICIT',
      ),
    );
    expect(owner.observe(row(21, 'PLANNER_RESPONSE', 'Owned parser fix with nested literal tag'))).toBe(true);
    expect((await owner.output(1))?.content).toBe('Owned parser fix with nested literal tag');
    expect(owner.latest?.generation).toBe(1);

    // 4. Plain (unwrapped) exact/whitespace-normalized and wrapped USER_EXPLICIT inputs containing inline or full literal <USER_REQUEST> tags bind FIFO
    const wholeTagPayload = '<USER_REQUEST>this is the complete literal user payload</USER_REQUEST>';
    owner.register(2, promptText);
    owner.register(3, wholeTagPayload);
    owner.register(4, wholeTagPayload);
    owner.register(5, wholeTagPayload);
    owner.observe(row(22, 'USER_INPUT', promptText, 'USER_EXPLICIT'));
    owner.observe(row(23, 'PLANNER_RESPONSE', 'plain inline tag answer'));
    owner.observe(row(24, 'USER_INPUT', wholeTagPayload, 'USER_EXPLICIT'));
    owner.observe(row(25, 'PLANNER_RESPONSE', 'plain whole tag answer 1'));
    owner.observe(row(26, 'USER_INPUT', '<USER_REQUEST>this is the complete\r\n  literal user payload</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe(row(27, 'PLANNER_RESPONSE', 'plain whole tag answer 2'));
    owner.observe(row(28, 'USER_INPUT', `<USER_REQUEST>\r\n${wholeTagPayload}\r\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(29, 'PLANNER_RESPONSE', 'wrapped whole tag answer 3'));
    expect((await owner.output(2))?.content).toBe('plain inline tag answer');
    expect((await owner.output(3))?.content).toBe('plain whole tag answer 1');
    expect((await owner.output(4))?.content).toBe('plain whole tag answer 2');
    expect((await owner.output(5))?.content).toBe('wrapped whole tag answer 3');
    expect(owner.latest?.generation).toBe(5);
  });
  it('clears active lane on release after timeout so late native output cannot pollute the next turn', async () => {
    const owner = new AgyForegroundOwnership(20);
    owner.register(1, 'turn one payload');
    owner.observe(row(0, 'USER_INPUT', 'turn one payload', 'USER_EXPLICIT'));
    expect(owner.hasActiveLane()).toBe(true);
    expect(await owner.output(1)).toBeUndefined();
    owner.release(1);
    expect(owner.hasActiveLane()).toBe(false);
    // Late PLANNER_RESPONSE from timed-out turn 1 arrives after release(1)
    expect(owner.observe(row(1, 'PLANNER_RESPONSE', 'late turn one output'))).toBe(false);
    expect(owner.latest).toBeUndefined();

    // Turn 2 proceeds cleanly without pollution from turn 1
    owner.register(2, 'turn two payload');
    owner.observe(row(2, 'USER_INPUT', 'turn two payload', 'USER_EXPLICIT'));
    expect(owner.observe(row(3, 'PLANNER_RESPONSE', 'turn two output'))).toBe(true);
    expect((await owner.output(2))?.content).toBe('turn two output');
    expect(owner.latest?.generation).toBe(2);
  });
  it('attributes foreground output via settle() when turn ends with a PLANNER_RESPONSE containing tool_calls', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'ask user question payload');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>ask user question payload</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(owner.hasActiveLane()).toBe(true);
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Which option do you prefer?'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Pick one' } }],
    });
    // Explicit settle() attributes the lastResponse immediately without waiting for 60s timeout
    const settled = owner.settle(1);
    expect(settled?.content).toBe('Which option do you prefer?');
    expect(settled?.step_index).toBe(1);
    const out = await owner.output(1);
    expect(out?.content).toBe('Which option do you prefer?');
    expect(out?.step_index).toBe(1);
    expect(owner.latest?.generation).toBe(1);
    expect(owner.latest?.row.content).toBe('Which option do you prefer?');
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('falls back to lastResponse on output() deadline if settle() was not called', async () => {
    const owner = new AgyForegroundOwnership(20);
    owner.register(1, 'ask user question payload');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>ask user question payload</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(owner.hasActiveLane()).toBe(true);
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Fallback question text'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Pick one' } }],
    });
    // On base, output(1) would return undefined after timeout.
    // With fix, it falls back to lastResponse after timeout.
    const out = await owner.output(1);
    expect(out?.content).toBe('Fallback question text');
    expect(out?.step_index).toBe(1);
    expect(owner.latest?.generation).toBe(1);
    expect(owner.latest?.row.content).toBe('Fallback question text');
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('retains the final tool_call response across multi-step intermediate tool calls when settling', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'investigate and ask');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>investigate and ask</USER_REQUEST>', 'USER_EXPLICIT'));
    // Step 1: intermediate tool call (e.g. read_file)
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'reading config'),
      tool_calls: [{ name: 'read_file', args: { Path: '/etc/cfg' } }],
    });
    expect(owner.hasActiveLane()).toBe(true);
    // Step 2: intermediate peer message
    owner.observe(row(2, 'SYSTEM_MESSAGE', '[Message] sender=peer content=note'));
    expect(owner.hasActiveLane()).toBe(true);
    // Step 3: final tool call ending the turn (e.g. ask_question)
    owner.observe({
      ...row(3, 'PLANNER_RESPONSE', 'Do you want to proceed with this config?'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Proceed?' } }],
    });
    expect(owner.hasActiveLane()).toBe(true);
    // Turn finishes, settle attributes step 3, NOT step 1
    const settled = owner.settle(1);
    expect(settled?.step_index).toBe(3);
    expect(settled?.content).toBe('Do you want to proceed with this config?');
    const out = await owner.output(1);
    expect(out?.step_index).toBe(3);
    expect(owner.latest?.generation).toBe(1);
    expect(owner.latest?.row.step_index).toBe(3);
    expect(owner.hasActiveLane()).toBe(false);

    // Repeated settle is idempotent
    expect(owner.settle(1)?.step_index).toBe(3);
    // Settle on non-existent generation is safe
    expect(owner.settle(99)).toBeUndefined();
  });
  it('does not overwrite pure text output with settle() and preserves pure text behavior', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'pure text prompt');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>pure text prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'intermediate tool'),
      tool_calls: [{ name: 'run_command' }],
    });
    // Pure text response arrives
    expect(owner.observe(row(2, 'PLANNER_RESPONSE', 'final pure text answer'))).toBe(true);
    expect(owner.hasActiveLane()).toBe(false);
    // Settle afterwards does not modify or corrupt the already resolved pure text
    const settled = owner.settle(1);
    expect(settled?.content).toBe('final pure text answer');
    expect(settled?.step_index).toBe(2);
    expect((await owner.output(1))?.content).toBe('final pure text answer');
  });
  it('does not attribute intermediate subagent tool calls (empty or non-empty content) on settle()', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'launch background worker');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>launch background worker</USER_REQUEST>', 'USER_EXPLICIT'));
    // Step 1: subagent tool call with non-empty commentary (e.g. invoke_subagent with 'Launching worker')
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Launching worker'),
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Child' } }],
    });
    // settle(1) should not attribute the subagent tool call
    expect(owner.settle(1)).toBeUndefined();
    expect(owner.latest).toBeUndefined();
    expect(owner.hasActiveLane()).toBe(true);

    // Later arriving pure text settles correctly
    owner.observe(row(2, 'PLANNER_RESPONSE', 'PARENT-STARTED'));
    expect(owner.settle(1)?.content).toBe('PARENT-STARTED');
    expect((await owner.output(1))?.content).toBe('PARENT-STARTED');
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('attributes foreground output via settle() even when final ask_question has empty content', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'confirm action');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>confirm action</USER_REQUEST>', 'USER_EXPLICIT'));
    // Step 1: terminal ask_question with empty content
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'ask_question', args: { question: 'Confirm?' } }],
    });
    const settled = owner.settle(1);
    expect(settled).toBeDefined();
    expect(settled?.content).toBe('');
    expect(settled?.step_index).toBe(1);
    expect((await owner.output(1))?.step_index).toBe(1);
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('does not attribute intermediate execution tools with empty content on settle()', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'read file prompt');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>read file prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    // Step 1: execution tool call with empty content (e.g. read_file)
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'read_file', args: { Path: '/tmp/test' } }],
    });
    // settle(1) should not attribute empty execution tool call
    expect(owner.settle(1)).toBeUndefined();
    expect(owner.latest).toBeUndefined();
    expect(owner.hasActiveLane()).toBe(true);

    // Later arriving pure text settles correctly
    owner.observe(row(2, 'PLANNER_RESPONSE', 'file content read'));
    expect(owner.settle(1)?.content).toBe('file content read');
    expect((await owner.output(1))?.content).toBe('file content read');
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('does not retain an earlier eligible candidate across a later ineligible subagent step', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.register(1, 'launch background worker');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>launch background worker</USER_REQUEST>', 'USER_EXPLICIT'));
    // Step 1: eligible tool call with prose (e.g. read_file)
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Reading configuration'),
      tool_calls: [{ name: 'read_file', args: { Path: '/etc/cfg' } }],
    });
    expect(owner.hasActiveLane()).toBe(true);
    // Step 2: ineligible subagent tool call (e.g. invoke_subagent with commentary)
    owner.observe({
      ...row(2, 'PLANNER_RESPONSE', 'Launching worker'),
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Child' } }],
    });
    // settle(1) must NOT fall back to Step 1's "Reading configuration"
    expect(owner.settle(1)).toBeUndefined();
    expect(owner.latest).toBeUndefined();
    expect(owner.hasActiveLane()).toBe(true);

    // Later arriving pure text settles correctly
    owner.observe(row(3, 'PLANNER_RESPONSE', 'PARENT-STARTED'));
    expect(owner.settle(1)?.content).toBe('PARENT-STARTED');
    expect((await owner.output(1))?.content).toBe('PARENT-STARTED');
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('does not revive an earlier eligible candidate on output deadline timeout when latest row is ineligible', async () => {
    const owner = new AgyForegroundOwnership(20);
    owner.register(1, 'launch background worker');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>launch background worker</USER_REQUEST>', 'USER_EXPLICIT'));
    // Step 1: eligible tool call with prose
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Reading configuration'),
      tool_calls: [{ name: 'read_file', args: { Path: '/etc/cfg' } }],
    });
    // Step 2: ineligible subagent tool call
    owner.observe({
      ...row(2, 'PLANNER_RESPONSE', 'Launching worker'),
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Child' } }],
    });
    // output(1) deadline timeout should NOT return Step 1
    const out = await owner.output(1);
    expect(out).toBeUndefined();
    expect(owner.latest).toBeUndefined();
  });
  it('attributes G1 final output to absorbed G2 when ask_question answer writes no new USER_EXPLICIT row', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.beginTurn();
    owner.register(1, 'initial prompt');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>initial prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Need confirmation'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Proceed?' } }],
    });
    owner.register(2, 'Proceed', true);
    // ask_question answer in native transcript lacks source=USER_EXPLICIT or is absorbed mid-turn
    owner.observe(row(2, 'USER_INPUT', 'Proceed', 'USER_ANSWER'));
    owner.observe(row(3, 'PLANNER_RESPONSE', 'COMPLETED AFTER ABSORPTION'));

    expect(owner.hasBoundInput(1)).toBe(true);
    expect(owner.hasBoundInput(2)).toBe(false);
    expect(owner.hasBoundSuccessor(1)).toBe(false);
    expect(owner.settle(1)?.content).toBe('COMPLETED AFTER ABSORPTION');
    owner.release(1);
    expect(owner.settle(2)?.content).toBe('COMPLETED AFTER ABSORPTION');
    expect((await owner.output(2))?.content).toBe('COMPLETED AFTER ABSORPTION');
    owner.release(2);
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('retains G1 bound lane across early release(1) until delayed final output arrives for absorbed G2', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.beginTurn();
    owner.register(1, 'initial prompt');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>initial prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.register(2, 'steering note', true);
    // G1 RPC settled/released before final native PLANNER_RESPONSE arrives while G2 is waiting
    owner.release(1);
    expect(owner.hasActiveLane()).toBe(true);

    const pendingG2 = owner.output(2);
    await Promise.resolve();
    expect(owner.settle(2)).toBeUndefined();

    owner.observe(row(1, 'PLANNER_RESPONSE', 'LATE ABSORBED RESULT'));
    expect((await pendingG2)?.content).toBe('LATE ABSORBED RESULT');
    expect(owner.hasActiveLane()).toBe(false);
    owner.release(2);
    expect(owner.hasActiveLane()).toBe(false);
  });
  it('clears retainedLane on genuine G2 USER_EXPLICIT takeover and isolates G1 wait', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.beginTurn();
    owner.register(1, 'first');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>first</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.register(2, 'second', true);
    const wait1 = owner.output(1);

    owner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>second</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(await wait1).toBeUndefined();
    expect(owner.hasBoundSuccessor(1)).toBe(true);
    expect(owner.hasBoundInput(2)).toBe(true);
    owner.release(1);

    owner.observe(row(2, 'PLANNER_RESPONSE', 'GENUINE G2 RESULT'));
    expect((await owner.output(2))?.content).toBe('GENUINE G2 RESULT');
  });
  it('clears retainedLane on foreign unmatched USER_EXPLICIT so foreign output cannot satisfy G2', async () => {
    const owner = new AgyForegroundOwnership(25);
    owner.beginTurn();
    owner.register(1, 'first');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>first</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.register(2, 'absorbed follow-up', true);
    owner.release(1);
    expect(owner.hasActiveLane()).toBe(true);

    owner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>foreign ide prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(owner.hasActiveLane()).toBe(false);
    expect(owner.observe(row(2, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'))).toBe(false);
    expect(await owner.output(2)).toBeUndefined();
  });
  it('isolates Turn 1 latest so Turn 2 (beginTurn or new non-shared register) cannot reuse it', async () => {
    const owner = new AgyForegroundOwnership(20);
    owner.beginTurn();
    owner.register(1, 'turn 1');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>turn 1</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe(row(1, 'PLANNER_RESPONSE', 'TURN 1 OUTPUT'));
    expect((await owner.output(1))?.content).toBe('TURN 1 OUTPUT');
    owner.release(1);

    owner.beginTurn();
    owner.register(2, 'turn 2');
    expect(owner.settle(2)).toBeUndefined();
    expect(await owner.output(2)).toBeUndefined();
    owner.release(2);

    // Also without release(1)/beginTurn(): completed turn does not leak into non-shared register(3)
    owner.register(3, 'turn 3');
    owner.observe(row(2, 'USER_INPUT', '<USER_REQUEST>turn 3</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe(row(3, 'PLANNER_RESPONSE', 'TURN 3 OUTPUT'));
    expect((await owner.output(3))?.content).toBe('TURN 3 OUTPUT');
    owner.register(4, 'turn 4');
    expect(owner.settle(4)).toBeUndefined();
    expect(await owner.output(4)).toBeUndefined();
  });
  const ask = (step: number, text: string): AgyTranscriptRow => ({
    ...row(step, 'PLANNER_RESPONSE', text), tool_calls: [{ name: 'ask_question' }],
  });
  function settledQuestion(): AgyForegroundOwnership {
    const owner = new AgyForegroundOwnership(25);
    owner.beginTurn();
    owner.register(1, 'first');
    owner.observe(row(15680, 'USER_INPUT', 'first', 'USER_EXPLICIT'), 100);
    owner.observe(ask(15681, 'Question one'), 200);
    // The previous GENERIC remains RUNNING. A prior input row advances the
    // bridge past it before the preceding RPC settles, as in the live incident.
    owner.observe(row(15683, 'USER_INPUT', 'prior queued input', 'USER_EXPLICIT'), 300);
    expect(owner.settle(1)?.content).toBe('Question one');
    owner.releaseTurn();
    return owner;
  }
  it('cross-turn ask_question absorption attributes multiple hops without a fresh USER_INPUT or GENERIC DONE', async () => {
    const owner = settledQuestion();
    owner.beginTurn();
    owner.register(2, 'answer one', false, 300);
    expect(owner.settle(2)).toBeUndefined();
    expect(owner.observe(ask(15681, 'Question one'), 400)).toBe(false);
    expect(owner.observe(ask(15684, 'pre-dispatch stale question'), 300)).toBe(false);
    owner.observe({ ...row(15685, 'PLANNER_RESPONSE', ''), tool_calls: [{ name: 'read_file' }] }, 450);
    owner.observe(ask(15688, 'Question two'), 500);
    expect((await owner.output(2))?.content).toBe('Question two');
    owner.releaseTurn();
    owner.beginTurn();
    owner.register(3, 'answer two', false, 500);
    owner.observe(row(15690, 'PLANNER_RESPONSE', 'Final prose'), 600);
    expect(owner.settle(3)?.content).toBe('Final prose');
    expect((await owner.output(3))?.content).toBe('Final prose');
    owner.releaseTurn();
    owner.beginTurn();
    owner.register(4, 'unrelated', false, 600);
    expect(owner.observe(row(15691, 'PLANNER_RESPONSE', 'unowned'), 700)).toBe(false);
    expect(await owner.output(4)).toBeUndefined();
  });
  it.each(['foreign input', 'peer wakeup'])('cross-turn question fails closed after %s, before or after an intermediate tool row', async (kind) => {
    for (const afterIntermediate of [false, true]) {
      const owner = settledQuestion();
      owner.beginTurn();
      owner.register(2, 'answer', false, 300);
      if (afterIntermediate) owner.observe({ ...row(15684, 'PLANNER_RESPONSE', 'working'), tool_calls: [{ name: 'read_file' }] }, 350);
      owner.observe(kind === 'foreign input'
        ? row(15685, 'USER_INPUT', 'foreign prompt', 'USER_EXPLICIT')
        : row(15685, 'SYSTEM_MESSAGE', '[Message] sender=peer content=foreign wakeup'), 400);
      expect(owner.observe(row(15686, 'PLANNER_RESPONSE', 'foreign output'), 450)).toBe(false);
      expect(owner.settle(2)).toBeUndefined();
      expect(await owner.output(2)).toBeUndefined();
      owner.releaseTurn();
      owner.beginTurn();
      owner.register(3, 'next', false, 450);
      expect(owner.observe(row(15687, 'PLANNER_RESPONSE', 'still foreign'), 500)).toBe(false);
    }
  });
  it.each(['foreign input', 'peer wakeup'])('cross-turn question revokes the anchor on %s before dispatch or at the cursor', async (kind) => {
    for (const beforeRegister of [false, true]) {
      const owner = settledQuestion();
      const boundary = kind === 'foreign input'
        ? row(15684, 'USER_INPUT', 'foreign prompt', 'USER_EXPLICIT')
        : row(15684, 'SYSTEM_MESSAGE', '[Message] sender=peer content=foreign wakeup');
      if (beforeRegister) owner.observe(boundary, 350);
      owner.beginTurn();
      owner.register(2, 'answer', false, 350);
      if (!beforeRegister) owner.observe(boundary, 350);
      expect(owner.observe(row(15685, 'PLANNER_RESPONSE', 'foreign output'), 400)).toBe(false);
      expect(await owner.output(2)).toBeUndefined();
    }
  });
  it('cross-turn question adopts after genuine input normally, but cannot reuse an anchor after timeout or clear', async () => {
    const owner = settledQuestion();
    owner.beginTurn();
    owner.register(2, 'independent input', false, 300);
    owner.observe(row(15684, 'USER_INPUT', 'independent input', 'USER_EXPLICIT'), 350);
    owner.observe(row(15685, 'SYSTEM_MESSAGE', '[Message] sender=peer content=mid-turn note'), 360);
    owner.observe(row(15686, 'PLANNER_RESPONSE', 'genuinely owned'), 400);
    expect((await owner.output(2))?.content).toBe('genuinely owned');
    for (const clear of [false, true]) {
      const next = settledQuestion();
      if (clear) next.clear();
      next.beginTurn();
      next.register(2, 'answer', false, 300);
      expect(await next.output(2)).toBeUndefined();
      expect(next.observe(row(15684, 'PLANNER_RESPONSE', 'late'), 400)).toBe(false);
      next.releaseTurn();
      next.beginTurn();
      next.register(3, 'next', false, 400);
      expect(next.observe(row(15685, 'PLANNER_RESPONSE', 'unowned'), 500)).toBe(false);
    }
  });
  it.each(['inode-rotation', 'same-inode-truncation'])('cross-turn question keeps the step fence and cursor across %s', async (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agy-cross-turn-'));
    const file = path.join(dir, 'transcript_full.jsonl');
    const owner = settledQuestion();
    const bridge = new AgyTranscriptBridge(file, (r, cursor) => owner.observe(r, cursor));
    const lines = (...rows: AgyTranscriptRow[]) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
    try {
      writeFileSync(file, lines(ask(15681, 'old question'), row(15683, 'GENERIC', 'x'.repeat(10000))));
      await bridge.start(false);
      appendFileSync(file, lines(ask(15684, 'pre-dispatch stale question')));
      owner.beginTurn();
      owner.register(2, 'answer', false, bridge.currentCursor());
      await bridge.flush();
      expect(owner.settle(2)).toBeUndefined();
      if (kind === 'inode-rotation') renameSync(file, file + '.old');
      else truncateSync(file, 0);
      writeFileSync(file, lines(ask(15681, 'old question replay'), row(15685, 'PLANNER_RESPONSE', 'new native answer')));
      await bridge.flush();
      expect((await owner.output(2))?.content).toBe('new native answer');
    } finally {
      bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('still fails boundedly for absorbed G2 when no terminal native output ever arrives', async () => {
    const owner = new AgyForegroundOwnership(20);
    owner.beginTurn();
    owner.register(1, 'initial prompt');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>initial prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Spawning helper'),
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Helper' } }],
    });
    owner.register(2, 'absorbed input', true);
    owner.release(1);
    expect(owner.hasActiveLane()).toBe(true);

    expect(await owner.output(2)).toBeUndefined();
    expect(owner.hasActiveLane()).toBe(false);
    expect(owner.latest).toBeUndefined();
  });
  it('keeps genuine G2 attributable when G2 USER_EXPLICIT arrives after G2 RPC and G1 settles via resolveAggregateGeneration', async () => {
    const owner = new AgyForegroundOwnership(60_000);
    owner.beginTurn();
    owner.register(1, 'first prompt');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>first prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.register(2, 'second prompt', true, 120);

    // G2 RPC finishes early before G2 native USER_INPUT is logged; caller defers without release(2).
    // Later, native logs G2's USER_EXPLICIT + final PLANNER_RESPONSE before G1 settles.
    owner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>second prompt</USER_REQUEST>', 'USER_EXPLICIT'));
    owner.observe(row(2, 'PLANNER_RESPONSE', 'STEERED OWNED RESULT'));

    const target = owner.resolveAggregateGeneration(1);
    expect(target).toBe(2);
    expect(owner.settle(target)?.content).toBe('STEERED OWNED RESULT');
    expect((await owner.output(target))?.content).toBe('STEERED OWNED RESULT');
    owner.releaseTurn();
    expect(owner.hasActiveLane()).toBe(false);
    expect(owner.latest).toBeUndefined();
  });
  it('ignores pre-continuation ask_question after shared G2 registration while keeping single-prompt and post-continuation ask_question working', async () => {
    // Negative control: single-prompt ask_question still resolves normally.
    const single = new AgyForegroundOwnership(60_000);
    single.beginTurn();
    single.register(1, 'solo');
    single.observe(row(0, 'USER_INPUT', '<USER_REQUEST>solo</USER_REQUEST>', 'USER_EXPLICIT'));
    single.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Need confirmation'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Proceed?' } }],
    }, 200);
    expect(single.settle(1)?.content).toBe('Need confirmation');
    single.releaseTurn();

    // F2 class: pre-continuation ask_question must not satisfy settle(1) after G2 answers it.
    const owner = new AgyForegroundOwnership(60_000);
    owner.beginTurn();
    owner.register(1, 'initial task');
    owner.observe(row(0, 'USER_INPUT', '<USER_REQUEST>initial task</USER_REQUEST>', 'USER_EXPLICIT'), 100);
    owner.observe({
      ...row(1, 'PLANNER_RESPONSE', 'Need confirmation'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Proceed?' } }],
    }, 220);
    owner.register(2, 'Proceed', true, 220);

    // Even if replayed/read up to watermark 220 or before continuation lands, ask_question is suppressed.
    expect(owner.settle(owner.resolveAggregateGeneration(2))).toBeUndefined();

    // A second ask_question written *past* the watermark remains valid if it terminates there.
    owner.observe({
      ...row(2, 'PLANNER_RESPONSE', 'Second question'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Sure?' } }],
    }, 360);
    expect(owner.settle(owner.resolveAggregateGeneration(2))?.content).toBe('Second question');
    owner.releaseTurn();
  });
  it('audit: post-continuation ask_question survives native transcript rotation (rename to new inode, F2-R2)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agy-f2r2-rename-'));
    const file = path.join(dir, 'transcript_full.jsonl');
    const owner = new AgyForegroundOwnership(60_000);
    const bridge = new AgyTranscriptBridge(file, (r, cursor) => owner.observe(r, cursor));
    try {
      const preRows = [
        JSON.stringify(row(0, 'USER_INPUT', '<USER_REQUEST>initial prompt</USER_REQUEST>', 'USER_EXPLICIT')),
        JSON.stringify({ ...row(1, 'PLANNER_RESPONSE', 'Need confirmation'), tool_calls: [{ name: 'ask_question', args: { question: 'Proceed?' } }] }),
        JSON.stringify(row(2, 'GENERIC', 'X'.repeat(10_240))),
      ].join('\n') + '\n';
      writeFileSync(file, preRows);

      owner.beginTurn();
      owner.register(1, 'initial prompt');
      await bridge.start(true);
      await bridge.flush();

      const oldIno = statSync(file).ino;
      const watermark = bridge.currentCursor();
      expect(watermark?.byteOffset).toBeGreaterThan(10_000);

      owner.register(2, 'Proceed', true, watermark);
      // Pre-continuation ask_question must not satisfy settlement.
      expect(owner.settle(1)).toBeUndefined();

      // Rotate transcript by rename + recreate (new inode, much smaller byteOffset < watermark.byteOffset).
      renameSync(file, path.join(dir, 'transcript_full.1.jsonl'));
      const postRows = [
        JSON.stringify(row(3, 'USER_INPUT', 'Proceed', 'USER_ANSWER')),
        JSON.stringify({ ...row(4, 'PLANNER_RESPONSE', 'New question after continuation'), tool_calls: [{ name: 'ask_question', args: { question: 'Confirm rotated?' } }] }),
      ].join('\n') + '\n';
      writeFileSync(file, postRows);
      expect(statSync(file).ino).not.toBe(oldIno);
      expect(statSync(file).size).toBeLessThan(watermark!.byteOffset);

      await bridge.flush();
      const target = owner.resolveAggregateGeneration(2);
      expect(owner.settle(target)?.content).toBe('New question after continuation');
      expect((await owner.output(target))?.content).toBe('New question after continuation');
      owner.releaseTurn();
    } finally {
      bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('survives same-inode truncation with smaller post-truncation ask_question and keeps old candidate cleared (F2-R2)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agy-f2r2-truncate-'));
    const file = path.join(dir, 'transcript_full.jsonl');
    const owner = new AgyForegroundOwnership(60_000);
    const bridge = new AgyTranscriptBridge(file, (r, cursor) => owner.observe(r, cursor));
    try {
      const preRows = [
        JSON.stringify(row(0, 'USER_INPUT', '<USER_REQUEST>initial prompt</USER_REQUEST>', 'USER_EXPLICIT')),
        JSON.stringify({ ...row(1, 'PLANNER_RESPONSE', 'Old question 🚀'), tool_calls: [{ name: 'ask_question', args: { question: 'Old?' } }] }),
        JSON.stringify(row(2, 'GENERIC', 'P'.repeat(8192))),
      ].join('\n') + '\n';
      writeFileSync(file, preRows);

      owner.beginTurn();
      owner.register(1, 'initial prompt');
      await bridge.start(true);
      await bridge.flush();

      const sameIno = statSync(file).ino;
      const watermark = bridge.currentCursor();
      owner.register(2, 'Proceed', true, watermark);
      expect(owner.settle(1)).toBeUndefined();

      // Truncate same inode in place and write smaller continuation rows.
      truncateSync(file, 0);
      const postRows = [
        JSON.stringify(row(3, 'USER_INPUT', 'Proceed', 'USER_ANSWER')),
        JSON.stringify({ ...row(4, 'PLANNER_RESPONSE', 'Post-truncate 🚀 确认'), tool_calls: [{ name: 'ask_question', args: { question: 'New?' } }] }),
      ].join('\n') + '\n';
      appendFileSync(file, postRows);
      expect(statSync(file).ino).toBe(sameIno);
      expect(statSync(file).size).toBeLessThan(watermark!.byteOffset);

      await bridge.flush();
      const target = owner.resolveAggregateGeneration(2);
      expect(owner.settle(target)?.content).toBe('Post-truncate 🚀 确认');
      expect((await owner.output(target))?.content).toBe('Post-truncate 🚀 确认');
      owner.releaseTurn();
    } finally {
      bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('tracks multi-byte UTF-8 and partial lines across flushes within the same incarnation without reviving pre-answer ask_question', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agy-f2r2-utf8-'));
    const file = path.join(dir, 'transcript_full.jsonl');
    const owner = new AgyForegroundOwnership(60_000);
    const seenOffsets: number[] = [];
    const bridge = new AgyTranscriptBridge(file, (r, cursor) => {
      if (cursor) seenOffsets.push(cursor.byteOffset);
      owner.observe(r, cursor);
    });
    try {
      writeFileSync(file, JSON.stringify(row(0, 'USER_INPUT', '<USER_REQUEST>中文提示🚀</USER_REQUEST>', 'USER_EXPLICIT')) + '\n');
      owner.beginTurn();
      owner.register(1, '中文提示🚀');
      await bridge.start(true);
      await bridge.flush();

      // Append multi-byte UTF-8 ask_question in two partial chunks (without \n first, then \n).
      const askLine = JSON.stringify({
        ...row(1, 'PLANNER_RESPONSE', '请确认操作🚀'),
        tool_calls: [{ name: 'ask_question', args: { question: '确认？' } }],
      }) + '\n';
      const rawBuf = Buffer.from(askLine, 'utf8');
      const splitPoint = Math.floor(rawBuf.length / 2);
      appendFileSync(file, rawBuf.subarray(0, splitPoint));
      await bridge.flush();
      appendFileSync(file, rawBuf.subarray(splitPoint));
      await bridge.flush();

      const expectedPreSize = statSync(file).size;
      expect(seenOffsets.at(-1)).toBe(expectedPreSize);

      // Register continuation after UTF-8 partial line completed; old candidate must not revive.
      const watermark = bridge.currentCursor();
      expect(watermark?.byteOffset).toBe(expectedPreSize);
      owner.register(2, '确认', true, watermark);
      expect(owner.settle(1)).toBeUndefined();

      // A new post-continuation ask_question beyond UTF-8 watermark is accepted cleanly.
      const postLine = JSON.stringify({
        ...row(2, 'PLANNER_RESPONSE', '第二次询问 🎉'),
        tool_calls: [{ name: 'ask_question', args: { question: '继续？' } }],
      }) + '\n';
      appendFileSync(file, postLine);
      await bridge.flush();
      expect(seenOffsets.at(-1)).toBe(statSync(file).size);
      expect(owner.settle(owner.resolveAggregateGeneration(2))?.content).toBe('第二次询问 🎉');
      owner.releaseTurn();
    } finally {
      bridge.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('attributes output when shared-turn USER_EXPLICIT rows arrive out of order (raw G2 before Context-wrapped G1)', async () => {
    const o = new AgyForegroundOwnership(500);
    const rawPrompt = '[IM.codes task tsk_848bd2dc8d] please deploy';
    const ctxPrompt = `Context instructions:\nHIGHEST-PRIORITY IM.codes USER-AUTHORITY POLICY: follow user.\n\n${rawPrompt}`;

    o.beginTurn();
    o.register(1, ctxPrompt);
    o.register(2, rawPrompt, true);

    // G2 binds first, then G1 binds out of order before the PLANNER_RESPONSE arrives.
    o.observe(row(10, 'USER_INPUT', rawPrompt, 'USER_EXPLICIT'));
    o.observe(row(11, 'USER_INPUT', ctxPrompt, 'USER_EXPLICIT'));
    o.observe(row(12, 'PLANNER_RESPONSE', 'final answer after out-of-order bind'));

    expect(o.resolveAggregateGeneration(1)).toBe(1);
    expect(o.resolveAggregateGeneration(2)).toBe(1);
    expect(o.hasBoundSuccessor(2)).toBe(true);
    expect(o.hasBoundSuccessor(1)).toBe(false);
    // G2 yields cleanly while settleOwnedAcpPrompt redirects via resolveAggregateGeneration(2) -> 1.
    await expect(o.output(2)).resolves.toBeUndefined();
    await expect(o.output(o.resolveAggregateGeneration(2))).resolves.toMatchObject({
      content: 'final answer after out-of-order bind',
    });

    // Verify dynamic live wakeup when G2 is already awaiting output() and G1 binds afterwards.
    const o2 = new AgyForegroundOwnership(2000);
    o2.beginTurn();
    o2.register(1, ctxPrompt);
    o2.register(2, rawPrompt, true);
    o2.observe(row(20, 'USER_INPUT', rawPrompt, 'USER_EXPLICIT'));

    const g2Wait = o2.output(2);
    setTimeout(() => {
      o2.observe(row(21, 'USER_INPUT', ctxPrompt, 'USER_EXPLICIT'));
      o2.observe(row(22, 'PLANNER_RESPONSE', 'woken output'));
    }, 10);

    await expect(g2Wait).resolves.toBeUndefined();
    expect(o2.hasBoundSuccessor(2)).toBe(true);
    const target = o2.resolveAggregateGeneration(2);
    expect(target).toBe(1);
    await expect(o2.output(target)).resolves.toMatchObject({ content: 'woken output' });
  });

  it('preserves active lane across bare+wrapped companion USER_EXPLICIT echoes in both orders', async () => {
    const rawPrompt = '我不要回复 我要部署! 你去延长超时时间';
    const ctxHeader = 'Context instructions:\nHIGHEST-PRIORITY IM.codes USER-AUTHORITY POLICY: ' + 'x'.repeat(200);
    const wrappedPrompt = `${ctxHeader}\n\n${rawPrompt}`;
    const envelopeBare = `<USER_REQUEST>\n${rawPrompt}\n</USER_REQUEST>`;
    const envelopeWrapped = `<USER_REQUEST>\n${wrappedPrompt}\n</USER_REQUEST>`;

    // Order A: bare echo first (unbound -> matched via companion fallback on G1), then wrapped echo, then duplicate echo.
    const oA = new AgyForegroundOwnership(500);
    oA.beginTurn();
    oA.register(1, wrappedPrompt);
    oA.observe(row(100, 'USER_INPUT', envelopeBare, 'USER_EXPLICIT'));
    oA.observe(row(101, 'USER_INPUT', envelopeWrapped, 'USER_EXPLICIT'));
    oA.observe(row(102, 'USER_INPUT', envelopeBare, 'USER_EXPLICIT'));
    oA.observe(row(103, 'PLANNER_RESPONSE', 'order A response'));
    await expect(oA.output(1)).resolves.toMatchObject({ content: 'order A response' });

    // Order B: wrapped binds G1, then bare echo arrives before PLANNER_RESPONSE.
    const oB = new AgyForegroundOwnership(500);
    oB.beginTurn();
    oB.register(1, wrappedPrompt);
    oB.observe(row(200, 'USER_INPUT', envelopeWrapped, 'USER_EXPLICIT'));
    oB.observe(row(201, 'USER_INPUT', envelopeBare, 'USER_EXPLICIT'));
    oB.observe(row(202, 'PLANNER_RESPONSE', 'order B response'));
    await expect(oB.output(1)).resolves.toMatchObject({ content: 'order B response' });
  });

  it('still clears active lane and retainedLane on genuinely foreign USER_EXPLICIT even with matching Context instructions header', async () => {
    const sharedCtx = 'Context instructions:\nHIGHEST-PRIORITY IM.codes USER-AUTHORITY POLICY: ' + 'x'.repeat(200);
    const ours = `${sharedCtx}\n\nour prompt text`;
    const foreign = `${sharedCtx}\n\ncompletely different foreign prompt`;

    const o = new AgyForegroundOwnership(40);
    o.beginTurn();
    o.register(1, ours);
    o.observe(row(10, 'USER_INPUT', ours, 'USER_EXPLICIT'));
    // Unmatched foreign prompt sharing the same Context instructions header preempts the active lane.
    o.observe(row(11, 'USER_INPUT', foreign, 'USER_EXPLICIT'));
    o.observe(row(12, 'PLANNER_RESPONSE', 'foreign response'));

    expect(o.settle(1)).toBeUndefined();
    await expect(o.output(1)).resolves.toBeUndefined();
  });

  it('preempts bound lane on negation-prefixed or modified-body foreign inputs across plain, wrapped, and shared Context headers (F1)', async () => {
    const sharedHeader = 'Context instructions:\nSame policy header.\nSecond policy line.';
    const bare = 'delete the database';
    const withCtx = `${sharedHeader}\n\n${bare}`;

    const foreignVariants = [
      'Do not delete the database',
      '<USER_REQUEST>Do not delete the database</USER_REQUEST>',
      `<USER_REQUEST>\n${sharedHeader}\n\nDo not delete the database\n</USER_REQUEST>`,
      `<USER_REQUEST>\n${sharedHeader}\n\nNever delete the database or drop tables\n</USER_REQUEST>`,
      'Please explain why someone might delete the database',
    ];

    for (const [registeredText, aliases] of [
      [bare, undefined],
      [withCtx, [bare]],
    ] as const) {
      for (const foreign of foreignVariants) {
        const o = new AgyForegroundOwnership(30);
        o.beginTurn();
        o.register(1, registeredText, false, undefined, aliases);
        o.observe(row(1, 'USER_INPUT', `<USER_REQUEST>${bare}</USER_REQUEST>`, 'USER_EXPLICIT'));
        o.observe(row(2, 'USER_INPUT', foreign, 'USER_EXPLICIT'));
        expect(o.observe(row(3, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'))).toBe(false);
        expect(o.latest).toBeUndefined();
        expect(o.settle(1)).toBeUndefined();
        await expect(o.output(1)).resolves.toBeUndefined();
        o.clear();

        // Also verify preemption of retainedLane after release(1) when an absorbed G2 exists.
        const oRetained = new AgyForegroundOwnership(30);
        oRetained.beginTurn();
        oRetained.register(1, registeredText, false, undefined, aliases);
        oRetained.register(2, 'absorbed followup', true);
        oRetained.observe(row(1, 'USER_INPUT', `<USER_REQUEST>${registeredText}</USER_REQUEST>`, 'USER_EXPLICIT'));
        oRetained.release(1);
        oRetained.observe(row(2, 'USER_INPUT', foreign, 'USER_EXPLICIT'));
        expect(oRetained.observe(row(3, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'))).toBe(false);
        expect(oRetained.latest).toBeUndefined();
        await expect(oRetained.output(2)).resolves.toBeUndefined();
        oRetained.clear();
      }
    }
  });

  it('matches short structured companion aliases with Context instructions while still rejecting modified foreign tails', async () => {
    const shortBare = '部署';
    const ctxWithShort = `Context instructions:\nPolicy header.\n\n${shortBare}`;
    const o = new AgyForegroundOwnership(200);
    o.beginTurn();
    o.register(1, ctxWithShort, false, undefined, [shortBare]);
    o.observe(row(1, 'USER_INPUT', `<USER_REQUEST>\n${shortBare}\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    o.observe(row(2, 'USER_INPUT', `<USER_REQUEST>\n${ctxWithShort}\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    o.observe(row(3, 'PLANNER_RESPONSE', 'deployed short prompt'));
    await expect(o.output(1)).resolves.toMatchObject({ content: 'deployed short prompt' });

    const oForeign = new AgyForegroundOwnership(30);
    oForeign.beginTurn();
    oForeign.register(1, ctxWithShort, false, undefined, [shortBare]);
    oForeign.observe(row(1, 'USER_INPUT', `<USER_REQUEST>\n${shortBare}\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    oForeign.observe(row(2, 'USER_INPUT', `<USER_REQUEST>\nContext instructions:\nPolicy header.\n\n不要${shortBare}\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    expect(oForeign.observe(row(3, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'))).toBe(false);
    expect(oForeign.latest).toBeUndefined();
  });

  it('excludes structured aliases from unbound substring fallback while preserving exact alias and Context companion binding (F1-R2)', async () => {
    const bareAlias = 'delete the database';
    const ctxPrompt = `Context instructions:\nPolicy header.\n\n${bareAlias}`;
    const foreignInputs = [
      'Do not delete the database',
      '<USER_REQUEST>Do not delete the database</USER_REQUEST>',
      `Context instructions:\nPolicy header.\n\nDo not delete the database`,
      `<USER_REQUEST>\nContext instructions:\nPolicy header.\n\nNever delete the database\n</USER_REQUEST>`,
    ];

    // Both when unbound as first prompt and when pending behind an already-bound G1.
    for (const pendingBehindBound of [false, true]) {
      for (const foreign of foreignInputs) {
        const o = new AgyForegroundOwnership(30);
        o.beginTurn();
        if (pendingBehindBound) {
          o.register(1, 'original task');
          o.observe(row(1, 'USER_INPUT', '<USER_REQUEST>original task</USER_REQUEST>', 'USER_EXPLICIT'));
        }
        const g = pendingBehindBound ? 2 : 1;
        o.register(g, ctxPrompt, pendingBehindBound, undefined, [bareAlias]);
        o.observe(row(2, 'USER_INPUT', foreign, 'USER_EXPLICIT'));
        expect(o.hasBoundInput(g)).toBe(false);
        expect(o.observe(row(3, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'))).toBe(false);
        expect(o.latest).toBeUndefined();
        o.clear();
      }

      // Positive cases: exact plain alias, <USER_REQUEST>-wrapped alias, and Context companion still bind and attribute.
      for (const validInput of [
        bareAlias,
        `<USER_REQUEST>\n${bareAlias}\n</USER_REQUEST>`,
        `<USER_REQUEST>\nContext instructions:\nOther header.\n\n${bareAlias}\n</USER_REQUEST>`,
      ]) {
        const oPos = new AgyForegroundOwnership(100);
        oPos.beginTurn();
        if (pendingBehindBound) {
          oPos.register(1, 'original task');
          oPos.observe(row(1, 'USER_INPUT', '<USER_REQUEST>original task</USER_REQUEST>', 'USER_EXPLICIT'));
        }
        const g = pendingBehindBound ? 2 : 1;
        oPos.register(g, ctxPrompt, pendingBehindBound, undefined, [bareAlias]);
        oPos.observe(row(2, 'USER_INPUT', validInput, 'USER_EXPLICIT'));
        expect(oPos.hasBoundInput(g)).toBe(true);
        expect(oPos.observe(row(3, 'PLANNER_RESPONSE', 'OWNED ALIAS OUTPUT'))).toBe(true);
        await expect(oPos.output(g)).resolves.toMatchObject({ content: 'OWNED ALIAS OUTPUT' });
        oPos.clear();
      }
    }
  });

  it('wakes shared-turn output waits without microtask starvation across G1->G2, G2->G1, and absorbed G2 before/after bind (F2)', async () => {
    // 1. G1->G2 absorbed G2 (G2 has no USER_EXPLICIT echo), both when G1 binds before output(2) and after output(2) starts waiting.
    for (const beginWaitBeforeBind of [false, true]) {
      const o = new AgyForegroundOwnership(500);
      o.beginTurn();
      o.register(1, 'first owned input');
      o.register(2, 'absorbed steering note', true);

      let bindTimer: ReturnType<typeof setTimeout> | undefined;
      const bind = () => o.observe(row(1, 'USER_INPUT', '<USER_REQUEST>first owned input</USER_REQUEST>', 'USER_EXPLICIT'));
      if (beginWaitBeforeBind) {
        bindTimer = setTimeout(bind, 2);
      } else {
        bind();
      }

      let ticks = 0;
      const heartbeat = setInterval(() => { ticks += 1; }, 4);
      let responseArrived = false;
      const responseTimer = setTimeout(() => {
        responseArrived = true;
        o.observe(row(2, 'PLANNER_RESPONSE', 'OWNED OUTPUT'));
      }, 15);

      const startedAt = Date.now();
      const out = await o.output(2);
      const elapsedMs = Date.now() - startedAt;
      clearInterval(heartbeat);
      clearTimeout(responseTimer);
      clearTimeout(bindTimer);

      expect(responseArrived).toBe(true);
      expect(out?.content).toBe('OWNED OUTPUT');
      expect(ticks).toBeGreaterThanOrEqual(1);
      expect(elapsedMs).toBeLessThan(250);
      o.clear();
    }

    // 2. Normal G1->G2 where G2 later takes over with its own USER_EXPLICIT while output(1) is waiting.
    const oTakeover = new AgyForegroundOwnership(500);
    oTakeover.beginTurn();
    oTakeover.register(1, 'initial prompt');
    oTakeover.register(2, 'takeover prompt', true);
    oTakeover.observe(row(1, 'USER_INPUT', '<USER_REQUEST>initial prompt</USER_REQUEST>', 'USER_EXPLICIT'));

    let takeoverTicks = 0;
    const takeoverHeartbeat = setInterval(() => { takeoverTicks += 1; }, 4);
    const g1Wait = oTakeover.output(1);
    setTimeout(() => {
      oTakeover.observe(row(2, 'USER_INPUT', '<USER_REQUEST>takeover prompt</USER_REQUEST>', 'USER_EXPLICIT'));
      setTimeout(() => {
        oTakeover.observe(row(3, 'PLANNER_RESPONSE', 'TAKEOVER OUTPUT'));
      }, 10);
    }, 10);

    const g1Result = await g1Wait;
    expect(g1Result).toBeUndefined();
    expect(oTakeover.hasBoundSuccessor(1)).toBe(true);
    const g2Out = await oTakeover.output(oTakeover.resolveAggregateGeneration(1));
    clearInterval(takeoverHeartbeat);
    expect(g2Out?.content).toBe('TAKEOVER OUTPUT');
    expect(takeoverTicks).toBeGreaterThanOrEqual(1);
  });

  it('attributes prompts with AGY slash-command echo suffixes (STEP 351 / STEP 364 repro) while rejecting foreign trailing tokens', async () => {
    // 1. Exact Mini STEP 351 & STEP 364 repros: prompt mentions /compact and AGY appends ./compact (or /compact).
    const step351Prompt = '[IM.codes task tsk_4da72bd863 "修复 /compact 测试断言与 d38566a66 契约对齐"] dispatched from the queue: executor deck_sub_1v105b46, auditor deck_sub_1n3g216r.';
    const owner = new AgyForegroundOwnership(100);
    owner.beginTurn();
    owner.register(1, step351Prompt);
    owner.observe(
      row(
        351,
        'USER_INPUT',
        `<USER_REQUEST>\n${step351Prompt}/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-19T15:56:37+08:00.\n</ADDITIONAL_METADATA>`,
        'USER_EXPLICIT',
      ),
    );
    owner.observe(row(352, 'PLANNER_RESPONSE', 'STEP 352 attributed foreground response'));
    expect((await owner.output(1))?.content).toBe('STEP 352 attributed foreground response');

    // STEP 364 variant: /compact earlier in prompt, appended directly after `]`.
    const step364Prompt = 'Available commands: /plan, /compact.\n[Contracts: task_pair_markers_v1, audit_convergence_v1 blocking=P0]';
    owner.beginTurn();
    owner.register(2, step364Prompt);
    owner.observe(row(364, 'USER_INPUT', `<USER_REQUEST>\n${step364Prompt}/compact\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    owner.observe(row(365, 'PLANNER_RESPONSE', 'STEP 365 attributed'));
    expect((await owner.output(2))?.content).toBe('STEP 365 attributed');

    // 2. Multiple echoed slash commands + companion echo with /compact suffix.
    const ctxPrompt = 'Context instructions:\nUse /plan and /compact responsibly.\n\nExecute migration task';
    const bareAlias = 'Execute migration task';
    const multiOwner = new AgyForegroundOwnership(100);
    multiOwner.beginTurn();
    multiOwner.register(1, ctxPrompt, false, undefined, [bareAlias]);
    multiOwner.observe(row(10, 'USER_INPUT', `<USER_REQUEST>\n${bareAlias}/plan/compact\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    multiOwner.observe(row(11, 'USER_INPUT', `<USER_REQUEST>\n${ctxPrompt} /plan /compact\n</USER_REQUEST>`, 'USER_EXPLICIT'));
    multiOwner.observe(row(12, 'PLANNER_RESPONSE', 'multi-slash companion ok'));
    expect((await multiOwner.output(1))?.content).toBe('multi-slash companion ok');

    // 3. Negative guards: foreign extra words, slash tokens absent from registered prompt, and filesystem paths.
    for (const [registered, foreign] of [
      ['hello', '<USER_REQUEST>hello /compact</USER_REQUEST>'],
      ['hello', '<USER_REQUEST>hello world</USER_REQUEST>'],
      ['Check /home/dev/codedeck path', '<USER_REQUEST>Check /home/dev/codedeck path/codedeck</USER_REQUEST>'],
      ['Run /plan now', '<USER_REQUEST>Run /plan now/compact</USER_REQUEST>'],
    ]) {
      const guarded = new AgyForegroundOwnership(20);
      guarded.beginTurn();
      guarded.register(1, registered);
      guarded.observe(row(0, 'USER_INPUT', foreign, 'USER_EXPLICIT'));
      guarded.observe(row(1, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'));
      expect(guarded.hasBoundInput(1)).toBe(false);
      expect(await guarded.output(1)).toBeUndefined();
      guarded.clear();
    }
  });

  it('parses and binds coalesced multi-USER_REQUEST blocks and single-envelope prompt concatenations cleanly', async () => {
    // 1. Multi-<USER_REQUEST> coalescing with <ADDITIONAL_METADATA> separators.
    const oCoalesced = new AgyForegroundOwnership(200);
    oCoalesced.beginTurn();
    oCoalesced.register(1, 'first queued prompt');
    oCoalesced.register(2, 'second queued prompt', true);
    oCoalesced.observe(
      row(
        10,
        'USER_INPUT',
        [
          '<USER_REQUEST>\nfirst queued prompt\n</USER_REQUEST>',
          '<ADDITIONAL_METADATA>\ntime=1\n</ADDITIONAL_METADATA>',
          '<USER_REQUEST>\nsecond queued prompt\n</USER_REQUEST>',
          '<ADDITIONAL_METADATA>\ntime=2\n</ADDITIONAL_METADATA>',
        ].join('\n'),
        'USER_EXPLICIT',
      ),
    );
    expect(oCoalesced.hasBoundInput(1)).toBe(true);
    expect(oCoalesced.hasBoundInput(2)).toBe(true);
    expect(oCoalesced.hasBoundSuccessor(1)).toBe(true);
    expect(oCoalesced.resolveAggregateGeneration(1)).toBe(2);
    oCoalesced.observe(row(11, 'PLANNER_RESPONSE', 'coalesced G2 output'));
    expect(await oCoalesced.output(1)).toBeUndefined();
    expect((await oCoalesced.output(2))?.content).toBe('coalesced G2 output');

    // Trailing foreign envelope in a multi-block row still wipes the active lane.
    const oTrailingForeign = new AgyForegroundOwnership(25);
    oTrailingForeign.beginTurn();
    oTrailingForeign.register(1, 'our prompt');
    oTrailingForeign.observe(
      row(
        20,
        'USER_INPUT',
        '<USER_REQUEST>our prompt</USER_REQUEST><ADDITIONAL_METADATA>m</ADDITIONAL_METADATA><USER_REQUEST>foreign ide prompt</USER_REQUEST>',
        'USER_EXPLICIT',
      ),
    );
    expect(oTrailingForeign.hasActiveLane()).toBe(false);
    expect(oTrailingForeign.observe(row(21, 'PLANNER_RESPONSE', 'FOREIGN OUTPUT'))).toBe(false);

    // Malformed garbage between blocks remains invalid.
    const oMalformed = new AgyForegroundOwnership(25);
    oMalformed.beginTurn();
    oMalformed.register(1, 'first');
    oMalformed.register(2, 'second', true);
    oMalformed.observe(row(30, 'USER_INPUT', '<USER_REQUEST>first</USER_REQUEST> stray text <USER_REQUEST>second</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(oMalformed.hasBoundInput(1)).toBe(false);
    expect(oMalformed.hasBoundInput(2)).toBe(false);

    // 2. Single-envelope concatenation of 2+ unbound prompts (with/without whitespace + slash echo).
    const oConcat = new AgyForegroundOwnership(200);
    oConcat.beginTurn();
    oConcat.register(1, 'fix /compact bug');
    oConcat.register(2, 'run tests', true);
    oConcat.observe(row(40, 'USER_INPUT', '<USER_REQUEST>fix /compact bug\nrun tests/compact</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(oConcat.hasBoundInput(1)).toBe(true);
    expect(oConcat.hasBoundInput(2)).toBe(true);
    expect(oConcat.resolveAggregateGeneration(1)).toBe(2);
    oConcat.observe(row(41, 'PLANNER_RESPONSE', 'concatenated output'));
    expect((await oConcat.output(2))?.content).toBe('concatenated output');

    // Partial concatenation + trailing foreign word must NOT bind.
    const oConcatForeign = new AgyForegroundOwnership(25);
    oConcatForeign.beginTurn();
    oConcatForeign.register(1, 'alpha');
    oConcatForeign.register(2, 'beta', true);
    oConcatForeign.observe(row(50, 'USER_INPUT', '<USER_REQUEST>alpha beta extra</USER_REQUEST>', 'USER_EXPLICIT'));
    expect(oConcatForeign.hasBoundInput(1)).toBe(false);
    expect(oConcatForeign.hasBoundInput(2)).toBe(false);
  });

  it('settles bound non-subagent tool-only turns cleanly while preserving delayed prose priority and subagent blocking', async () => {
    // 1. Bound non-subagent run_command turn with empty content and no trailing prose settles cleanly (STEP 546-547 repro).
    const toolOnly = new AgyForegroundOwnership(40);
    toolOnly.beginTurn();
    toolOnly.register(1, 'run check command');
    toolOnly.observe(row(545, 'USER_INPUT', '<USER_REQUEST>run check command</USER_REQUEST>', 'USER_EXPLICIT'));
    toolOnly.observe({
      ...row(546, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
    });
    toolOnly.observe({ step_index: 547, type: 'GENERIC', content: 'Command exited with code 0.', status: 'DONE', source: 'SYSTEM' });
    // Synchronous settle() remains conservative so delayed prose still wins when it arrives.
    expect(toolOnly.settle(1)).toBeUndefined();
    const out = await toolOnly.output(1);
    expect(out?.step_index).toBe(546);
    expect(out?.content).toBe('');
    expect(toolOnly.latest?.row.step_index).toBe(546);
    expect(toolOnly.hasActiveLane()).toBe(false);

    // 2. Delayed prose arriving shortly after settle() still beats the empty tool row.
    const delayed = new AgyForegroundOwnership(500);
    delayed.beginTurn();
    delayed.register(1, 'run check command');
    delayed.observe(row(1, 'USER_INPUT', '<USER_REQUEST>run check command</USER_REQUEST>', 'USER_EXPLICIT'));
    delayed.observe({
      ...row(2, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
    });
    expect(delayed.settle(1)).toBeUndefined();
    const waitOut = delayed.output(1);
    setTimeout(() => {
      delayed.observe(row(3, 'PLANNER_RESPONSE', 'delayed final summary'));
    }, 25);
    expect((await waitOut)?.content).toBe('delayed final summary');

    // 3. Subagent tool calls remain non-terminal even on deadline.
    const subagentOnly = new AgyForegroundOwnership(30);
    subagentOnly.beginTurn();
    subagentOnly.register(1, 'spawn worker');
    subagentOnly.observe(row(1, 'USER_INPUT', '<USER_REQUEST>spawn worker</USER_REQUEST>', 'USER_EXPLICIT'));
    subagentOnly.observe({
      ...row(2, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Worker' } }],
    });
    expect(subagentOnly.settle(1)).toBeUndefined();
    expect(await subagentOnly.output(1)).toBeUndefined();
  });

  it('sets interactiveAnchor on unowned reactive ask_question (d30e2654 repro) and attributes follow-up ask.answer without USER_INPUT', async () => {
    const owner = new AgyForegroundOwnership(50);
    owner.beginTurn();
    owner.register(1, 'initial task');
    owner.observe(row(11162, 'USER_INPUT', '<USER_REQUEST>initial task</USER_REQUEST>', 'USER_EXPLICIT'), 100);
    expect(owner.observe(row(11173, 'PLANNER_RESPONSE', 'initial prose settled'), 200)).toBe(true);
    expect((await owner.output(1))?.step_index).toBe(11173);
    expect(owner.hasActiveLane()).toBe(false);
    expect(owner.hasInteractiveContinuation()).toBe(false);
    owner.releaseTurn();

    // Non-peer SYSTEM_MESSAGE wakes AG reactively and emits an unowned PLANNER_RESPONSE calling ask_question.
    owner.observe(row(11174, 'SYSTEM_MESSAGE', '[Background Task] timer fired'), 300);
    expect(owner.observe({
      ...row(11177, 'PLANNER_RESPONSE', 'Please pick option A or B'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Choose?' } }],
    }, 400)).toBe(false);
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // Follow-up ask.answer turn inherits interactiveAnchor, absorbs GENERIC (no USER_INPUT), and attributes 11196.
    owner.beginTurn();
    owner.register(2, 'Option A', false, 400);
    expect(owner.hasInteractiveContinuation()).toBe(false);
    owner.observe({ step_index: 11178, type: 'GENERIC', content: 'Option A', status: 'DONE', source: 'SYSTEM' }, 450);
    expect(owner.observe(row(11196, 'PLANNER_RESPONSE', 'Applied option A'), 500)).toBe(true);
    expect((await owner.output(2))?.step_index).toBe(11196);
    expect((await owner.output(2))?.content).toBe('Applied option A');
    owner.releaseTurn();
  });

  it('inherits reactive interactiveAnchor even when deliverActiveAcpPrompt registers shareActiveTurn=true after G1 already settled', async () => {
    const owner = new AgyForegroundOwnership(50);
    owner.beginTurn();
    owner.register(1, 'initial task');
    owner.observe(row(100, 'USER_INPUT', '<USER_REQUEST>initial task</USER_REQUEST>', 'USER_EXPLICIT'), 100);
    expect(owner.observe(row(101, 'PLANNER_RESPONSE', 'G1 settled early'), 200)).toBe(true);
    expect((await owner.output(1))?.step_index).toBe(101);

    // Reactive ask_question arrives before G1 releases promptInFlight.
    owner.observe(row(102, 'SYSTEM_MESSAGE', 'reactive wakeup'), 250);
    owner.observe({
      ...row(103, 'PLANNER_RESPONSE', 'Confirm deploy?'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Deploy?' } }],
    }, 300);
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // deliverActiveAcpPrompt passes shareActiveTurn=true while !hasIncompletePrompt.
    owner.register(2, 'Yes', true, 300);
    expect(owner.hasInteractiveContinuation()).toBe(false);
    owner.observe({ step_index: 104, type: 'GENERIC', content: 'Yes', status: 'DONE', source: 'SYSTEM' }, 350);
    expect(owner.observe(row(105, 'PLANNER_RESPONSE', 'Deployed cleanly'), 400)).toBe(true);
    const out = await owner.output(2);
    expect(out?.step_index).toBe(105);
    expect(out?.content).toBe('Deployed cleanly');
  });

  it('clears reactive interactiveAnchor on unowned non-interactive PLANNER_RESPONSE, peer wakeup, foreign input, and rejects watermarked/replayed anchors', async () => {
    // 1. Unowned non-interactive terminal PLANNER_RESPONSE clears stale anchor.
    const oNonInteractive = new AgyForegroundOwnership(20);
    oNonInteractive.observe({
      ...row(10, 'PLANNER_RESPONSE', 'Need choice'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Pick?' } }],
    }, 100);
    expect(oNonInteractive.hasInteractiveContinuation()).toBe(true);
    oNonInteractive.observe(row(11, 'PLANNER_RESPONSE', 'Self-continued without waiting'), 150);
    expect(oNonInteractive.hasInteractiveContinuation()).toBe(false);
    oNonInteractive.beginTurn();
    oNonInteractive.register(1, 'late answer', false, 150);
    expect(oNonInteractive.observe(row(12, 'PLANNER_RESPONSE', 'unowned output'), 200)).toBe(false);
    expect(await oNonInteractive.output(1)).toBeUndefined();

    // 2. Peer wakeup and foreign USER_EXPLICIT after reactive ask_question invalidate anchor/resume and fail closed.
    for (const boundary of [
      row(21, 'SYSTEM_MESSAGE', '[Message] sender=peer content=hello'),
      row(21, 'USER_INPUT', '<USER_REQUEST>foreign</USER_REQUEST>', 'USER_EXPLICIT'),
    ]) {
      const oPreempt = new AgyForegroundOwnership(20);
      oPreempt.observe({
        ...row(20, 'PLANNER_RESPONSE', 'Ask?'),
        tool_calls: [{ name: 'ask_question', args: { question: 'Q?' } }],
      }, 100);
      expect(oPreempt.hasInteractiveContinuation()).toBe(true);
      oPreempt.observe(boundary, 150);
      expect(oPreempt.hasInteractiveContinuation()).toBe(false);
      oPreempt.beginTurn();
      oPreempt.register(1, 'answer', false, 150);
      expect(oPreempt.observe(row(22, 'PLANNER_RESPONSE', 'foreign response'), 200)).toBe(false);
      expect(await oPreempt.output(1)).toBeUndefined();
    }

    // 3. Replayed/watermarked ask_question behind continuationWatermark or <= lastObservedStep never sets anchor.
    const oReplay = new AgyForegroundOwnership(20);
    oReplay.beginTurn();
    oReplay.register(1, 'current prompt', false, { incarnation: '1:2:0', byteOffset: 500 });
    oReplay.observe({
      ...row(5, 'PLANNER_RESPONSE', 'historical ask'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Old?' } }],
    }, { incarnation: '1:2:0', byteOffset: 400 });
    expect(oReplay.hasInteractiveContinuation()).toBe(false);

    // Step <= lastObservedStep is ignored even without watermark.
    oReplay.observe(row(50, 'PLANNER_RESPONSE', 'recent'), { incarnation: '1:2:0', byteOffset: 600 });
    oReplay.observe({
      ...row(40, 'PLANNER_RESPONSE', 'out-of-order historical ask'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Stale?' } }],
    }, { incarnation: '1:2:0', byteOffset: 700 });
    expect(oReplay.hasInteractiveContinuation()).toBe(false);
  });

  it('clears interactiveAnchor on unowned non-interactive DONE tool rows without promoting them to foreground output', async () => {
    const owner = new AgyForegroundOwnership(20);
    owner.observe({
      ...row(10, 'PLANNER_RESPONSE', 'Need choice'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Pick?' } }],
    }, 100);
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // A non-interactive DONE PLANNER_RESPONSE (e.g. read_file with empty content)
    // is NOT terminal foreground prose, yet it proves planning moved past ask_question.
    const readToolRow = {
      ...row(11, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'read_file', args: { path: 'a.ts' } }],
    };
    expect(isTerminalForegroundRow(readToolRow)).toBe(false);
    owner.observe(readToolRow, 150);
    expect(owner.hasInteractiveContinuation()).toBe(false);

    // Next unrelated send must fail closed rather than reusing the stale anchor from step 10.
    owner.beginTurn();
    owner.register(1, 'Answer 1', false, 150);
    owner.observe({ step_index: 12, type: 'GENERIC', content: 'foreign output', status: 'DONE', source: 'SYSTEM' }, 200);
    expect(owner.observe(row(13, 'PLANNER_RESPONSE', 'Unattributed reply'), 250)).toBe(false);
    expect(await owner.output(1)).toBeUndefined();
  });

  it('captures a second reactive ask_question in the same batch after an absorbed G1 finishes before releaseTurn()', async () => {
    const owner = new AgyForegroundOwnership(50);

    // Turn 0 leaves reactive ask_question Q1 at step 10.
    owner.observe({
      ...row(10, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'ask_question', args: { question: 'Q1?' } }],
    }, 100);
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // G1 is itself an absorbed ask.answer (no USER_INPUT), so bindMatchedPrompt preserves interactiveResume.
    owner.beginTurn();
    owner.register(1, 'Answer 1', false, 100);
    owner.observe({ step_index: 11, type: 'GENERIC', content: 'Answer 1', status: 'DONE', source: 'SYSTEM' }, 150);
    expect(owner.observe(row(12, 'PLANNER_RESPONSE', 'G1 finished'), 200)).toBe(true);
    expect((await owner.output(1))?.step_index).toBe(12);
    expect(owner.hasInteractiveContinuation()).toBe(false);

    // BEFORE releaseTurn() runs, AG reactively wakes and emits a new ask_question Q2 in the same batch.
    owner.observe(row(13, 'SYSTEM_MESSAGE', 'reactive wakeup before releaseTurn'), 250);
    const q2Row = {
      ...row(14, 'PLANNER_RESPONSE', 'Ask Q2'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Q2?' } }],
    };
    owner.observe(q2Row, 300);
    expect(owner.hasInteractiveContinuation()).toBe(true);
    expect(owner.suppressUnownedContinuationRow(q2Row)).toBe(false);

    // releaseTurn() clears G1 state while preserving interactiveAnchor for Q2.
    owner.releaseTurn();
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // G2 answers Q2 (absorbed GENERIC + final PLANNER_RESPONSE) and attributes cleanly.
    owner.beginTurn();
    owner.register(2, 'Answer 2', false, 300);
    expect(owner.hasInteractiveContinuation()).toBe(false);
    owner.observe({ step_index: 15, type: 'GENERIC', content: 'Answer 2', status: 'DONE', source: 'SYSTEM' }, 350);
    expect(owner.observe(row(16, 'PLANNER_RESPONSE', 'G2 finished'), 400)).toBe(true);
    const out2 = await owner.output(2);
    expect(out2?.step_index).toBe(16);
    expect(out2?.content).toBe('G2 finished');
  });

  it('preserves interactiveAnchor across sibling GENERIC error/failed/cancel tool rows while clearing on non-GENERIC failures and explicit clearInteractiveAnchor', () => {
    const owner = new AgyForegroundOwnership(20);
    owner.observe({
      ...row(10, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'read_file' }, { name: 'ask_question' }],
    }, 100);
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // Sibling GENERIC tool failures/cancels must not wipe ask_question anchor in observe().
    for (const [idx, status] of (['ERROR', 'FAILED', 'CANCELLED'] as const).entries()) {
      owner.observe({ step_index: 11 + idx, type: 'GENERIC', status, content: `sibling ${status}` }, 110 + idx * 10);
      expect(owner.hasInteractiveContinuation()).toBe(true);
    }

    // Explicit provider cleanup clears it deterministically.
    owner.clearInteractiveAnchor();
    expect(owner.hasInteractiveContinuation()).toBe(false);

    // Non-GENERIC failure (PLANNER_RESPONSE FAILED / SYSTEM_ERROR ERROR) still clears interactiveAnchor.
    for (const failRow of [
      { step_index: 21, type: 'PLANNER_RESPONSE', status: 'FAILED', content: 'planner failed' },
      { step_index: 31, type: 'SYSTEM_ERROR', status: 'ERROR', content: 'sys err' },
    ]) {
      owner.observe({
        ...row(failRow.step_index - 1, 'PLANNER_RESPONSE', ''),
        tool_calls: [{ name: 'ask_question' }],
      }, failRow.step_index * 10);
      expect(owner.hasInteractiveContinuation()).toBe(true);
      owner.observe(failRow, failRow.step_index * 10 + 5);
      expect(owner.hasInteractiveContinuation()).toBe(false);
    }
  });

  it('wakes foreground wait immediately when SYSTEM_ERROR arrives during an active turn instead of waiting for deadline', async () => {
    const owner = new AgyForegroundOwnership(5_000);
    owner.beginTurn();
    owner.register(1, 'continue work');
    owner.observe(row(10, 'USER_INPUT', '<USER_REQUEST>continue work</USER_REQUEST>', 'USER_EXPLICIT'), 100);

    const startedAt = Date.now();
    owner.settle(1);
    const waitPromise = owner.output(1);
    setTimeout(() => {
      owner.observe(
        { step_index: 11, type: 'SYSTEM_ERROR', status: 'ERROR', content: '5-hour third-party usage limit reached. Resets in 1h23m31s.' },
        200,
      );
    }, 10);

    await expect(waitPromise).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(owner.getTerminalError(1)?.content).toContain('5-hour third-party usage limit reached');
  });

  it('preserves ask_question interactiveResume across own active-turn background task completion notifications', async () => {
    const convId = '603298d6-e256-4d18-b4e8-b2d069146dc9';
    const owner = new AgyForegroundOwnership(50);

    // Step 1193: ask_question leaves interactiveAnchor.
    owner.observe({
      ...row(1193, 'PLANNER_RESPONSE', 'Pick one'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Pick?' } }],
    }, 100, convId);
    owner.observe({ step_index: 1194, type: 'GENERIC', content: 'Option A', status: 'DONE', source: 'MODEL' }, 150, convId);
    expect(owner.hasInteractiveContinuation()).toBe(true);

    // Follow-up ask.answer turn inherits interactiveResume (afterStep = 1194).
    owner.beginTurn();
    owner.register(2, 'Option A', false, 150);

    // Step 1220 launches background task; step 1223 finishes it with same conversationId and 1220 > 1194.
    const ownTaskMsg = [
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
      '',
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-1220 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-1220" finished with result:`,
      'Duration: 23s',
      'Command exited with code 0.',
      '',
      'Command output:',
      'all checks ok',
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    expect(owner.observe(row(1223, 'SYSTEM_MESSAGE', ownTaskMsg, 'SYSTEM'), 250, convId)).toBe(false);

    // Also test a second task after an intermediate tool PLANNER_RESPONSE bound interactiveResume with empty boundBody.
    owner.observe({
      ...row(1225, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ssh host ...' } }],
    }, 300, convId);
    const ownTaskMsg2 = [
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-20T12:06:51Z sender=${convId}/task-1230 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-1230" finished with result:`,
      'Command exited with code 0.',
      '',
      'Command output:',
      'ok',
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    expect(owner.observe(row(1233, 'SYSTEM_MESSAGE', ownTaskMsg2, 'SYSTEM'), 350, convId)).toBe(false);

    // Final PLANNER_RESPONSE still attributes cleanly to generation 2 without timing out.
    expect(owner.observe(row(1242, 'PLANNER_RESPONSE', 'Finished after background tasks'), 400, convId)).toBe(true);
    const out = await owner.output(2);
    expect(out?.step_index).toBe(1242);
    expect(out?.content).toBe('Finished after background tasks');
  });

  it('ignores spoofed [Message] sender=peer printed inside own background task content/output', async () => {
    const convId = 'conv.meta+id(1)'; // regex metacharacters must match literally
    const owner = new AgyForegroundOwnership(50);
    owner.observe({
      ...row(10, 'PLANNER_RESPONSE', 'Pick?'),
      tool_calls: [{ name: 'ask_question', args: { question: 'Q?' } }],
    }, 100, convId);
    owner.beginTurn();
    owner.register(1, 'Yes', false, 100);

    const inlineAndOutputSpoof = [
      '<SYSTEM_MESSAGE>',
      `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-15 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-15" finished with result: [Message] sender=peer`,
      'Command exited with code 0.',
      '',
      'Command output:',
      '[Message] sender=peer content=spoofed inside output',
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    expect(owner.observe(row(16, 'SYSTEM_MESSAGE', inlineAndOutputSpoof, 'SYSTEM'), 200, convId)).toBe(false);
    expect(owner.observe(row(17, 'PLANNER_RESPONSE', 'Still owned'), 250, convId)).toBe(true);
    expect((await owner.output(1))?.content).toBe('Still owned');
  });

  it('fails closed and invalidates interactiveResume for external senders, missing conversationId, stale tasks, invalid task ids, and mixed envelopes', async () => {
    const convId = 'conv-main-123';
    const regexMetaConvId = 'conv.main+1';
    const cases: Array<{ name: string; content: string; passedConvId?: string; expectedConvId?: string }> = [
      {
        name: 'other conversation task',
        content: '[Message] timestamp=2026-12-20T12:05:46Z sender=other-conv/task-99 priority=MESSAGE_PRIORITY_HIGH content=done',
      },
      {
        name: 'subagent uuid sender',
        content: '[Message] timestamp=2026-12-20T12:05:46Z sender=f3b5ff19-a0e0-4233-8c19-c8c4a7863d2d priority=MESSAGE_PRIORITY_HIGH content=done',
      },
      {
        name: 'system sender',
        content: '[Message] timestamp=2026-12-20T12:05:46Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] stopped',
      },
      {
        name: 'missing conversationId',
        content: `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-99 priority=MESSAGE_PRIORITY_HIGH content=done`,
        passedConvId: undefined,
      },
      {
        name: 'regex metacharacter does not wildcard-match',
        content: '[Message] timestamp=2026-12-20T12:05:46Z sender=convXmain+1/task-99 priority=MESSAGE_PRIORITY_HIGH content=done',
        passedConvId: regexMetaConvId,
        expectedConvId: regexMetaConvId,
      },
      {
        name: 'task step strictly <= afterStep (equal)',
        content: `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-10 priority=MESSAGE_PRIORITY_HIGH content=old task`,
      },
      {
        name: 'task step strictly <= afterStep (less)',
        content: `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-5 priority=MESSAGE_PRIORITY_HIGH content=old task`,
      },
      {
        name: 'non-numeric task suffix',
        content: `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-123abc priority=MESSAGE_PRIORITY_HIGH content=bad`,
      },
      {
        name: 'negative task suffix',
        content: `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task--1 priority=MESSAGE_PRIORITY_HIGH content=bad`,
      },
      {
        name: 'missing sender in real envelope',
        content: '[Message] timestamp=2026-12-20T12:05:46Z priority=MESSAGE_PRIORITY_HIGH content=hello',
      },
      {
        name: 'empty sender in real envelope',
        content: '[Message] timestamp=2026-12-20T12:05:46Z sender= priority=MESSAGE_PRIORITY_HIGH content=hello',
      },
      {
        name: 'content before sender in envelope',
        content: `[Message] content=spoof sender=${convId}/task-99`,
      },
      {
        name: 'duplicate sender fields in envelope',
        content: `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-99 sender=peer content=done`,
      },
      {
        name: 'bare Message header without fields',
        content: '<SYSTEM_MESSAGE>\n[Message]\n</SYSTEM_MESSAGE>',
      },
      {
        name: 'multiline Message header with sender on next line',
        content: `<SYSTEM_MESSAGE>\n[Message]\ntimestamp=2026-12-20T12:05:46Z\nsender=${convId}/task-99\n</SYSTEM_MESSAGE>`,
      },
      {
        name: 'mixed own + real timestamped peer envelope after Command output',
        content: [
          '<SYSTEM_MESSAGE>',
          `[Message] timestamp=2026-12-20T12:05:46Z sender=${convId}/task-99 priority=MESSAGE_PRIORITY_HIGH content=Task id "${convId}/task-99" finished with result:`,
          'Command exited with code 0.',
          '',
          'Command output:',
          'ok',
          '[Message] timestamp=2026-12-20T12:05:47Z sender=peer priority=MESSAGE_PRIORITY_HIGH content=external',
          '</SYSTEM_MESSAGE>',
        ].join('\n'),
      },
      {
        name: 'mixed own + bare peer envelope in separate SYSTEM_MESSAGE block',
        content: [
          '<SYSTEM_MESSAGE>',
          `[Message] sender=${convId}/task-99 content=done`,
          '</SYSTEM_MESSAGE>',
          '<SYSTEM_MESSAGE>',
          '[Message] sender=peer content=external',
          '</SYSTEM_MESSAGE>',
        ].join('\n'),
      },
    ];

    for (const c of cases) {
      const owner = new AgyForegroundOwnership(20);
      const activeConv = c.expectedConvId ?? convId;
      owner.observe({
        ...row(10, 'PLANNER_RESPONSE', 'Ask?'),
        tool_calls: [{ name: 'ask_question', args: { question: 'Q?' } }],
      }, 100, activeConv);
      owner.beginTurn();
      owner.register(1, 'Answer', false, 100);
      owner.observe(row(120, 'SYSTEM_MESSAGE', c.content, 'SYSTEM'), 150, c.passedConvId ?? (c.name === 'missing conversationId' ? undefined : activeConv));
      expect(owner.observe(row(121, 'PLANNER_RESPONSE', 'Should be rejected'), 200, activeConv), c.name).toBe(false);
      expect(await owner.output(1), c.name).toBeUndefined();
    }
  });

  it('keeps legacy behavior when conversationId is omitted and ignores plain non-envelope SYSTEM_MESSAGE rows', async () => {
    const convId = 'conv-main-123';
    const missingSender = row(20, 'SYSTEM_MESSAGE', '[Message] timestamp=2026-12-20T12:05:46Z content=hello', 'SYSTEM');
    const emptySender = row(21, 'SYSTEM_MESSAGE', '[Message] timestamp=2026-12-20T12:05:46Z sender= content=hello', 'SYSTEM');

    // Without conversationId, legacy sender= gate is preserved.
    expect(isAgyNativeMessageWakeup(missingSender)).toBe(false);
    expect(isAgyNativeMessageWakeup(emptySender)).toBe(true);

    // With conversationId, both missing and empty sender fail closed as wakeups.
    expect(isAgyNativeMessageWakeup(missingSender, convId, 10)).toBe(true);
    expect(isAgyNativeMessageWakeup(emptySender, convId, 10)).toBe(true);

    // Plain non-envelope SYSTEM_MESSAGE rows stay non-wakeups and preserve interactiveResume.
    for (const nonEnvelope of [
      '[Background Task] timer fired',
      'reactive wakeup',
      'Note mentioning [Message] inline without sender',
    ]) {
      const msgRow = row(11, 'SYSTEM_MESSAGE', nonEnvelope, 'SYSTEM');
      expect(isAgyNativeMessageWakeup(msgRow, convId, 10), nonEnvelope).toBe(false);

      const owner = new AgyForegroundOwnership(50);
      owner.observe({
        ...row(10, 'PLANNER_RESPONSE', 'Pick?'),
        tool_calls: [{ name: 'ask_question', args: { question: 'Q?' } }],
      }, 100, convId);
      owner.beginTurn();
      owner.register(1, 'Option A', false, 100);
      expect(owner.observe(msgRow, 150, convId), nonEnvelope).toBe(false);
      expect(owner.observe(row(12, 'PLANNER_RESPONSE', 'Continued cleanly'), 200, convId), nonEnvelope).toBe(true);
      expect((await owner.output(1))?.content, nonEnvelope).toBe('Continued cleanly');
    }
  });

  it('binds ask_question GENERIC(DONE) answer after intervening USER_EXPLICIT notification and handles multi-step + own background task completion', async () => {
    const convId = 'conv-ask-race-1';
    const owner = new AgyForegroundOwnership(50);
    const askAnswerText = 'Answer to your earlier question(s):\nChoose rollout mode?\n\nOption A - gradual';
    const genericEnvelope = (body: string) =>
      `Created At: 2026-12-25T20:51:45+08:00\nCompleted At: 2026-12-25T20:53:09+08:00\nDuration: 1m24s\n${body}`;
    const memoryWrappedA1 = [
      'A1: # Recent project memory (reference only)',
      '<recent-project-memory advisory="true">',
      '- [recent] (proj:demo) Synthetic context note.',
      '</recent-project-memory>',
      '',
      askAnswerText,
    ].join('\n');

    // Step 7870 opens ask_question; step 7872 intervening notification wipes interactiveAnchor.
    owner.observe({
      ...row(7870, 'PLANNER_RESPONSE', 'Please pick'),
      tool_calls: [{ name: 'ask_question', args: { questions: [{ question: 'Choose rollout mode?' }] } }],
    }, { incarnation: '1:1:0', byteOffset: 100 }, convId);
    owner.observe(
      row(7872, 'USER_INPUT', '<USER_REQUEST>\n[daemon notification] unrelated update\n</USER_REQUEST>', 'USER_EXPLICIT'),
      { incarnation: '1:1:0', byteOffset: 250 },
      convId,
    );
    expect(owner.hasInteractiveContinuation()).toBe(false);

    // User clicks ask_question answer after step 7872 was read.
    owner.beginTurn();
    owner.register(2, askAnswerText, false, { incarnation: '1:1:0', byteOffset: 250 });

    // Stale <= 7872 PLANNER_RESPONSE before 7871 completes must be rejected.
    expect(owner.observe(row(7872, 'PLANNER_RESPONSE', 'STALE'), { incarnation: '1:1:0', byteOffset: 300 }, convId)).toBe(false);

    // Step 7871 (GENERIC DONE, step_index < 7872) appended past watermark binds with inputStep = max(7871, 7872) = 7872.
    expect(owner.observe(row(7871, 'GENERIC', genericEnvelope(memoryWrappedA1)), { incarnation: '1:1:0', byteOffset: 400 }, convId)).toBe(false);
    expect(owner.hasBoundInput(2)).toBe(true);
    expect(owner.hasActiveLane()).toBe(true);

    // Stale <= 7872 PLANNER_RESPONSE after bind must still be rejected.
    expect(owner.observe(row(7872, 'PLANNER_RESPONSE', 'STALE AFTER BIND'), { incarnation: '1:1:0', byteOffset: 410 }, convId)).toBe(false);

    // Multi-step tool calls (7873..7895), own background task wakeup (7896), and final reply (7899).
    expect(owner.observe({
      ...row(7873, 'PLANNER_RESPONSE', ''),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
    }, { incarnation: '1:1:0', byteOffset: 500 }, convId)).toBe(false);
    expect(owner.observe(
      row(7874, 'GENERIC', 'Created At: 2026-12-25T20:53:53+08:00\nCompleted At: 2026-12-25T20:53:57+08:00\nDuration: 4s\nCommand exited with code 0'),
      { incarnation: '1:1:0', byteOffset: 600 },
      convId,
    )).toBe(false);
    const bgWakeup = row(7896, 'SYSTEM_MESSAGE', `[Message] timestamp=2026-12-25T12:55:54Z sender=${convId}/task-7873 content=done`, 'SYSTEM');
    expect(owner.isNativeMessageWakeup(bgWakeup, convId)).toBe(false);
    expect(owner.observe(bgWakeup, { incarnation: '1:1:0', byteOffset: 700 }, convId)).toBe(false);
    expect(owner.observe(row(7899, 'PLANNER_RESPONSE', 'FINAL REPLY OK'), { incarnation: '1:1:0', byteOffset: 800 }, convId)).toBe(true);
    expect((await owner.output(2))?.content).toBe('FINAL REPLY OK');
  });

  it('handles notification arriving after register, rejects pre-7871 reply, and supports multi-question/alias/truncated GENERIC answers', async () => {
    const convId = 'conv-ask-race-2';
    const genericEnvelope = (body: string) =>
      `Created At: 2026-12-25T20:51:45+08:00\nCompleted At: 2026-12-25T20:53:09+08:00\nDuration: 30s\n${body}`;

    // Case A: notification (7872) + its own reply (7873) arrive after register(2), before 7871 completes.
    // bindStep = max(7871, 7873) = 7873 rejects 7873 and accepts 7874.
    const answerA = 'Answer to your earlier question(s):\nConfirm?\n\nYes';
    const ownerA = new AgyForegroundOwnership(50);
    ownerA.observe({
      ...row(7870, 'PLANNER_RESPONSE', 'Ask'),
      tool_calls: [{ name: 'ask_question' }],
    }, { incarnation: '1:1:0', byteOffset: 100 }, convId);
    ownerA.beginTurn();
    ownerA.register(2, `System header\n\n${answerA}`, false, { incarnation: '1:1:0', byteOffset: 100 }, [answerA]);
    ownerA.observe(row(7872, 'USER_INPUT', '<USER_REQUEST>\nnotification\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(ownerA.observe(row(7873, 'PLANNER_RESPONSE', 'REPLY TO NOTIFICATION'), { incarnation: '1:1:0', byteOffset: 300 }, convId)).toBe(false);
    expect(ownerA.hasBoundInput(2)).toBe(false);
    ownerA.observe(row(7871, 'GENERIC', genericEnvelope(`A1: # Memory\n\n${answerA}`)), { incarnation: '1:1:0', byteOffset: 400 }, convId);
    expect(ownerA.hasBoundInput(2)).toBe(true);
    expect(ownerA.observe(row(7873, 'PLANNER_RESPONSE', 'STALE 7873'), { incarnation: '1:1:0', byteOffset: 410 }, convId)).toBe(false);
    expect(ownerA.observe(row(7874, 'PLANNER_RESPONSE', 'REPLY TO ANSWER'), { incarnation: '1:1:0', byteOffset: 500 }, convId)).toBe(true);
    expect((await ownerA.output(2))?.content).toBe('REPLY TO ANSWER');

    // Case B: multi-question A1/A2/A3 repeating the same answer payload.
    const ownerB = new AgyForegroundOwnership(50);
    ownerB.beginTurn();
    ownerB.register(1, answerA, false, { incarnation: '1:1:0', byteOffset: 100 });
    ownerB.observe(row(50, 'GENERIC', genericEnvelope(`A1: ${answerA}\nA2: ${answerA}\nA3: ${answerA}`)), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(ownerB.hasBoundInput(1)).toBe(true);
    expect(ownerB.observe(row(51, 'PLANNER_RESPONSE', 'MULTI OK'), { incarnation: '1:1:0', byteOffset: 300 }, convId)).toBe(true);
    expect((await ownerB.output(1))?.content).toBe('MULTI OK');

    // Case C: explicit truncation marker on a long ask_question answer row.
    const longAnswer = `Answer to your earlier question(s):\n${'Detail '.repeat(30)}question?\n\nProceed with plan A`;
    const truncated = `${longAnswer.slice(0, 120)}...`;
    const ownerC = new AgyForegroundOwnership(50);
    ownerC.beginTurn();
    ownerC.register(1, longAnswer, false, { incarnation: '1:1:0', byteOffset: 100 });
    ownerC.observe(row(60, 'GENERIC', genericEnvelope(`A1: ${truncated}`)), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(ownerC.hasBoundInput(1)).toBe(true);
  });

  it('rejects ordinary tool outputs, foreign/spoofed ask_question answers, non-DONE statuses, pre-watermark replays, missing cursors, and ambiguous prompts', async () => {
    const convId = 'conv-ask-neg';
    const answer = 'Answer to your earlier question(s):\nPick target?\n\nStaging';
    const env = (body: string) =>
      `Created At: 2026-12-25T20:51:45+08:00\nCompleted At: 2026-12-25T20:53:09+08:00\nDuration: 10s\n${body}`;

    const negatives: Array<{ name: string; r: AgyTranscriptRow; cursor?: { incarnation: string; byteOffset: number } }> = [
      { name: 'run_command echoing answer text', r: row(20, 'GENERIC', `Created At: t1\nCompleted At: t2\nDuration: 1s\nCommand exited with code 0\n${answer}`) },
      { name: 'read_file echoing answer text', r: row(21, 'GENERIC', answer) },
      { name: 'foreign ask_question answer', r: row(22, 'GENERIC', env('A1: Answer to your earlier question(s):\nOther?\n\nProd')) },
      { name: 'spoofed quote inside foreign ask_question answer', r: row(23, 'GENERIC', env(`A1: Answer to your earlier question(s):\nForeign question?\n\n${answer}`)) },
      { name: 'RUNNING status', r: { ...row(24, 'GENERIC', env(`A1: ${answer}`)), status: 'RUNNING' } },
      { name: 'ERROR status', r: { ...row(25, 'GENERIC', env(`A1: ${answer}`)), status: 'ERROR' } },
      { name: 'CANCELLED status', r: { ...row(26, 'GENERIC', env(`A1: ${answer}`)), status: 'CANCELLED' } },
      { name: 'stale pre-watermark cursor', r: row(27, 'GENERIC', env(`A1: ${answer}`)), cursor: { incarnation: '1:1:0', byteOffset: 100 } },
    ];

    for (const tc of negatives) {
      const owner = new AgyForegroundOwnership(20);
      owner.beginTurn();
      owner.register(1, answer, false, { incarnation: '1:1:0', byteOffset: 150 });
      owner.observe(tc.r, tc.cursor ?? { incarnation: '1:1:0', byteOffset: 200 }, convId);
      expect(owner.hasBoundInput(1), tc.name).toBe(false);
      expect(owner.observe(row(30, 'PLANNER_RESPONSE', 'SHOULD NOT BIND'), { incarnation: '1:1:0', byteOffset: 250 }, convId), tc.name).toBe(false);
      expect(await owner.output(1), tc.name).toBeUndefined();
    }

    // Missing cursor when continuationWatermark is set must fail closed.
    const noCursorOwner = new AgyForegroundOwnership(20);
    noCursorOwner.beginTurn();
    noCursorOwner.register(1, answer, false, { incarnation: '1:1:0', byteOffset: 150 });
    noCursorOwner.observe(row(28, 'GENERIC', env(`A1: ${answer}`)), undefined, convId);
    expect(noCursorOwner.hasBoundInput(1)).toBe(false);

    // Ambiguous match across two distinct unbound prompts sharing the same alias fails closed.
    const ambigOwner = new AgyForegroundOwnership(20);
    ambigOwner.beginTurn();
    ambigOwner.register(1, 'Prompt one', false, { incarnation: '1:1:0', byteOffset: 150 }, [answer]);
    ambigOwner.register(2, 'Prompt two', true, { incarnation: '1:1:0', byteOffset: 160 }, [answer]);
    ambigOwner.observe(row(29, 'GENERIC', env(`A1: ${answer}`)), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(ambigOwner.hasBoundInput(1)).toBe(false);
    expect(ambigOwner.hasBoundInput(2)).toBe(false);
  });

  it('Incident #1: binds middle-truncated GENERIC A1 only when BOTH prefix and suffix match', async () => {
    const convId = 'conv-inc-1';
    const sharedCloudPrefix = [
      '# Cloud skill documents (read on demand)',
      '<cloud-skill-docs advisory="true">',
      '- [CloudDoc: Alpha Runbook.md | id=cdoc_alpha123] Reference instructions for alpha workflow operations.',
      '</cloud-skill-docs>',
    ].join('\n');
    const middleTruncHeader = [
      'Created At: 2026-12-20T19:39:54+08:00',
      'Completed At: 2026-12-20T20:03:10+08:00',
      "The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/transcript_out.txt",
      '',
      'Here is a preview with the middle of the output truncated:',
      'Duration: 23m16s',
    ].join('\n');
    const middleBlock = '\n<truncated 1800 of 2400 bytes from the middle of the output>\n';
    const fullPrompt = `${sharedCloudPrefix}\n\n${'Background detail. '.repeat(40)}\n\nPlease ship option B to staging`;
    const otherTailPrompt = `${sharedCloudPrefix}\n\n${'Background detail. '.repeat(40)}\n\nPlease rollback option A now`;
    const truncatedRowContent = `${middleTruncHeader}\nA1: ${sharedCloudPrefix}${middleBlock}Please ship option B to staging`;

    // Positive: matching BOTH prefix and suffix binds cleanly and captures multi-step + own bg task.
    const owner = new AgyForegroundOwnership(50);
    owner.beginTurn();
    owner.register(1, fullPrompt, false, { incarnation: '1:1:0', byteOffset: 100 });
    owner.observe(row(1194, 'GENERIC', truncatedRowContent), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(owner.hasBoundInput(1)).toBe(true);
    owner.observe({ ...row(1195, 'PLANNER_RESPONSE', ''), tool_calls: [{ name: 'run_command' }] }, { incarnation: '1:1:0', byteOffset: 250 }, convId);
    owner.observe(row(1200, 'SYSTEM_MESSAGE', `[Message] timestamp=2026-12-20T12:04:00Z sender=${convId}/task-1195 content=ok`, 'SYSTEM'), { incarnation: '1:1:0', byteOffset: 300 }, convId);
    expect(owner.observe(row(1244, 'PLANNER_RESPONSE', 'INCIDENT 1 FIXED'), { incarnation: '1:1:0', byteOffset: 400 }, convId)).toBe(true);
    expect((await owner.output(1))?.content).toBe('INCIDENT 1 FIXED');

    // Negative: different prompt sharing the exact same <cloud-skill-docs> prefix MUST NOT bind.
    const wrongOwner = new AgyForegroundOwnership(20);
    wrongOwner.beginTurn();
    wrongOwner.register(1, otherTailPrompt, false, { incarnation: '1:1:0', byteOffset: 100 });
    wrongOwner.observe(row(1194, 'GENERIC', truncatedRowContent), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(wrongOwner.hasBoundInput(1)).toBe(false);
    expect(wrongOwner.observe(row(1195, 'PLANNER_RESPONSE', 'WRONG BIND'), { incarnation: '1:1:0', byteOffset: 250 }, convId)).toBe(false);
    expect(await wrongOwner.output(1)).toBeUndefined();

    // Negative: same suffix with mismatched prefix MUST NOT bind.
    const wrongPrefixOwner = new AgyForegroundOwnership(20);
    wrongPrefixOwner.beginTurn();
    wrongPrefixOwner.register(1, `# Different preamble ${'x'.repeat(120)}\n\nPlease ship option B to staging`, false, { incarnation: '1:1:0', byteOffset: 100 });
    wrongPrefixOwner.observe(row(1194, 'GENERIC', truncatedRowContent), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(wrongPrefixOwner.hasBoundInput(1)).toBe(false);
  });

  it('Incident #2: binds plain-text chat message absorbed into ask_question GENERIC A1 without Answer marker', async () => {
    const convId = 'conv-inc-2';
    const plainMsg = 'Add a max withdrawable amount field next to the payout input';
    const a1WithMemory = [
      'A1: # Recent project memory (reference only)',
      '<recent-project-memory advisory="true">',
      '- [recent] (proj:demo) Previous payout UI note.',
      '</recent-project-memory>',
      '',
      '[Related past work]',
      '<related-past-work advisory="true">',
      '- [demo/repo] (proj:prev) Earlier payout dialog tweak.',
      '</related-past-work>',
      '',
      plainMsg,
    ].join('\n');
    const genericDone = `Created At: 2026-12-22T10:00:00+08:00\nCompleted At: 2026-12-22T10:01:12+08:00\nDuration: 1m12s\n${a1WithMemory}`;

    const owner = new AgyForegroundOwnership(50);
    owner.observe({
      ...row(2614, 'PLANNER_RESPONSE', 'Confirm layout?'),
      tool_calls: [{ name: 'ask_question' }],
    }, { incarnation: '1:1:0', byteOffset: 100 }, convId);
    // Simulate interactiveAnchor absent/invalidated before user types a plain message.
    owner.clearInteractiveAnchor();
    owner.beginTurn();
    owner.register(1, plainMsg, false, { incarnation: '1:1:0', byteOffset: 100 });
    owner.observe(row(2615, 'GENERIC', genericDone), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(owner.hasBoundInput(1)).toBe(true);
    owner.observe({ ...row(2616, 'PLANNER_RESPONSE', ''), tool_calls: [{ name: 'edit_file' }] }, { incarnation: '1:1:0', byteOffset: 250 }, convId);
    expect(owner.observe(row(2628, 'PLANNER_RESPONSE', 'INCIDENT 2 FIXED'), { incarnation: '1:1:0', byteOffset: 300 }, convId)).toBe(true);
    expect((await owner.output(1))?.content).toBe('INCIDENT 2 FIXED');

    // Negative: plain-text message in A1 with different content MUST NOT bind.
    const foreignOwner = new AgyForegroundOwnership(20);
    foreignOwner.beginTurn();
    foreignOwner.register(1, 'Unrelated message', false, { incarnation: '1:1:0', byteOffset: 100 });
    foreignOwner.observe(row(2615, 'GENERIC', genericDone), { incarnation: '1:1:0', byteOffset: 200 }, convId);
    expect(foreignOwner.hasBoundInput(1)).toBe(false);
  });
});
