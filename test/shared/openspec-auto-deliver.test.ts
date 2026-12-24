import { describe, expect, it } from 'vitest';
import {
  buildOpenSpecTaskDeliveryPrompt,
  parseOpenSpecTasksMarkdown,
  validateOpenSpecChangeSlug,
} from '../../shared/openspec-auto-deliver.js';

describe('shared/openspec-auto-deliver', () => {
  it('validates safe change slugs and rejects traversal, separators, whitespace, and control chars', () => {
    expect(validateOpenSpecChangeSlug('my-feature_v2.1')).toEqual({ ok: true, value: 'my-feature_v2.1' });
    expect(validateOpenSpecChangeSlug('中文-变更')).toEqual({ ok: true, value: '中文-变更' });

    for (const bad of [
      '',
      '   ',
      ' ../secret',
      '../secret',
      'a/../b',
      'a/b',
      'a\\b',
      '.',
      '..',
      '~home',
      'C:\\Windows',
      '\\\\server\\share',
      'has space',
      'bad\nname',
      'bad\0name',
      'bad\u00a0name',
      'bad\u2028name',
      'bad\u2029name',
      'bad\u0085name',
      'bad\u200bname',
      'bad\u202ename',
      'bad\ufeffname',
      'bad\u3000name',
      'bad`tick',
      'bad"quote',
      "bad'quote",
      'bad<angle>',
      'bad:colon',
      'bad|pipe',
      'bad?q',
      'bad*star',
      'x'.repeat(129),
    ]) {
      expect(validateOpenSpecChangeSlug(bad).ok, `expected invalid: ${JSON.stringify(bad)}`).toBe(false);
    }
    expect(validateOpenSpecChangeSlug(123).ok).toBe(false);
  });

  it('builds the full Brain task-system delivery prompt in EN and ZH without legacy markers', () => {
    const enOff = buildOpenSpecTaskDeliveryPrompt({
      changeName: 'simplify-openspec',
      autoCommitPush: false,
      locale: 'en',
    });
    expect(enOff).toContain('openspec/changes/simplify-openspec/');
    expect(enOff).toContain('proposal.md');
    expect(enOff).toContain('design.md');
    expect(enOff).toContain('tasks.md');
    expect(enOff).toContain('specs/');
    expect(enOff).toContain('pair_create');
    expect(enOff).toContain('dependsOn');
    expect(enOff).toContain('cron_create_self');
    expect(enOff).toContain('completionPolicy="until_complete"');
    expect(enOff).toContain('>= 20m');
    expect(enOff).toContain('pair_close');
    expect(enOff).toContain('action="done"');
    expect(enOff).toContain('cron_cancel_self');
    expect(enOff).toContain('do not push any branch automatically');
    expect(enOff).not.toContain('openspec_auto_deliver');
    expect(enOff).not.toContain('IMCODES_TASK');

    const enOn = buildOpenSpecTaskDeliveryPrompt({
      changeName: 'simplify-openspec',
      autoCommitPush: true,
      locale: 'en',
    });
    expect(enOn).toContain('commit and push');
    expect(enOn).toContain('openspec/');
    expect(enOn).toContain('docs/');

    const zhOn = buildOpenSpecTaskDeliveryPrompt({
      changeName: 'simplify-openspec',
      autoCommitPush: true,
      locale: 'zh-CN',
    });
    expect(zhOn).toContain('pair_create');
    expect(zhOn).toContain('dependsOn');
    expect(zhOn).toContain('cron_create_self');
    expect(zhOn).toContain('completionPolicy="until_complete"');
    expect(zhOn).toContain('>= 20m');
    expect(zhOn).toContain('pair_close');
    expect(zhOn).toContain('cron_cancel_self');
    expect(zhOn).toContain('自动提交并推送');
    expect(zhOn).not.toContain('openspec_auto_deliver');

    const zhOff = buildOpenSpecTaskDeliveryPrompt({
      changeName: 'simplify-openspec',
      autoCommitPush: false,
      locale: 'zh-TW',
    });
    expect(zhOff).toContain('不要自动推送');
  });

  it('throws when building a prompt for an invalid change name', () => {
    expect(() =>
      buildOpenSpecTaskDeliveryPrompt({ changeName: '../escape', autoCommitPush: false }),
    ).toThrow(/Invalid OpenSpec change name/);
  });

  it('parses markdown checklists outside fenced code blocks', () => {
    const stats = parseOpenSpecTasksMarkdown([
      '- [x] Done task',
      '- [ ] Pending task',
      '```md',
      '- [x] Ignored inside fence',
      '```',
      '- [X] Uppercase done',
    ].join('\n'));
    expect(stats.total).toBe(3);
    expect(stats.checked).toBe(2);
    expect(stats.unchecked).toBe(1);
    expect(stats.items.map((item) => item.label)).toEqual([
      'Done task',
      'Pending task',
      'Uppercase done',
    ]);
  });
});
