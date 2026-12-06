import { describe, expect, it } from 'vitest';
import {
  countRemarkCodepoints,
  normalizeServerRemarkInput,
  sanitizeServerRemarkForRead,
  SERVER_REMARK_ERROR,
  SERVER_REMARK_MAX_CHARS,
} from '../../shared/server-remark.js';

describe('server-remark', () => {
  it('allows up to 20 Unicode codepoints across ASCII, CJK, NFD-NFC, and astral emoji', () => {
    expect(SERVER_REMARK_MAX_CHARS).toBe(20);

    const ascii20 = '12345678901234567890';
    expect(normalizeServerRemarkInput(ascii20)).toEqual({ ok: true, remark: ascii20 });

    const cjk20 = '测试生产主节点北京可用区零一二三四五六七';
    expect(countRemarkCodepoints(cjk20)).toBe(20);
    expect(normalizeServerRemarkInput(cjk20)).toEqual({ ok: true, remark: cjk20 });

    const emoji20 = '🚀'.repeat(20);
    expect(emoji20.length).toBe(40);
    expect(countRemarkCodepoints(emoji20)).toBe(20);
    expect(normalizeServerRemarkInput(emoji20)).toEqual({ ok: true, remark: emoji20 });

    const nfd20 = 'e\u0301'.repeat(20);
    const nfc20 = 'é'.repeat(20);
    expect(normalizeServerRemarkInput(nfd20)).toEqual({ ok: true, remark: nfc20 });
  });

  it('rejects > 20 Unicode codepoints', () => {
    expect(normalizeServerRemarkInput('123456789012345678901')).toEqual({
      ok: false,
      error: SERVER_REMARK_ERROR,
    });
    expect(normalizeServerRemarkInput('一二三四五六七八九十一二三四五六七八九十一')).toEqual({
      ok: false,
      error: SERVER_REMARK_ERROR,
    });
    expect(normalizeServerRemarkInput('🚀'.repeat(21))).toEqual({
      ok: false,
      error: SERVER_REMARK_ERROR,
    });
  });

  it('trims outer whitespace, collapses line breaks and tabs to single space, and clears empty strings', () => {
    expect(normalizeServerRemarkInput(null)).toEqual({ ok: true, remark: null });
    expect(normalizeServerRemarkInput('')).toEqual({ ok: true, remark: null });
    expect(normalizeServerRemarkInput('   \n\t  ')).toEqual({ ok: true, remark: null });
    expect(normalizeServerRemarkInput('  GPU\r\n\tnode   01  ')).toEqual({
      ok: true,
      remark: 'GPU node 01',
    });
  });

  it('rejects control/bidi chars and non-string values', () => {
    expect(normalizeServerRemarkInput('bad\u0000remark')).toEqual({ ok: false, error: SERVER_REMARK_ERROR });
    expect(normalizeServerRemarkInput('bad\u202Eremark')).toEqual({ ok: false, error: SERVER_REMARK_ERROR });
    expect(normalizeServerRemarkInput(123)).toEqual({ ok: false, error: SERVER_REMARK_ERROR });
    expect(normalizeServerRemarkInput(undefined)).toEqual({ ok: false, error: SERVER_REMARK_ERROR });
    expect(normalizeServerRemarkInput({})).toEqual({ ok: false, error: SERVER_REMARK_ERROR });
  });

  it('sanitizes read values defensively without throwing', () => {
    expect(sanitizeServerRemarkForRead('  Build\nbox  ')).toBe('Build box');
    expect(sanitizeServerRemarkForRead('   ')).toBeNull();
    expect(sanitizeServerRemarkForRead('123456789012345678901')).toBeNull();
    expect(sanitizeServerRemarkForRead(null)).toBeNull();
  });
});
