import { describe, expect, it } from 'vitest';
import { isMemoryNoiseSummary, isMemoryNoiseTurn } from '../../shared/memory-noise-patterns.js';

describe('memory-noise-patterns', () => {
  it('detects raw API connection failure turns', () => {
    expect(isMemoryNoiseTurn('[API Error: Connection error. (cause: fetch failed)]')).toBe(true);
    expect(isMemoryNoiseTurn('Fixed bug where users saw [API Error: Connection error. (cause: fetch failed)]')).toBe(false);
  });

  it('detects summaries whose assistant output is only API failure noise', () => {
    expect(isMemoryNoiseSummary('**Assistant:** [API Error: Connection error. (cause: fetch failed)]')).toBe(true);
    expect(isMemoryNoiseSummary('## Conversation\n\n**User:** Continue\n\n**Assistant:** [API Error: Connection error. (cause: fetch failed)]')).toBe(true);
    expect(isMemoryNoiseSummary('## Resolution\nFixed websocket reconnect handling so fetch failed no longer appears.')).toBe(false);
  });
  it.each([
    '## Problem\n本轮仅提供两条被省略的时间线记录，无法确定具体请求或进展。',
    'Only elided timeline records were provided; cannot determine the specific request or progress.',
    '## Problem\nThe turn contains only two elided timeline references.\n## Next/Risks\nProvide the event body to summarize.',
    '## Problem\n需提供事件正文后才能总结。',
    '本次新增事件仅包含两个被省略的时间线记录，无法确认具体请求/进展。',
    '两条新增时间线事件内容已省略，无法确定具体事项。',
    'The provided events are only elided timeline references; no concrete request or progress can be determined.',
    '## Problem\n- [event:abc — 5KB elided, retrievable via chat_get_event]',
    '- Key decisions: None.; 无新决策; *(none)*\n- Constraints: N/A',
    '## Decisions\n- （无）\n- None provided in this turn.*',
    '## Key Decisions\n1. **Preferences:** N/A\n2. **Constraints**: None.',
    '- Key decisions: 仅 F2 需返修 / 保持冻结',
    '- Key decisions: Do not alter current audit HEAD',
    '## Decisions',
    '   ',
  ])('recognizes a contentless summary: %s', (summary) => {
    expect(isMemoryNoiseSummary(summary)).toBe(true);
  });

  it.each([
    '## Done\n等待审计结论',
    '## Problem\nFix the bug where elided timeline records hide a long request.',
    '## Decisions\n- Keep audit HEAD immutable after submission.',
    '- Key decisions: None.; Keep raw timeline prose when tool output is elided.',
    '- Preferences: None is a valid enum value.',
    '## Problem\n本轮仅提供两条被省略的时间线记录，无法确定具体请求或进展。\n## Done\n已修复压缩器保留正文。',
    '## Problem\nOnly elided timeline records were provided; cannot determine the specific request or progress. Fixed the serializer today.',
    '## User-Pinned Notes\n记住审计完成后再更新 HEAD。',
  ])('retains substantive memory: %s', (summary) => {
    expect(isMemoryNoiseSummary(summary)).toBe(false);
  });
});
