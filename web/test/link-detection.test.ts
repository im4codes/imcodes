import { describe, it, expect } from 'vitest';
import { splitTextByHttpUrls } from '../src/link-detection.js';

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
