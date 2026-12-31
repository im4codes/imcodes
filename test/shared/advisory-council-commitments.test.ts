import { describe, expect, it } from 'vitest';
import {
  ADVISORY_COMMITMENT_DEFAULTS,
  appendPendingCommitment,
  extractDeferredCommitmentSnippet,
  formatPendingCommitmentsForDigest,
  normalizePendingCommitments,
  prunePendingCommitments,
} from '../../shared/advisory-council-commitments.js';

describe('shared/advisory-council-commitments', () => {
  it('detects Chinese and English verbal deferred commitments', () => {
    const positives = [
      '过段时间我再把这部分迁移脚本补上。',
      '过会儿我再做 X。',
      '过一会儿我去处理这个告警。',
      '过会我再看看日志。',
      '后续我再补测试。',
      '后续我会跟进这个单子。',
      'CI 已经跑完了，过会儿我再合入 dev。',
      '我已经修好报错了，后续我再补测试。',
      '昨天说过稍后部署已经完成了，过会儿我再补监控。',
      '稍后我继续处理这个报错。',
      '等 CI 绿了我就合入 dev 并通知你。',
      '等那边构建完成后，我们再补一轮验证。',
      '我得记得晚点检查一下后台日志。',
      'Once the build finishes, I will merge the branch and notify you.',
      'After the tests pass, we will push the release.',
      'The build is already green, so later I will merge it.',
      'Later I will follow up on that timeout issue.',
      "I'll clean up the temporary staging files in a bit.",
      'I need to remember to check the deployment metrics after rollout.',
    ];

    for (const sample of positives) {
      const hit = extractDeferredCommitmentSnippet(sample);
      expect(hit, `expected commitment hit for: ${sample}`).toBeTruthy();
      expect([...hit!].length).toBeLessThanOrEqual(ADVISORY_COMMITMENT_DEFAULTS.maxCommitmentSnippetChars);
    }
  });

  it('ignores ordinary replies, user instructions, fenced code blocks, and blockquotes', () => {
    const negatives = [
      '已完成修复并通过所有单元测试。',
      '昨天说过稍后我会部署，已经完成了。',
      '之前承诺过等 CI 绿了我就合入，刚刚已经合并完了。',
      '后续步骤请看文档。',
      '后续已完成。',
      'Yesterday I said I would deploy later, and it is already done.',
      'All unit tests passed and typecheck is green.',
      'Here is the updated helper function for parsing dates.',
      '已修复完成，稍后你可以刷新页面看看。',
      '```ts\n// Later I will fix this race condition\nconst msg = "等 CI 绿了我再合入";\n```',
      '~~~\nOnce the deploy completes, I will clean up the cache.\n~~~',
      '> 等 CI 绿了我就合入 dev。\n> Later I will follow up on the deploy.',
    ];

    for (const sample of negatives) {
      expect(extractDeferredCommitmentSnippet(sample), `expected null for: ${sample}`).toBeNull();
    }
  });

  it('deduplicates similar snippets, caps stored entries to 3, truncates safely to <=180 chars without lone surrogates, and expires >24h', () => {
    const now = 1_000_000_000;
    const longEmoji = '等 CI 绿了我就合并分支🚀'.repeat(25);
    const snippet = extractDeferredCommitmentSnippet(longEmoji)!;
    expect([...snippet].length).toBeLessThanOrEqual(ADVISORY_COMMITMENT_DEFAULTS.maxCommitmentSnippetChars);
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogate.test(snippet)).toBe(false);

    let list = appendPendingCommitment([], {
      id: 'c1',
      snippet: '等 CI 绿了我就合入 dev。',
      capturedAt: now,
      eventSeq: 1,
    });
    // Near-duplicate punctuation/whitespace update replaces and keeps count = 1.
    list = appendPendingCommitment(list, {
      id: 'c1_dup',
      snippet: '等CI绿了我就合入dev！',
      capturedAt: now + 1000,
      eventSeq: 2,
    });
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe('c1');
    expect(list[0]!.eventSeq).toBe(2);

    list = appendPendingCommitment(list, { id: 'c2', snippet: '稍后我会补上重试机制。', capturedAt: now + 2000, eventSeq: 3 });
    list = appendPendingCommitment(list, { id: 'c3', snippet: 'Later I will verify the metrics.', capturedAt: now + 3000, eventSeq: 4 });
    list = appendPendingCommitment(list, { id: 'c4', snippet: 'Once staging recovers I will run smoke tests.', capturedAt: now + 4000, eventSeq: 5 });

    expect(list).toHaveLength(ADVISORY_COMMITMENT_DEFAULTS.maxPendingCommitments);
    expect(list.map((c) => c.id)).toEqual(['c2', 'c3', 'c4']);

    // Expire entries older than 24h.
    const expired = prunePendingCommitments(list, {
      now: now + ADVISORY_COMMITMENT_DEFAULTS.commitmentTtlMs + 5000,
    });
    expect(expired).toHaveLength(0);

    // Prune evaluated entries by eventSeq while preserving newer ones.
    const afterAudit = prunePendingCommitments(list, { now: now + 10_000, auditedEventSeq: 4 });
    expect(afterAudit.map((c) => c.id)).toEqual(['c4']);

    // Normalize malformed/legacy entries safely.
    expect(normalizePendingCommitments(undefined)).toEqual([]);
    expect(normalizePendingCommitments([{ id: '', snippet: 'x' }, { id: 'ok', snippet: 'Valid reminder', capturedAt: -5, eventSeq: 3.9, turnsElapsed: 1.7 }]))
      .toEqual([{ id: 'ok', snippet: 'Valid reminder', capturedAt: 0, eventSeq: 3, turnsElapsed: 1 }]);

    const formatted = formatPendingCommitmentsForDigest(afterAudit, now + 124_000);
    expect(formatted).toContain('seq=5');
    expect(formatted).toContain('age=2m');
    expect(formatted).toContain('Once staging recovers');
  });
});
