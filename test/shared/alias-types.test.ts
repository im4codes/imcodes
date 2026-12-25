import { describe, it, expect } from 'vitest';
import {
  ALIAS_NAME_MAX,
  ALIAS_VALUE_MAX,
  ALIAS_REASONS,
  ALIAS_DESCRIPTION_MAX,
  ALIAS_MARKER_PREFIX,
  buildAliasMarker,
  buildAliasLegendLine,
  normalizeAliasValueForStorage,
  parseAliasMarkers,
  parseAliasReferenceTag,
  scanAliasReferenceAt,
  splitTextByAliasReferences,
  validateAliasDescription,
  validateAliasName,
  validateAliasValue,
} from '../../shared/alias-types.js';

const NUL = String.fromCharCode(0);
const ZWSP = String.fromCharCode(0x200b);

describe('alias name validation', () => {
  it('accepts CJK and the allowlist chars', () => {
    expect(validateAliasName('win服务器')).toBeNull();
    expect(validateAliasName('deploy-prod.v2_x')).toBeNull();
  });

  it('rejects whitespace, delimiter and URL-dangerous chars', () => {
    for (const bad of ['', 'a b', 'a:b', 'a/b', 'a%b', 'a#b', 'a;b', 'a(b', 'a)b']) {
      expect(validateAliasName(bad)).toBe(ALIAS_REASONS.INVALID_NAME);
    }
  });

  it('rejects zero-width and control characters', () => {
    expect(validateAliasName(`pr${ZWSP}od`)).toBe(ALIAS_REASONS.INVALID_NAME);
    expect(validateAliasName(`a${String.fromCharCode(1)}b`)).toBe(ALIAS_REASONS.INVALID_NAME);
  });

  it('enforces the code-point length cap', () => {
    expect(validateAliasName('a'.repeat(ALIAS_NAME_MAX))).toBeNull();
    expect(validateAliasName('a'.repeat(ALIAS_NAME_MAX + 1))).toBe(ALIAS_REASONS.INVALID_NAME);
  });
});

describe('alias value validation', () => {
  it('accepts spaces and newlines (user exact text)', () => {
    expect(validateAliasValue('ssh root@xxx -p2222')).toBeNull();
    expect(validateAliasValue('line1\nline2')).toBeNull();
  });

  it('rejects empty, NUL and oversize', () => {
    expect(validateAliasValue('')).toBe(ALIAS_REASONS.VALUE_INVALID);
    expect(validateAliasValue(`a${NUL}b`)).toBe(ALIAS_REASONS.VALUE_INVALID);
    expect(validateAliasValue('x'.repeat(ALIAS_VALUE_MAX))).toBeNull();
    expect(validateAliasValue('x'.repeat(ALIAS_VALUE_MAX + 1))).toBe(ALIAS_REASONS.VALUE_INVALID);
  });

  it('normalizes CRLF/CR to LF for storage', () => {
    expect(normalizeAliasValueForStorage('a\r\nb\rc')).toBe('a\nb\nc');
  });
});

describe('alias description validation', () => {
  it('is optional and length-bounded', () => {
    expect(validateAliasDescription(undefined)).toBeNull();
    expect(validateAliasDescription('x'.repeat(ALIAS_DESCRIPTION_MAX))).toBeNull();
    expect(validateAliasDescription('x'.repeat(ALIAS_DESCRIPTION_MAX + 1))).toBe(ALIAS_REASONS.DESCRIPTION_INVALID);
  });
});

describe('marker parsing', () => {
  it('extracts valid names in first-occurrence order, deduped', () => {
    expect(parseAliasMarkers('go ;;(b) then ;;(a) then ;;(b)')).toEqual(['b', 'a']);
  });

  it('resolves a CJK marker', () => {
    expect(parseAliasMarkers('login ;;(win服务器)')).toEqual(['win服务器']);
  });

  it('leaves invalid markers literal (returns no names)', () => {
    for (const bad of [';;()', 'x ;;(has space) y', 'x ;;(a:b) y', ';;(unclosed', ';;(na(me)']) {
      expect(parseAliasMarkers(bad)).toEqual([]);
    }
  });
});

describe('marker + legend builders', () => {
  it('builds a marker', () => {
    expect(buildAliasMarker('x')).toBe(';;(x)');
  });
  it('single-lines the legend value', () => {
    expect(buildAliasLegendLine('x', 'a\nb\tc')).toBe(';;(x): a b c');
  });
});

describe('alias linear scanner', () => {
  it('exports the canonical prefix and parses exact alias tags', () => {
    expect(ALIAS_MARKER_PREFIX).toBe(';;(');
    expect(parseAliasReferenceTag(';;(prod_key)')).toEqual({ name: 'prod_key', raw: ';;(prod_key)' });
    expect(parseAliasReferenceTag('  ;;(win服务器)  ')).toEqual({ name: 'win服务器', raw: ';;(win服务器)' });
    // NFD decomposed "e\u0301" normalizes to NFC "é".
    expect(parseAliasReferenceTag(';;(cle\u0301)')).toEqual({ name: 'clé', raw: ';;(cle\u0301)' });
    for (const bad of [
      '',
      ';;()',
      ';;(has space)',
      ';;(a:b)',
      ';;(a(b))',
      ';;(unclosed',
      `;;(${'a'.repeat(ALIAS_NAME_MAX + 1)})`,
      ';;(ok) extra',
      'prefix ;;(ok)',
    ]) {
      expect(parseAliasReferenceTag(bad)).toBeNull();
    }
  });

  it('splits adjacent and mixed alias references with exact offsets and recovers after malformed openers', () => {
    const input = 'a ;;(k1);;(k2) bad ;;(x;;(ok) ;;() ;;(a b) ;;(a:b) ;;(a(b)) ;;(unclosed';
    const segs = splitTextByAliasReferences(input);
    const aliases = segs.filter((s) => s.type === 'alias');
    expect(aliases.map((s) => ({ name: s.name, value: s.value, start: s.start, end: s.end }))).toEqual([
      { name: 'k1', value: ';;(k1)', start: 2, end: 8 },
      { name: 'k2', value: ';;(k2)', start: 8, end: 14 },
      { name: 'ok', value: ';;(ok)', start: 23, end: 29 },
    ]);
    expect(segs.map((s) => s.value).join('')).toBe(input);
  });

  it('stays linear on adversarial repeated openers and oversized bodies', () => {
    const repeated = ';;('.repeat(5_000) + ';;(end)';
    const res = splitTextByAliasReferences(repeated);
    expect(res.filter((s) => s.type === 'alias').map((s) => s.name)).toEqual(['end']);
    expect(res.map((s) => s.value).join('')).toBe(repeated);

    const oversized = `;;(${'a'.repeat(500)}) ;;(ok)`;
    expect(scanAliasReferenceAt(oversized, 0).matched).toBe(false);
    expect(splitTextByAliasReferences(oversized).filter((s) => s.type === 'alias').map((s) => s.name)).toEqual(['ok']);
  });
});
