import { describe, expect, it } from 'vitest';
import {
  matchInlineServerTrigger,
  SERVER_TRIGGER_QUERY_MAX,
  stripInlineServerTrigger,
} from '../src/util/server-trigger.js';

describe('server-trigger', () => {
  it('matches halfwidth : and fullwidth ： at start-of-line or after whitespace with optional query', () => {
    expect(matchInlineServerTrigger(':')).toBe('');
    expect(matchInlineServerTrigger('：')).toBe('');
    expect(matchInlineServerTrigger('hi :')).toBe('');
    expect(matchInlineServerTrigger('hi ：')).toBe('');
    expect(matchInlineServerTrigger('hi\n:k1-srv')).toBe('k1-srv');
    expect(matchInlineServerTrigger('hi\t：mini')).toBe('mini');
    expect(matchInlineServerTrigger(':mini')).toBe('mini');
    expect(matchInlineServerTrigger('：香港节点')).toBe('香港节点');
    expect(matchInlineServerTrigger('帮我去 :srv.01_test-a')).toBe('srv.01_test-a');
    expect(matchInlineServerTrigger(`:${'a'.repeat(SERVER_TRIGGER_QUERY_MAX)}`)).toBe('a'.repeat(SERVER_TRIGGER_QUERY_MAX));
  });

  it('rejects double/mixed colons, inserted markers, URLs, times, key:value pairs, prose colons, and overlong queries', () => {
    const rejected = [
      '',
      'hello',
      '::',
      '：：',
      ':：',
      '：:',
      '::abc',
      '：：mini',
      ':：mini',
      '：:mini',
      '::(srv-1)-(mini)',
      '::(srv-1)',
      ':(srv-1)',
      'hi ::(srv-1)-(mini)',
      'http://example.com',
      'https://im.codes/path',
      'ftp://host',
      '12:30',
      'foo:bar',
      'std::vector',
      '注意：',
      '注意：mini',
      '请帮我查一下：',
      '请帮我查一下：mini',
      '如下：xxx',
      ': ',
      '： ',
      ':a b',
      '：a b',
      ':foo:bar',
      ':foo：bar',
      ':foo(bar)',
      ':foo)bar',
      `:${'a'.repeat(SERVER_TRIGGER_QUERY_MAX + 1)}`,
    ];
    for (const sample of rejected) {
      expect(matchInlineServerTrigger(sample), `should reject ${JSON.stringify(sample)}`).toBeNull();
    }
  });

  it('strips trailing :query / ：query while preserving leading whitespace boundary', () => {
    expect(stripInlineServerTrigger(':')).toBe('');
    expect(stripInlineServerTrigger('：')).toBe('');
    expect(stripInlineServerTrigger(':mini')).toBe('');
    expect(stripInlineServerTrigger('帮我去 :mi')).toBe('帮我去 ');
    expect(stripInlineServerTrigger('帮我去 ：香港')).toBe('帮我去 ');
    expect(stripInlineServerTrigger('line1\n:k1-srv')).toBe('line1\n');
    expect(stripInlineServerTrigger(': :mi')).toBe(': ');
    // Non-triggers remain untouched
    expect(stripInlineServerTrigger('foo:bar')).toBe('foo:bar');
    expect(stripInlineServerTrigger('注意：mini')).toBe('注意：mini');
    expect(stripInlineServerTrigger('::(srv-1)-(mini)')).toBe('::(srv-1)-(mini)');
  });
});
