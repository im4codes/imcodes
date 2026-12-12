import { describe, it, expect } from 'vitest';
import {
  sanitizePublicImageSrc,
  sanitizePublicLinkHref,
  sanitizeSafeRasterDataImageUrl,
  splitTextByHttpUrls,
} from '../src/link-detection.js';

describe('web/src/link-detection splitTextByHttpUrls', () => {
  it('converts bare web domains into clickable https links while trimming trailing CJK punctuation', () => {
    const input = '测速：speed.cloudflare.com、whois.pconline.com.cn、slardar-Cd.feishu.cn、im.codes，还有 foo.cloud/status。';
    const urls = splitTextByHttpUrls(input).filter((c) => c.type === 'url');
    expect(urls.map((u) => ({ value: u.value, href: u.href }))).toEqual([
      { value: 'speed.cloudflare.com', href: 'https://speed.cloudflare.com' },
      { value: 'whois.pconline.com.cn', href: 'https://whois.pconline.com.cn' },
      { value: 'slardar-Cd.feishu.cn', href: 'https://slardar-Cd.feishu.cn' },
      { value: 'im.codes', href: 'https://im.codes' },
      { value: 'foo.cloud/status', href: 'https://foo.cloud/status' },
    ]);
  });

  it('keeps explicit HTTP(S) URLs intact and does not match emails, local paths, files, or versions', () => {
    const input = [
      'https://example.com/a/b',
      'user@example.com',
      'root@198.51.100.95',
      './foo.com/bar.ts',
      '/home/ai/example.com/file.txt',
      'README.md',
      'report.pdf',
      'foo-bar.ts',
      'script.py',
      'main.rs',
      'run.sh',
      'CentOS 7.9',
      '3.10.0-1160',
      '192.168.1.1',
    ].join(' ');
    const urls = splitTextByHttpUrls(input).filter((c) => c.type === 'url');
    expect(urls.map((u) => ({ value: u.value, href: u.href }))).toEqual([
      { value: 'https://example.com/a/b', href: 'https://example.com/a/b' },
    ]);
  });
});

describe('web/src/link-detection sanitizePublicImageSrc & sanitizePublicLinkHref', () => {
  it('allows https/http, mailto (links only), safe raster data URLs, and normalizes valid protocol-relative URLs to https://', () => {
    expect(sanitizePublicImageSrc('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(sanitizePublicImageSrc('http://example.com/a.png')).toBe('http://example.com/a.png');
    expect(sanitizePublicImageSrc('//cdn.example.com/logo.png')).toBe('https://cdn.example.com/logo.png');
    expect(sanitizePublicImageSrc('data:image/png;base64,cG5n')).toBe('data:image/png;base64,cG5n');
    expect(sanitizePublicImageSrc('data:image/tiff;base64,SUkqAA==')).toBe('data:image/tiff;base64,SUkqAA==');
    expect(sanitizePublicImageSrc('mailto:sec@im.codes')).toBeNull();

    expect(sanitizePublicLinkHref('https://example.com/a')).toBe('https://example.com/a');
    expect(sanitizePublicLinkHref('http://example.com/a')).toBe('http://example.com/a');
    expect(sanitizePublicLinkHref('mailto:sec@im.codes')).toBe('mailto:sec@im.codes');
    expect(sanitizePublicLinkHref('//cdn.example.com/docs?v=1#top')).toBe('https://cdn.example.com/docs?v=1#top');
    expect(sanitizePublicLinkHref('data:image/png;base64,cG5n')).toBeNull();
  });

  it('rejects unsafe schemes, svg/non-raster data URLs, triple-slash/dot/backslash protocol-relative refs, and control characters', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/svg+xml;utf8,<svg/>',
      'data:image/png,raw',
      'data:image/png;charset=utf-8,AA==',
      'data:image/unknown;base64,AA==',
      'data:text/html;base64,PHNjcmlwdD4=',
      '///etc/passwd',
      '//',
      '//.',
      '//..',
      '//?x=1',
      '//#frag',
      '//\\evil.example/a.png',
      '/api/auth/me',
    ]) {
      expect(sanitizePublicImageSrc(bad), `image:${bad}`).toBeNull();
      expect(sanitizePublicLinkHref(bad), `link:${bad}`).toBeNull();
    }
  });

  it('validates raster data URLs strictly via sanitizeSafeRasterDataImageUrl', () => {
    expect(sanitizeSafeRasterDataImageUrl('  data:image/webp;base64,UklGRg==  ')).toBe('data:image/webp;base64,UklGRg==');
    expect(sanitizeSafeRasterDataImageUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();
    expect(sanitizeSafeRasterDataImageUrl('https://example.com/a.png')).toBeNull();
  });
});
