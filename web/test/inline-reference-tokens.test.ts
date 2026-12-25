import { describe, expect, it } from 'vitest';
import {
  findInlineReferenceTokenAtOffset,
  mayContainInlineReferenceToken,
  splitInlineReferenceTokens,
} from '../src/util/inline-reference-tokens.js';

describe('inline-reference-tokens unified scanner', () => {
  it('fast-paths plain text without any reference prefix', () => {
    expect(mayContainInlineReferenceToken('hello world')).toBe(false);
    expect(splitInlineReferenceTokens('hello world')).toEqual([
      { type: 'text', raw: 'hello world', start: 0, end: 11 },
    ]);
    expect(findInlineReferenceTokenAtOffset('hello world', 5, 'inside')).toBeNull();
    expect(splitInlineReferenceTokens('')).toEqual([]);
  });

  it('splits all 5 reference families adjacent with zero spaces and contiguous offsets', () => {
    const doc = '[CloudDoc: a.md | id=cdoc_1]';
    const alias = ';;(my_key)';
    const srv = '::(srv1)-(k1)';
    const skill = '$$(skill1@team/repo)';
    const node = '^^(1234567890)-(m3)';
    const text = `${doc}${alias}${srv}${skill}${node}`;

    const segments = splitInlineReferenceTokens(text);
    expect(segments.map((s) => s.type === 'token' ? s.kind : 'text')).toEqual([
      'cloud_doc',
      'alias',
      'server_ref',
      'skill',
      'remote_desktop',
    ]);
    expect(segments).toEqual([
      { type: 'token', kind: 'cloud_doc', raw: doc, label: 'a.md', id: 'cdoc_1', start: 0, end: doc.length },
      { type: 'token', kind: 'alias', raw: alias, label: 'my_key', start: doc.length, end: doc.length + alias.length },
      {
        type: 'token',
        kind: 'server_ref',
        raw: srv,
        label: 'k1',
        id: 'srv1',
        start: doc.length + alias.length,
        end: doc.length + alias.length + srv.length,
      },
      {
        type: 'token',
        kind: 'skill',
        raw: skill,
        label: 'skill1',
        source: 'team/repo',
        start: doc.length + alias.length + srv.length,
        end: doc.length + alias.length + srv.length + skill.length,
      },
      {
        type: 'token',
        kind: 'remote_desktop',
        raw: node,
        label: 'm3',
        id: '1234567890',
        start: doc.length + alias.length + srv.length + skill.length,
        end: text.length,
      },
    ]);

    // Exact contiguous reconstruction.
    expect(segments.map((s) => s.raw).join('')).toBe(text);
    for (let i = 1; i < segments.length; i += 1) {
      expect(segments[i]!.start).toBe(segments[i - 1]!.end);
    }
  });

  it('finds tokens cleanly for backward, forward, and inside offset queries', () => {
    const text = 'go ;;(prod) ok';
    // token `;;(prod)` occupies [3, 11)
    expect(findInlineReferenceTokenAtOffset(text, 11, 'backward')?.raw).toBe(';;(prod)');
    expect(findInlineReferenceTokenAtOffset(text, 11, 'forward')).toBeNull();
    expect(findInlineReferenceTokenAtOffset(text, 11, 'inside')).toBeNull();

    expect(findInlineReferenceTokenAtOffset(text, 3, 'forward')?.raw).toBe(';;(prod)');
    expect(findInlineReferenceTokenAtOffset(text, 3, 'backward')).toBeNull();
    expect(findInlineReferenceTokenAtOffset(text, 3, 'inside')).toBeNull();

    expect(findInlineReferenceTokenAtOffset(text, 6, 'inside')?.raw).toBe(';;(prod)');
    expect(findInlineReferenceTokenAtOffset(text, 6, 'backward')?.raw).toBe(';;(prod)');
    expect(findInlineReferenceTokenAtOffset(text, 6, 'forward')?.raw).toBe(';;(prod)');

    // Out-of-bounds offsets return null.
    expect(findInlineReferenceTokenAtOffset(text, -1, 'inside')).toBeNull();
    expect(findInlineReferenceTokenAtOffset(text, text.length + 1, 'backward')).toBeNull();
    expect(findInlineReferenceTokenAtOffset(text, Number.NaN, 'forward')).toBeNull();
  });

  it('keeps malformed markers as merged plain text and handles RemoteDesktop citations', () => {
    const text = 'bad ;;() ;;(a b) ;;(a:b) ;;(a(b)) ;;(open [RemoteDesktop: Mac | id=6000000001] end';
    const segs = splitInlineReferenceTokens(text);
    expect(segs.filter((s) => s.type === 'token')).toEqual([
      {
        type: 'token',
        kind: 'remote_desktop',
        raw: '[RemoteDesktop: Mac | id=6000000001]',
        label: 'Mac',
        id: '6000000001',
        start: 42,
        end: 78,
      },
    ]);
    expect(segs.map((s) => s.raw).join('')).toBe(text);
    expect(segs[0]).toEqual({
      type: 'text',
      raw: 'bad ;;() ;;(a b) ;;(a:b) ;;(a(b)) ;;(open ',
      start: 0,
      end: 42,
    });
  });

  it('handles unclosed [CloudDoc: with 4000 spaces in linear time and preserves trailing valid tokens', () => {
    const unclosedOnly = `[CloudDoc:${' '.repeat(4000)} tail`;
    const t0 = performance.now();
    expect(splitInlineReferenceTokens(unclosedOnly)).toEqual([
      { type: 'text', raw: unclosedOnly, start: 0, end: unclosedOnly.length },
    ]);
    expect(performance.now() - t0).toBeLessThan(200);

    const valid = '[CloudDoc: ok.md | id=cdoc_ok1]';
    const prefix = `[CloudDoc: x${' '.repeat(4000)} `;
    const text = `${prefix}${valid}`;

    const startedAt = performance.now();
    const segs = splitInlineReferenceTokens(text);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(200);
    expect(segs).toEqual([
      { type: 'text', raw: prefix, start: 0, end: prefix.length },
      {
        type: 'token',
        kind: 'cloud_doc',
        raw: valid,
        label: 'ok.md',
        id: 'cdoc_ok1',
        start: prefix.length,
        end: text.length,
      },
    ]);
    expect(findInlineReferenceTokenAtOffset(text, text.length, 'backward')?.raw).toBe(valid);
    expect(findInlineReferenceTokenAtOffset(text, 100, 'inside')).toBeNull();

    // Unclosed outer prefix followed by a valid CloudDoc with long leading whitespace
    const paddedValid = `[CloudDoc:${' '.repeat(1200)}ok.md | id=cdoc_pad1200]`;
    const withOuter = `[CloudDoc: x ${paddedValid}`;
    const paddedStart = performance.now();
    const paddedSegs = splitInlineReferenceTokens(withOuter);
    expect(performance.now() - paddedStart).toBeLessThan(200);
    expect(paddedSegs).toEqual([
      { type: 'text', raw: '[CloudDoc: x ', start: 0, end: '[CloudDoc: x '.length },
      {
        type: 'token',
        kind: 'cloud_doc',
        raw: paddedValid,
        label: 'ok.md',
        id: 'cdoc_pad1200',
        start: '[CloudDoc: x '.length,
        end: withOuter.length,
      },
    ]);
    expect(findInlineReferenceTokenAtOffset(withOuter, withOuter.length, 'backward')?.raw).toBe(paddedValid);
  });
});
