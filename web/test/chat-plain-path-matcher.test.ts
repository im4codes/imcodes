import { describe, expect, it } from 'vitest';
import {
  extractTaggedAttachmentSpans,
  findPlainTextPathMatches,
  isCompactBadgePath,
  isTaggedLocalAttachmentPath,
  isValidPlainTextPathCandidate,
} from '../src/util/chat-plain-path-matcher.js';
import { findChatFileReferencesInText } from '../../shared/chat-local-path.js';

describe('chat-plain-path-matcher', () => {
  it('rejects screenshot dates, ratios, Chinese slash phrases, bare slash commands, and prose slash pairs', () => {
    const negatives = [
      '把各平台收益合并到最新（平台出账截止 12/29，12/30）',
      '00（已剔12/30预付 7,142）',
      ',224.00',
      '2026/12/30',
      '12/30/2026',
      '3/5',
      '100/200',
      '今天/明天',
      '收/支',
      '开/关',
      '12/30.00',
      ' /29',
      ' /30',
      ' /30预付',
      '（/30）',
      ' /2026',
      ' /stop',
      ' /compact',
      '/12/30',
      '/2026/12/30',
      ' /12/30.00',
      ' /12/30.',
      ' /12/30预付',
      '/2026/12/30日',
      '/2026/12/30.00',
      '/30/',
      '/30预付/',
      'HTTP/2',
      'TCP/IP',
      'A/B',
      'Yes/No',
      'On/Off',
      'v1.2/30',
      '中文/英文',
      'foo./bar',
    ];
    for (const sample of negatives) {
      expect(findPlainTextPathMatches(sample), sample).toEqual([]);
      expect(findChatFileReferencesInText(sample), `shared:${sample}`).toEqual([]);
    }
  });

  it('matches genuine POSIX, relative, Chinese-named, home/dot-relative, and Windows paths with proper boundaries', () => {
    const positives: Array<{ text: string; expected: string[] }> = [
      { text: '/home/k1/project', expected: ['/home/k1/project'] },
      { text: '/var/log/app.log', expected: ['/var/log/app.log'] },
      { text: '/var/log/2026', expected: ['/var/log/2026'] },
      { text: '/tmp/30.txt', expected: ['/tmp/30.txt'] },
      { text: '/tmp', expected: ['/tmp'] },
      { text: '/etc /var /opt /usr /Users', expected: ['/etc', '/var', '/opt', '/usr', '/Users'] },
      { text: '/README.md', expected: ['/README.md'] },
      { text: '文件：/tmp/a.txt', expected: ['/tmp/a.txt'] },
      { text: '（/home/k1/app）', expected: ['/home/k1/app'] },
      { text: 'path=/var/log/app.log', expected: ['/var/log/app.log'] },
      { text: '"/etc/hosts"', expected: ['/etc/hosts'] },
      { text: './local/ok.ts', expected: ['./local/ok.ts'] },
      { text: '../src/index.ts', expected: ['../src/index.ts'] },
      { text: '~/codes/app', expected: ['~/codes/app'] },
      { text: 'src/main.ts', expected: ['src/main.ts'] },
      { text: 'ppt/qisi_antidrug/广西缉毒AI嗅觉方案_政企4K.pptx', expected: ['ppt/qisi_antidrug/广西缉毒AI嗅觉方案_政企4K.pptx'] },
      { text: 'C:\\Users\\admin\\screenshot.png', expected: ['C:\\Users\\admin\\screenshot.png'] },
      { text: 'C:\\Users\\foo\\bar', expected: ['C:\\Users\\foo\\bar'] },
      { text: '文件：C:\\Users\\admin\\a.png', expected: ['C:\\Users\\admin\\a.png'] },
      { text: '截止 12/29，12/30，看 /tmp/report.txt 和 src/app.ts', expected: ['/tmp/report.txt', 'src/app.ts'] },
    ];
    for (const { text, expected } of positives) {
      expect(findPlainTextPathMatches(text).map((m) => m.path), text).toEqual(expected);
    }
  });

  it('keeps #N:(path) tagged attachment scanning intact including spaces and parentheses', () => {
    const text = '已剔12/30预付 见 #1:(/abs/path/Report (Final).png) 与 #2:(docs/notes v2.pdf)';
    const spans = extractTaggedAttachmentSpans(text, []);
    expect(spans).toEqual([
      {
        tagStart: text.indexOf('#1:('),
        tagEnd: text.indexOf('.png)') + '.png)'.length,
        badgePrefix: '#1',
        path: '/abs/path/Report (Final).png',
      },
      {
        tagStart: text.indexOf('#2:('),
        tagEnd: text.length,
        badgePrefix: '#2',
        path: 'docs/notes v2.pdf',
      },
    ]);
    expect(isTaggedLocalAttachmentPath('/abs/path/Report (Final).png')).toBe(true);
    expect(isTaggedLocalAttachmentPath('https://example.com/a.png')).toBe(false);
    expect(isCompactBadgePath('/tmp/a.txt', false)).toBe(true);
    expect(isCompactBadgePath('docs/a.md', true)).toBe(true);
    expect(isCompactBadgePath('docs/a.md', false)).toBe(false);
    expect(isValidPlainTextPathCandidate('/tmp')).toBe(true);
    expect(isValidPlainTextPathCandidate('/29')).toBe(false);
    expect(isValidPlainTextPathCandidate('/30预付')).toBe(false);
    expect(isValidPlainTextPathCandidate('/stop')).toBe(false);
  });

  it('handles 10k+ repeated pathological inputs in linear time (<250ms)', () => {
    const inputs = [
      '~a'.repeat(5_000),
      '12/30 '.repeat(3_000),
      '/'.repeat(12_000),
      `/12${'/'.repeat(40_000)}30`,
      `src${'/'.repeat(20_000)}app`,
      'a.'.repeat(6_000),
      'a/'.repeat(6_000),
    ];
    const start = performance.now();
    for (const sample of inputs) {
      findPlainTextPathMatches(sample);
    }
    expect(performance.now() - start).toBeLessThan(250);
  });
});
