import { describe, expect, it } from 'vitest';
import { QUICK_COLLAB_LIMITS } from '../../shared/quick-collab-agents.js';
import { formatQuickCollabFanInBody } from '../src/routes/quick-collab.js';

describe('formatQuickCollabFanInBody budget & attribution', () => {
  it('preserves full MAX_REPLY_CHARS single-target reply including tail marker and exposes singleOriginAlias', () => {
    const tail = '_END_8000';
    const full = `${'A'.repeat(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS - tail.length)}${tail}`;
    expect([...full].length).toBe(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS);

    const formatted = formatQuickCollabFanInBody(
      [{ target_alias: 'mini:CD-Brain', reply_text: full }],
      'complete',
    );
    expect(formatted.singleOriginAlias).toBe('mini:CD-Brain');
    expect(formatted.body).toBe(full);
    expect(formatted.body.endsWith(tail)).toBe(true);
    expect([...formatted.body].length).toBe(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS);
  });

  it('keeps ALL 8 replied members and fair body slices within MAX_REPLY_CHARS when each replies 1,200 chars', () => {
    const rows = Array.from({ length: 8 }, (_, idx) => ({
      target_alias: `member${idx + 1}`,
      reply_text: `${String(idx + 1).repeat(1_200)}`,
    }));
    const formatted = formatQuickCollabFanInBody(rows, 'complete');
    expect(formatted.singleOriginAlias).toBeUndefined();
    expect([...formatted.body].length).toBeLessThanOrEqual(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS);
    for (let i = 1; i <= 8; i += 1) {
      expect(formatted.body).toContain(`- @member${i}: ${String(i).repeat(200)}`);
    }
  });

  it('water-fills unused budget from short replies to long replies while preserving pending footer', () => {
    const shortReply = 'LGTM';
    const longReply = `LONG_${'z'.repeat(6_000)}`;
    const formatted = formatQuickCollabFanInBody(
      [
        { target_alias: 'shorty', reply_text: shortReply },
        { target_alias: 'verbose', reply_text: longReply },
        { target_alias: 'silent', reply_text: null },
      ],
      'timeout',
    );
    expect([...formatted.body].length).toBeLessThanOrEqual(QUICK_COLLAB_LIMITS.MAX_REPLY_CHARS);
    expect(formatted.body).toContain('- @shorty: LGTM');
    expect(formatted.body).toContain('- @verbose: LONG_');
    expect(formatted.body).toContain('Pending/no reply: @silent');
    expect(formatted.body).toContain(longReply);
  });
});
