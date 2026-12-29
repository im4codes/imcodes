import { describe, expect, it } from 'vitest';
import { AgyForegroundOwnership } from '../../src/agent/agy-foreground-ownership.js';
import type { AgyTranscriptRow } from '../../src/agent/agy-transcript-bridge.js';
import { buildRelatedPastWorkText } from '../../shared/memory-recall-format.js';

const row = (
  step: number,
  type: string,
  content: string,
  source = 'MODEL',
  status = 'DONE',
): AgyTranscriptRow => ({
  step_index: step,
  type,
  content,
  source,
  status,
});

const askQuestionCall = (step: number, text = 'Need confirmation'): AgyTranscriptRow => ({
  step_index: step,
  type: 'PLANNER_RESPONSE',
  content: text,
  source: 'MODEL',
  status: 'DONE',
  tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
});

const askAnswerRow = (step: number, content: string): AgyTranscriptRow => ({
  step_index: step,
  type: 'GENERIC',
  content: `Created At: 2026-12-29T14:12:00Z\nCompleted At: 2026-12-29T14:12:01Z\nDuration: 1s\nA1: ${content}`,
  source: 'MODEL',
  status: 'DONE',
});

describe('AGY foreground attribution regressions (control chars & deferred ask_question prompts)', () => {
  describe('Class 1: non-whitespace control characters stripped by agy', () => {
    it('Incident 2: binds wrapped USER_INPUT when direct outbound text ends with \\u0011\\u0011', async () => {
      const owner = new AgyForegroundOwnership(50);
      owner.authoritative = true;
      owner.beginTurn();
      owner.register(1, '排查截图中的 bug 并修好\u0011\u0011');
      expect(owner.hasUnboundForegroundPrompt()).toBe(true);

      owner.observe(row(2481, 'USER_INPUT', '<USER_REQUEST>\n排查截图中的 bug 并修好\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(owner.hasBoundInput(1)).toBe(true);
      expect(owner.hasUnboundForegroundPrompt()).toBe(false);

      owner.observe(row(2482, 'PLANNER_RESPONSE', '已经修复完成'));
      expect((await owner.output(1))?.content).toBe('已经修复完成');
    });

    it('Incident 3: binds wrapped USER_INPUT when injected <related-past-work> had raw \\u0011\\u0011', async () => {
      const owner = new AgyForegroundOwnership(50);
      owner.authoritative = true;
      owner.beginTurn();
      const rawOutbound = [
        '# Related past work',
        '<related-past-work advisory="true">',
        '- [proj:42klb2464jjxe] Preferences: \u0011\u0011缺少为什么能对接万物啊',
        '</related-past-work>',
        '',
        '继续处理',
      ].join('\n');
      const nativeStripped = rawOutbound.replaceAll('\u0011', '');

      owner.register(1, rawOutbound);
      owner.observe(row(3865, 'USER_INPUT', `<USER_REQUEST>\n${nativeStripped}\n</USER_REQUEST>`, 'USER_EXPLICIT'));
      expect(owner.hasBoundInput(1)).toBe(true);
      expect(owner.hasUnboundForegroundPrompt()).toBe(false);

      owner.observe(row(3866, 'PLANNER_RESPONSE', '处理完成'));
      expect((await owner.output(1))?.content).toBe('处理完成');

      // Also verify the upstream recall formatter now removes the stray bytes proactively.
      const cleanRecall = buildRelatedPastWorkText([
        { projectId: 'imcodes', ref: 'proj:42klb2464jjxe', summary: 'Preferences: \u0011\u0011缺少为什么能对接万物啊' },
      ]);
      expect(cleanRecall).not.toContain('\u0011');
    });

    it('binds plain, companion, slash-echo, concatenated, truncated, and ask_question answers with C0/DEL/C1 controls', async () => {
      // Plain + mixed C0/DEL/C1
      const plainOwner = new AgyForegroundOwnership(50);
      plainOwner.register(1, 'plain\u0000\u001b\u007f\u0085\u009f payload');
      plainOwner.observe(row(1, 'USER_INPUT', 'prefix plain payload suffix', 'USER_EXPLICIT'));
      expect(plainOwner.hasBoundInput(1)).toBe(true);
      plainOwner.observe(row(2, 'PLANNER_RESPONSE', 'ok-plain'));
      expect((await plainOwner.output(1))?.content).toBe('ok-plain');

      // Companion relation
      const compOwner = new AgyForegroundOwnership(50);
      compOwner.register(1, 'Context instructions:\nUse strict mode\n\n任务正文\u0011\u0011');
      compOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\n任务正文\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(compOwner.hasBoundInput(1)).toBe(true);

      // Slash-echo
      const slashOwner = new AgyForegroundOwnership(50);
      slashOwner.register(1, '请执行 /plan\u0011 检查');
      slashOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\n请执行 /plan 检查 /plan\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(slashOwner.hasBoundInput(1)).toBe(true);

      // Concatenated
      const concatOwner = new AgyForegroundOwnership(50);
      concatOwner.register(1, 'alpha\u0011 part');
      concatOwner.register(2, 'beta\u001b part', true);
      concatOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nalpha part beta part\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(concatOwner.hasBoundInput(1)).toBe(true);
      expect(concatOwner.hasBoundInput(2)).toBe(true);

      // Truncated wrapped envelope
      const longBase = `header ${'x'.repeat(120)} tail`;
      const longWithCtrl = `header\u0011 ${'x'.repeat(120)} tail`;
      const truncOwner = new AgyForegroundOwnership(50);
      truncOwner.register(1, longWithCtrl);
      truncOwner.observe(
        row(1, 'USER_INPUT', `<USER_REQUEST>\n${longBase.slice(0, 100)}...\n</USER_REQUEST>`, 'USER_EXPLICIT'),
      );
      expect(truncOwner.hasBoundInput(1)).toBe(true);

      // ask_question GENERIC(DONE) answer with control chars
      const askOwner = new AgyForegroundOwnership(50);
      askOwner.register(1, '选择方案\u0011A');
      askOwner.observe(askAnswerRow(10, '选择方案A'), { incarnation: 'i1', byteOffset: 200 });
      expect(askOwner.hasBoundInput(1)).toBe(true);
      askOwner.observe(row(11, 'PLANNER_RESPONSE', 'answer-ack'), { incarnation: 'i1', byteOffset: 300 });
      expect((await askOwner.output(1))?.content).toBe('answer-ack');

      // Middle-truncated ask_question answer with control chars
      const midOwner = new AgyForegroundOwnership(50);
      const midBase = `Q1: ${'a'.repeat(100)} middle ${'b'.repeat(30)} END`;
      midOwner.register(1, `Q1:\u0011 ${'a'.repeat(100)} middle ${'b'.repeat(30)}\u001b END`);
      midOwner.observe(
        {
          step_index: 20,
          type: 'GENERIC',
          content: [
            'Created At: 2026-12-29T14:12:00Z',
            'Completed At: 2026-12-29T14:12:01Z',
            "The tool's output was truncated due to being too long.",
            '',
            'Here is a preview with the middle of the output truncated:',
            'Duration: 1s',
            `A1: ${midBase.slice(0, 90)}`,
            '<truncated 12 of 500 bytes from the middle of the output>',
            midBase.slice(-20),
          ].join('\n'),
          source: 'MODEL',
          status: 'DONE',
        },
        { incarnation: 'i1', byteOffset: 400 },
      );
      expect(midOwner.hasBoundInput(1)).toBe(true);
    });

    it('control-char-only prompts collapse to empty and never bind unrelated rows', async () => {
      const owner = new AgyForegroundOwnership(20);
      owner.register(1, '\u0000\u0011\u001b\u007f\u009f  \t\n');
      owner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nunrelated user message\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(owner.hasBoundInput(1)).toBe(false);
      owner.observe(row(2, 'USER_INPUT', '\u0011\u0011', 'USER_EXPLICIT'));
      expect(owner.hasBoundInput(1)).toBe(false);
      expect(await owner.output(1)).toBeUndefined();
    });
  });

  describe('Class 2: deferred steered USER_INPUT buffered behind open ask_question', () => {
    it('Case A (Incident 1 / Dec 28): preserves Turn 2 lane when deferred USER_INPUT drains after GENERIC(DONE)', async () => {
      const owner = new AgyForegroundOwnership(50);
      owner.authoritative = true;

      // Turn 1: G1 is active, steered G2 arrives and is buffered by agy behind open ask_question(2375).
      owner.beginTurn();
      owner.register(1, '请帮我核对上线配置', false, { incarnation: 'i1', byteOffset: 100 });
      owner.observe(row(2373, 'USER_INPUT', '<USER_REQUEST>\n请帮我核对上线配置\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 150 });
      owner.register(2, '顺便把日志路径也查一下', true, { incarnation: 'i1', byteOffset: 180 });
      owner.observe(askQuestionCall(2375, '请确认目标环境'), { incarnation: 'i1', byteOffset: 200 });
      expect(owner.settle(1)?.step_index).toBe(2375);
      expect(owner.hasBoundInput(2)).toBe(false);
      expect(owner.hasInteractiveContinuation()).toBe(true);

      owner.releaseTurn();

      // Turn 2: G3 answers ask_question -> GENERIC(DONE)(2376) binds G3, then deferred G2 drains as USER_INPUT(2377).
      owner.beginTurn();
      owner.register(3, '确认使用生产环境', false, { incarnation: 'i1', byteOffset: 250 });
      owner.observe(askAnswerRow(2376, '确认使用生产环境'), { incarnation: 'i1', byteOffset: 300 });
      expect(owner.hasBoundInput(3)).toBe(true);

      owner.observe(row(2377, 'USER_INPUT', '<USER_REQUEST>\n顺便把日志路径也查一下\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 350 });
      expect(owner.hasActiveLane()).toBe(true);

      owner.observe(row(2380, 'PLANNER_RESPONSE', '生产环境核对完成，日志路径已记录'), { incarnation: 'i1', byteOffset: 400 });
      expect((await owner.output(3))?.step_index).toBe(2380);
    });

    it('Case B: preserves interactiveResume when deferred USER_INPUT drains before GENERIC(DONE)', async () => {
      const owner = new AgyForegroundOwnership(50);
      owner.beginTurn();
      owner.register(1, '第一轮任务', false, { incarnation: 'i1', byteOffset: 100 });
      owner.observe(row(100, 'USER_INPUT', '<USER_REQUEST>\n第一轮任务\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 120 });
      owner.register(2, '缓冲的补充指令', true, { incarnation: 'i1', byteOffset: 130 });
      owner.observe(askQuestionCall(102, '需要确认'), { incarnation: 'i1', byteOffset: 140 });
      expect(owner.settle(1)?.step_index).toBe(102);
      owner.releaseTurn();

      owner.beginTurn();
      owner.register(3, '继续执行方案 A', false, { incarnation: 'i1', byteOffset: 160 });

      // Deferred USER_INPUT arrives BEFORE GENERIC(DONE).
      owner.observe(row(104, 'USER_INPUT', '<USER_REQUEST>\n缓冲的补充指令\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 180 });
      owner.observe(askAnswerRow(103, '继续执行方案 A'), { incarnation: 'i1', byteOffset: 200 });
      expect(owner.hasBoundInput(3)).toBe(true);

      // Stale response at step 104 must be ignored; step 106 binds cleanly.
      owner.observe(row(104, 'PLANNER_RESPONSE', 'stale'), { incarnation: 'i1', byteOffset: 220 });
      expect(owner.hasActiveLane()).toBe(true);
      owner.observe(row(106, 'PLANNER_RESPONSE', '方案 A 完成'), { incarnation: 'i1', byteOffset: 240 });
      expect((await owner.output(3))?.step_index).toBe(106);
    });

    it('handles multiple/coalesced deferred prompts, control chars in deferred prompts, and nested ask_question', async () => {
      const owner = new AgyForegroundOwnership(50);
      owner.beginTurn();
      owner.register(1, 'Turn 1 start', false, { incarnation: 'i1', byteOffset: 10 });
      owner.observe(row(10, 'USER_INPUT', '<USER_REQUEST>\nTurn 1 start\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
      owner.register(2, 'deferred one\u0011\u0011', true, { incarnation: 'i1', byteOffset: 24 });
      owner.register(3, 'deferred two', true, { incarnation: 'i1', byteOffset: 28 });
      owner.observe(askQuestionCall(12, 'Q1'), { incarnation: 'i1', byteOffset: 30 });
      expect(owner.settle(1)?.step_index).toBe(12);
      owner.releaseTurn();

      // Turn 2 opens a nested ask_question before Turn 1's deferred prompts drain.
      owner.beginTurn();
      owner.register(4, 'Answer Q1', false, { incarnation: 'i1', byteOffset: 50 });
      owner.observe(askAnswerRow(13, 'Answer Q1'), { incarnation: 'i1', byteOffset: 60 });
      owner.register(5, 'deferred three', true, { incarnation: 'i1', byteOffset: 65 });
      owner.observe(askQuestionCall(15, 'Q2'), { incarnation: 'i1', byteOffset: 70 });
      expect(owner.settle(4)?.step_index).toBe(15);
      owner.releaseTurn();

      // Turn 3 answers Q2 and receives coalesced deferred one + two + three (with control chars stripped).
      owner.beginTurn();
      owner.register(6, 'Answer Q2', false, { incarnation: 'i1', byteOffset: 80 });
      owner.observe(askAnswerRow(16, 'Answer Q2'), { incarnation: 'i1', byteOffset: 90 });
      owner.observe(
        row(
          17,
          'USER_INPUT',
          '<USER_REQUEST>\ndeferred one\n</USER_REQUEST>\n<USER_REQUEST>\ndeferred two\n</USER_REQUEST>\n<USER_REQUEST>\ndeferred three\n</USER_REQUEST>',
          'USER_EXPLICIT',
        ),
        { incarnation: 'i1', byteOffset: 100 },
      );
      expect(owner.hasActiveLane()).toBe(true);
      owner.observe(row(18, 'PLANNER_RESPONSE', 'Turn 3 done'), { incarnation: 'i1', byteOffset: 110 });
      expect((await owner.output(6))?.step_index).toBe(18);
    });

    it('fails closed on foreign USER_INPUT, replayed deferred prompt, and non-interactive turns', async () => {
      // 1. Foreign USER_INPUT clears active lane
      const foreignOwner = new AgyForegroundOwnership(20);
      foreignOwner.beginTurn();
      foreignOwner.register(1, 'T1', false, { incarnation: 'i1', byteOffset: 10 });
      foreignOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nT1\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
      foreignOwner.register(2, 'deferred合法指令', true, { incarnation: 'i1', byteOffset: 25 });
      foreignOwner.observe(askQuestionCall(2, 'Q'), { incarnation: 'i1', byteOffset: 30 });
      foreignOwner.settle(1);
      foreignOwner.releaseTurn();

      foreignOwner.beginTurn();
      foreignOwner.register(3, 'Ans', false, { incarnation: 'i1', byteOffset: 40 });
      foreignOwner.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 50 });
      foreignOwner.observe(row(4, 'USER_INPUT', '<USER_REQUEST>\ncompletely foreign input\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 60 });
      expect(foreignOwner.hasActiveLane()).toBe(false);
      foreignOwner.observe(row(5, 'PLANNER_RESPONSE', 'must not bind'), { incarnation: 'i1', byteOffset: 70 });
      expect(await foreignOwner.output(3)).toBeUndefined();

      // 2. Replayed deferred prompt fails closed (one-shot consumption)
      const replayOwner = new AgyForegroundOwnership(20);
      replayOwner.beginTurn();
      replayOwner.register(1, 'T1', false, { incarnation: 'i1', byteOffset: 10 });
      replayOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nT1\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
      replayOwner.register(2, 'one-shot deferred', true, { incarnation: 'i1', byteOffset: 25 });
      replayOwner.observe(askQuestionCall(2, 'Q'), { incarnation: 'i1', byteOffset: 30 });
      replayOwner.settle(1);
      replayOwner.releaseTurn();

      replayOwner.beginTurn();
      replayOwner.register(3, 'Ans', false, { incarnation: 'i1', byteOffset: 40 });
      replayOwner.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 50 });
      replayOwner.observe(row(4, 'USER_INPUT', '<USER_REQUEST>\none-shot deferred\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 60 });
      expect(replayOwner.hasActiveLane()).toBe(true);
      replayOwner.observe(row(5, 'USER_INPUT', '<USER_REQUEST>\none-shot deferred\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 70 });
      expect(replayOwner.hasActiveLane()).toBe(false);
      replayOwner.observe(row(6, 'PLANNER_RESPONSE', 'must not bind'), { incarnation: 'i1', byteOffset: 80 });
      expect(await replayOwner.output(3)).toBeUndefined();

      // 3. Non-interactive turn (no interactiveAnchor) does NOT carry over unbound prompts
      const normalOwner = new AgyForegroundOwnership(20);
      normalOwner.beginTurn();
      normalOwner.register(1, 'normal T1');
      normalOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nnormal T1\n</USER_REQUEST>', 'USER_EXPLICIT'));
      normalOwner.register(2, 'should not persist', true);
      normalOwner.observe(row(2, 'PLANNER_RESPONSE', 'normal done'));
      await normalOwner.output(1);
      normalOwner.releaseTurn();

      normalOwner.beginTurn();
      normalOwner.register(3, 'T2');
      normalOwner.observe(row(3, 'USER_INPUT', '<USER_REQUEST>\nT2\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(normalOwner.hasActiveLane()).toBe(true);
      normalOwner.observe(row(4, 'USER_INPUT', '<USER_REQUEST>\nshould not persist\n</USER_REQUEST>', 'USER_EXPLICIT'));
      expect(normalOwner.hasActiveLane()).toBe(false);

      // 4. Carry-over queue is strictly bounded at 16 entries (oldest evicted)
      const capOwner = new AgyForegroundOwnership(20);
      capOwner.beginTurn();
      capOwner.register(1, 'T1', false, { incarnation: 'i1', byteOffset: 10 });
      capOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nT1\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
      for (let i = 0; i < 20; i += 1) {
        capOwner.register(10 + i, `deferred-cap-${i}`, true, { incarnation: 'i1', byteOffset: 21 + i });
      }
      capOwner.observe(askQuestionCall(2, 'Q'), { incarnation: 'i1', byteOffset: 50 });
      capOwner.settle(1);
      capOwner.releaseTurn();

      capOwner.beginTurn();
      capOwner.register(40, 'Ans', false, { incarnation: 'i1', byteOffset: 100 });
      capOwner.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 110 });
      // Newest entry (#19) is retained
      capOwner.observe(row(4, 'USER_INPUT', '<USER_REQUEST>\ndeferred-cap-19\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 120 });
      expect(capOwner.hasActiveLane()).toBe(true);
      // Oldest evicted entry (#0) fails closed
      capOwner.observe(row(5, 'USER_INPUT', '<USER_REQUEST>\ndeferred-cap-0\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 130 });
      expect(capOwner.hasActiveLane()).toBe(false);
    });

    it('rejects foreign plain/wrapped inputs that only contain a short deferred prompt substring across Case A, Case B, and watermark paths', async () => {
      const setupDeferredOk = (withWatermark = true) => {
        const owner = new AgyForegroundOwnership(20);
        owner.beginTurn();
        owner.register(1, 'T1', false, withWatermark ? { incarnation: 'i1', byteOffset: 10 } : undefined);
        owner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nT1\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
        owner.register(2, 'ok', true, withWatermark ? { incarnation: 'i1', byteOffset: 25 } : undefined);
        owner.observe(askQuestionCall(2, 'Q'), { incarnation: 'i1', byteOffset: 30 });
        owner.settle(1);
        owner.releaseTurn();
        owner.beginTurn();
        owner.register(3, 'Ans', false, withWatermark ? { incarnation: 'i1', byteOffset: 40 } : undefined);
        return owner;
      };

      // Case A (post-GENERIC): substring matches MUST clear lane; exact "ok" and "ok\u0011" stay valid one-shot
      for (const foreignInput of [
        'book hotel',
        'ok foreign',
        'foreign ok',
        '<USER_REQUEST>\nbook hotel\n</USER_REQUEST>',
        '<USER_REQUEST>\nok foreign\n</USER_REQUEST>',
      ]) {
        const o = setupDeferredOk();
        o.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 50 });
        expect(o.hasActiveLane()).toBe(true);
        o.observe(row(4, 'USER_INPUT', foreignInput, 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 60 });
        expect(o.hasActiveLane()).toBe(false);
      }

      // Case A exact plain "ok" (and control-char variant) consumes once, then replay fails closed
      for (const validInput of ['ok', 'ok\u0011']) {
        const o = setupDeferredOk();
        o.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 50 });
        o.observe(row(4, 'USER_INPUT', validInput, 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 60 });
        expect(o.hasActiveLane()).toBe(true);
        o.observe(row(5, 'USER_INPUT', 'ok', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 70 });
        expect(o.hasActiveLane()).toBe(false);
      }

      // Case A: concatenated full deferred plain text matches when both were deferred
      const concatOwner = new AgyForegroundOwnership(20);
      concatOwner.beginTurn();
      concatOwner.register(1, 'T1', false, { incarnation: 'i1', byteOffset: 10 });
      concatOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nT1\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
      concatOwner.register(2, 'alpha', true, { incarnation: 'i1', byteOffset: 22 });
      concatOwner.register(3, 'beta', true, { incarnation: 'i1', byteOffset: 24 });
      concatOwner.observe(askQuestionCall(2, 'Q'), { incarnation: 'i1', byteOffset: 30 });
      concatOwner.settle(1);
      concatOwner.releaseTurn();
      concatOwner.beginTurn();
      concatOwner.register(4, 'Ans', false, { incarnation: 'i1', byteOffset: 40 });
      concatOwner.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 50 });
      concatOwner.observe(row(4, 'USER_INPUT', 'alpha beta', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 60 });
      expect(concatOwner.hasActiveLane()).toBe(true);
      concatOwner.observe(row(5, 'PLANNER_RESPONSE', 'done-concat'), { incarnation: 'i1', byteOffset: 70 });
      expect((await concatOwner.output(4))?.content).toBe('done-concat');

      // Case A: foreign text prepended to a long truncated deferred prompt must fail closed (anchored prefix only)
      const longDeferred = `deferred-prefix ${'z'.repeat(100)} deferred-tail`;
      const truncOwner = new AgyForegroundOwnership(20);
      truncOwner.beginTurn();
      truncOwner.register(1, 'T1', false, { incarnation: 'i1', byteOffset: 10 });
      truncOwner.observe(row(1, 'USER_INPUT', '<USER_REQUEST>\nT1\n</USER_REQUEST>', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 20 });
      truncOwner.register(2, longDeferred, true, { incarnation: 'i1', byteOffset: 25 });
      truncOwner.observe(askQuestionCall(2, 'Q'), { incarnation: 'i1', byteOffset: 30 });
      truncOwner.settle(1);
      truncOwner.releaseTurn();
      truncOwner.beginTurn();
      truncOwner.register(3, 'Ans', false, { incarnation: 'i1', byteOffset: 40 });
      truncOwner.observe(askAnswerRow(3, 'Ans'), { incarnation: 'i1', byteOffset: 50 });
      truncOwner.observe(
        row(4, 'USER_INPUT', `foreign ${longDeferred.slice(0, 95)}...`, 'USER_EXPLICIT'),
        { incarnation: 'i1', byteOffset: 60 },
      );
      expect(truncOwner.hasActiveLane()).toBe(false);

      // Case B (pre-GENERIC, interactiveResume active): foreign substring invalidates resume; exact "ok" keeps it
      for (const foreignInput of ['book hotel', 'ok foreign']) {
        const o = setupDeferredOk();
        o.observe(row(4, 'USER_INPUT', foreignInput, 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 50 });
        o.observe(row(5, 'PLANNER_RESPONSE', 'must not bind'), { incarnation: 'i1', byteOffset: 60 });
        expect(o.hasBoundInput(3)).toBe(false);
        expect(await o.output(3)).toBeUndefined();
      }
      {
        const o = setupDeferredOk();
        o.observe(row(4, 'USER_INPUT', 'ok', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 50 });
        o.observe(row(5, 'PLANNER_RESPONSE', 'bound-after-ok'), { incarnation: 'i1', byteOffset: 60 });
        expect((await o.output(3))?.content).toBe('bound-after-ok');
      }

      // Behind continuationWatermark (byteOffset <= 40): foreign substring invalidates resume; exact "ok" consumes once
      for (const foreignInput of ['book hotel', 'ok foreign']) {
        const o = setupDeferredOk();
        o.observe(row(4, 'USER_INPUT', foreignInput, 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 38 });
        o.observe(row(5, 'PLANNER_RESPONSE', 'must not bind'), { incarnation: 'i1', byteOffset: 60 });
        expect(o.hasBoundInput(3)).toBe(false);
        expect(await o.output(3)).toBeUndefined();
      }
      {
        const o = setupDeferredOk();
        o.observe(row(4, 'USER_INPUT', 'ok', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 38 });
        o.observe(row(5, 'PLANNER_RESPONSE', 'bound-after-wm-ok'), { incarnation: 'i1', byteOffset: 60 });
        expect((await o.output(3))?.content).toBe('bound-after-wm-ok');
      }
      {
        const o = setupDeferredOk();
        o.observe(row(4, 'USER_INPUT', 'ok', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 38 });
        // Second replay fails closed
        o.observe(row(5, 'USER_INPUT', 'ok', 'USER_EXPLICIT'), { incarnation: 'i1', byteOffset: 39 });
        o.observe(row(6, 'PLANNER_RESPONSE', 'must not bind'), { incarnation: 'i1', byteOffset: 60 });
        expect(o.hasBoundInput(3)).toBe(false);
        expect(await o.output(3)).toBeUndefined();
      }
    });
  });
});
