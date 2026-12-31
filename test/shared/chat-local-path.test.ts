import { describe, it, expect } from 'vitest';
import {
  CHAT_WEB_TLDS,
  KNOWN_BARE_FILE_EXTENSIONS,
  chatPathHasFileExtension,
  extractChatFileReferences,
  findChatFileReferencesInText,
  findNonLocalReferenceRanges,
  isBareWebDomain,
  isKnownBareFilename,
  isLikelyDomainPath,
  isValidChatFileReference,
  normalizeChatFileReference,
  resolveDelimitedChatFileReference,
} from '../../shared/chat-local-path.js';

const USER_REPORT_DOMAINS = [
  'speed.cloudflare.com',
  'speedtest.tele2.net',
  'proof.ovh.net',
  'api.ipify.org',
  'ip-api.com',
  'whois.pconline.com.cn',
  'slardar-Cd.feishu.cn',
  'store.steampowered.com',
  'uplb.115.com',
  'gateway.icloud.com',
  'p3-pc-sign.douyinpic.com',
  'weibo.com',
  'p1.img.cctvpic.com',
  'pcauto.com.cn',
];

describe('shared/chat-local-path domain, version, and file filtering', () => {
  it('keeps CHAT_WEB_TLDS disjoint from KNOWN_BARE_FILE_EXTENSIONS', () => {
    const overlap = CHAT_WEB_TLDS.filter((tld) => KNOWN_BARE_FILE_EXTENSIONS.has(tld));
    expect(overlap).toEqual([]);
  });

  it('recognizes all reported domains and common non-top-15 web TLDs as bare web domains', () => {
    for (const domain of [
      ...USER_REPORT_DOMAINS,
      'im.codes',
      'foo.cloud',
      'bar.work',
      'my.store',
      'app.dev',
      'example.gov.cn',
      'bbc.co.uk',
      'github.com/org/repo',
      'speed.cloudflare.com/__down?bytes=1024',
      'example.com:8443/api',
    ]) {
      expect(isBareWebDomain(domain)).toBe(true);
      expect(isLikelyDomainPath(domain)).toBe(true);
      expect(normalizeChatFileReference(domain)).toBeNull();
      expect(chatPathHasFileExtension(domain)).toBe(false);
      expect(isValidChatFileReference(domain)).toBe(false);
    }
  });

  it('rejects versions, IPs, directories, emails, and code globals as downloadable file paths', () => {
    for (const noise of [
      '7.9',
      'CentOS 7.9',
      '3.10.0-1160',
      '5.4.199-200',
      'v1.2.3',
      'Node 24.16',
      '192.168.1.1',
      '127.0.0.1:8080',
      '/opt/mimic/',
      '/var/log/',
      'user@example.com',
      'root@198.51.100.95',
      'console.log',
      'process.env',
      'os.env',
      'foo.bar',
      'e.target',
    ]) {
      expect(isBareWebDomain(noise)).toBe(false);
      expect(isValidChatFileReference(noise)).toBe(false);
    }

    const reportText = [
      '测速与公网探测：speed.cloudflare.com、speedtest.tele2.net、proof.ovh.net、api.ipify.org、ip-api.com、whois.pconline.com.cn',
      '/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn、store.steampowered.com、uplb.115.com、gateway.icloud.com、p3-pc-sign.douyinpic.com、weibo.com、p1.img.cctvpic.com、pcauto.com.cn',
      '系统 / 内核\tCentOS 7.9 / 3.10.0-1160\tCentOS 7.9 定制 / 5.4.199-200（支持 BBR + 高吞吐 NFQUEUE）',
      'console.log process.env foo.bar 192.168.1.1 127.0.0.1:8080 v1.2.3',
    ].join('\n');

    expect(findChatFileReferencesInText(reportText)).toEqual([]);
    expect(extractChatFileReferences(reportText)).toEqual([]);
  });

  it('preserves real local paths, version-like directory segments, and known bare filenames', () => {
    for (const fileRef of [
      'report.pdf',
      'README.md',
      'foo-bar.ts',
      'script.py',
      'main.rs',
      'run.sh',
      '结果.pdf',
      './README.md',
      './dist/report.pdf',
      'src/app.tsx:42:7',
      'v1.0/report.pdf',
      'dir.v2/app.js',
      '/home/dev/Desktop/拼团经济模型v1.0.docx',
      'C:\\Users\\dev\\.imcodes\\uploads\\a.png',
    ]) {
      expect(isBareWebDomain(fileRef)).toBe(false);
      expect(isValidChatFileReference(fileRef)).toBe(true);
    }

    expect(isKnownBareFilename('report.pdf')).toBe(true);
    expect(isKnownBareFilename('script.py')).toBe(true);
    expect(isKnownBareFilename('main.rs')).toBe(true);
    expect(isKnownBareFilename('run.sh')).toBe(true);
    expect(isKnownBareFilename('foo.bar')).toBe(false);
    expect(isKnownBareFilename('console.log')).toBe(false);
    expect(isKnownBareFilename('quarterly report.pdf')).toBe(false);
    expect(isKnownBareFilename('quarterly report.pdf', { allowSpaces: true })).toBe(true);
    expect(isValidChatFileReference('quarterly report.pdf', { allowSpaces: true })).toBe(true);
    expect(isValidChatFileReference('see console.log', { allowSpaces: true })).toBe(false);
    expect(isLikelyDomainPath('v1.0/report.pdf')).toBe(false);
    expect(isLikelyDomainPath('dir.v2/app.js')).toBe(false);
    expect(isLikelyDomainPath('src/foo.ts')).toBe(false);
    expect(isLikelyDomainPath('./domain.photography/report.pdf')).toBe(false);
  });

  it('never leaks remote domains, uncommon-TLD domain paths, HTTP(S) URLs, or UNC shares into read grants while keeping independent real paths intact', () => {
    const remoteSamples = [
      'domain.photography/report.pdf',
      'example.com/report.pdf',
      String.raw`\\host\share\report.pdf`,
      'https://example.com/a/b/report.pdf',
      'http://foo.photography/a.txt',
      'file://server/share/a.pdf',
      '//server/share/a.pdf',
      'ftp://example.com/report.pdf',
      's3://bucket/folder/report.pdf',
      '192.168.1.1:8080/report.pdf',
      '192.168.1.1/report.pdf',
      '[::1]:8080/report.pdf',
      '[2001:db8::1]/report.pdf',
      '[::ffff:192.0.2.1]:8080/report.pdf',
      'localhost:8080/report.pdf',
      '/usr/bin/curl https://example.com/report.pdf',
      'speed.cloudflare.com',
      'slardar-Cd.feishu.cn',
      '`domain.photography/report.pdf`',
      '`\\\\host\\share\\report.pdf`',
      '`ftp://example.com/report.pdf`',
      '`192.168.1.1:8080/report.pdf`',
      '`[::1]:8080/report.pdf`',
      '`[2001:db8::1]/report.pdf`',
      '`[::ffff:192.0.2.1]:8080/report.pdf`',
      '`localhost:8080/report.pdf`',
      '`/usr/bin/curl https://example.com/report.pdf`',
    ];
    for (const sample of remoteSamples) {
      if (!sample.includes('/usr/bin/curl')) {
        expect(normalizeChatFileReference(sample)).toBeNull();
        expect(isValidChatFileReference(sample, { allowSpaces: true })).toBe(false);
      }
      expect(findChatFileReferencesInText(sample)).toEqual([]);
      expect(extractChatFileReferences(sample)).toEqual([]);
    }
    expect(isLikelyDomainPath('domain.photography/report.pdf')).toBe(true);
    expect(isLikelyDomainPath('192.168.1.1:8080/report.pdf')).toBe(true);
    expect(isLikelyDomainPath('[::1]:8080/report.pdf')).toBe(true);
    expect(isLikelyDomainPath('[2001:db8::1]/report.pdf')).toBe(true);
    expect(isLikelyDomainPath('[::ffff:192.0.2.1]:8080/report.pdf')).toBe(true);
    expect(isLikelyDomainPath('localhost:8080/report.pdf')).toBe(true);
    expect(isBareWebDomain('192.168.1.1:8080/report.pdf')).toBe(false);
    expect(isBareWebDomain('[::1]:8080/report.pdf')).toBe(false);
    expect(isBareWebDomain('[::ffff:192.0.2.1]:8080/report.pdf')).toBe(false);
    expect(isBareWebDomain('localhost:8080/report.pdf')).toBe(false);
    expect(isBareWebDomain('domain.photography/report.pdf')).toBe(false);

    const mixedLine = [
      '参见 https://example.com/a.pdf、',
      'ftp://example.com/report.pdf、',
      '192.168.1.1:8080/report.pdf、',
      '[::1]:8080/report.pdf、',
      '[2001:db8::1]/report.pdf、',
      '[::ffff:192.0.2.1]:8080/report.pdf、',
      'localhost:8080/report.pdf、',
      'domain.photography/report.pdf、',
      'example.com/report.pdf、',
      String.raw`\\host\share\report.pdf、`,
      '//server/share/a.pdf、',
      'file://server/share/a.pdf、',
      'speed.cloudflare.com，',
      '前置文件 ./before/ok.ts 与 后置文件 ./real/local.ts',
    ].join('');
    expect(findChatFileReferencesInText(mixedLine).map((m) => m.path)).toEqual([
      './before/ok.ts',
      './real/local.ts',
    ]);
    expect(extractChatFileReferences(mixedLine)).toEqual([
      './before/ok.ts',
      './real/local.ts',
    ]);
    expect(findChatFileReferencesInText('/opt/mimic/ see speed.cloudflare.com report.pdf').map((m) => m.path)).toEqual([
      'report.pdf',
    ]);
    expect(findChatFileReferencesInText('/opt/mimic/ see speed.cloudflare.com')).toEqual([]);
  });

  it('preserves CJK punctuation and duplicate separators inside real local POSIX/Windows/relative paths', () => {
    expect(normalizeChatFileReference('/home/user/报告、总表.pdf')).toBe('/home/user/报告、总表.pdf');
    expect(normalizeChatFileReference(String.raw`C:\Users\dev\Downloads\报告、总表.pdf`)).toBe(
      String.raw`C:\Users\dev\Downloads\报告、总表.pdf`,
    );
    expect(findChatFileReferencesInText('/home/user/报告、总表.pdf').map((m) => m.path)).toEqual([
      '/home/user/报告、总表.pdf',
    ]);
    expect(findChatFileReferencesInText(String.raw`C:\Users\dev\Downloads\报告、总表.pdf`).map((m) => m.path)).toEqual([
      String.raw`C:\Users\dev\Downloads\报告、总表.pdf`,
    ]);
    expect(findChatFileReferencesInText('see ./dir//nested/report.pdf').map((m) => m.path)).toEqual([
      './dir//nested/report.pdf',
    ]);
    expect(findChatFileReferencesInText('see /home/user//nested/report.pdf').map((m) => m.path)).toEqual([
      '/home/user//nested/report.pdf',
    ]);
    expect(findChatFileReferencesInText(String.raw`see C:\Users\dev\\nested\report.pdf`).map((m) => m.path)).toEqual([
      String.raw`C:\Users\dev\\nested\report.pdf`,
    ]);
    expect(findChatFileReferencesInText('see file:///home/user/report.pdf and file://localhost/home/user/b.pdf').map((m) => m.path)).toEqual([
      '/home/user/report.pdf',
      '/home/user/b.pdf',
    ]);
    expect(extractChatFileReferences('/home/user/报告、总表.pdf')).toEqual(['/home/user/报告、总表.pdf']);
    expect(extractChatFileReferences(String.raw`C:\Users\dev\Downloads\报告、总表.pdf`)).toEqual([
      String.raw`C:\Users\dev\Downloads\报告、总表.pdf`,
    ]);
    expect(extractChatFileReferences('请下载 `quarterly report.pdf` 并忽略 `console.log` 和 `foo.bar`')).toEqual([
      'quarterly report.pdf',
    ]);
    expect(findChatFileReferencesInText('/home/user/Copy of example.com/report.pdf').map((m) => m.path)).toEqual([
      '/home/user/Copy of example.com/report.pdf',
    ]);
    expect(extractChatFileReferences('/home/user/Copy of example.com/report.pdf')).toEqual([
      '/home/user/Copy of example.com/report.pdf',
    ]);
    expect(extractChatFileReferences('`/home/user/Copy of example.com/report.pdf`')).toEqual([
      '/home/user/Copy of example.com/report.pdf',
    ]);
    expect(extractChatFileReferences(
      '/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn、store.steampowered.com',
    )).toEqual([]);
    expect(extractChatFileReferences(
      '`/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn`',
    )).toEqual([]);
    expect(extractChatFileReferences(
      '`/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn、store.steampowered.com`',
    )).toEqual([]);
    expect(extractChatFileReferences('`Host：slardar-Cd.feishu.cn/report.pdf`')).toEqual([]);
    expect(extractChatFileReferences('`/opt/mimic/ 伪装白名单 Host：slardar-Cd.feishu.cn/report.pdf`')).toEqual([]);
    expect(resolveDelimitedChatFileReference('/home/user/报告：最终稿.pdf', { allowSpaces: true })).toBe(
      '/home/user/报告：最终稿.pdf',
    );
    expect(extractChatFileReferences('`/home/user/报告：最终稿.pdf`')).toEqual([
      '/home/user/报告：最终稿.pdf',
    ]);
    expect(findChatFileReferencesInText('/tmp/报告：最终版.pdf').map((m) => m.path)).toEqual([
      '/tmp/报告：最终版.pdf',
    ]);
    expect(extractChatFileReferences('`/tmp/报告：最终版.pdf`')).toEqual([
      '/tmp/报告：最终版.pdf',
    ]);
    expect(findChatFileReferencesInText('/opt/app/example.com/config.json').map((m) => m.path)).toEqual([
      '/opt/app/example.com/config.json',
    ]);
    expect(extractChatFileReferences('/opt/app/example.com/config.json')).toEqual([
      '/opt/app/example.com/config.json',
    ]);
    expect(resolveDelimitedChatFileReference('/usr/bin/curl https://example.com/report.pdf', { allowSpaces: true })).toBeNull();
  });

  it('masks agent skill markers so skill:// URIs and source paths never become local file references', () => {
    const line = '$$(remote-host-tools@skill://user_default/remote-host-tools) and $$(docs@team/guide.md) check ./real.ts';
    const ranges = findNonLocalReferenceRanges(line);
    expect(ranges).toEqual([
      [0, '$$(remote-host-tools@skill://user_default/remote-host-tools)'.length],
      [
        '$$(remote-host-tools@skill://user_default/remote-host-tools) and '.length,
        '$$(remote-host-tools@skill://user_default/remote-host-tools) and $$(docs@team/guide.md)'.length,
      ],
    ]);
    expect(findChatFileReferencesInText(line).map((m) => m.path)).toEqual(['./real.ts']);
    expect(extractChatFileReferences(line)).toEqual(['./real.ts']);
    expect(resolveDelimitedChatFileReference('$$(docs@team/guide.md)')).toBeNull();
  });

  it('never merges dates, CJK date suffixes, or slash commands with a following local file path', () => {
    expect(
      findChatFileReferencesInText('把各平台收益合并到最新（平台出账截止 12/29，12/30） /tmp/a.txt').map((m) => m.path),
    ).toEqual(['/tmp/a.txt']);
    expect(
      findChatFileReferencesInText('00（已剔12/30预付 7,142） /var/log/app.log').map((m) => m.path),
    ).toEqual(['/var/log/app.log']);
    expect(
      findChatFileReferencesInText(' /stop /tmp/a.txt').map((m) => m.path),
    ).toEqual(['/tmp/a.txt']);
    expect(
      findChatFileReferencesInText(' /12/30.00 /tmp/a.txt').map((m) => m.path),
    ).toEqual(['/tmp/a.txt']);
    expect(
      findChatFileReferencesInText(' /stop 文件：/tmp/a.txt').map((m) => m.path),
    ).toEqual(['/tmp/a.txt']);
    expect(
      findChatFileReferencesInText(' /30预付，文件：/tmp/a.txt').map((m) => m.path),
    ).toEqual(['/tmp/a.txt']);
    expect(
      findChatFileReferencesInText('（/home/k1/app/a.ts）').map((m) => m.path),
    ).toEqual(['/home/k1/app/a.ts']);
    expect(extractChatFileReferences(' /stop /tmp/a.txt')).toEqual(['/tmp/a.txt']);
    expect(extractChatFileReferences(' /stop 文件：/tmp/a.txt')).toEqual(['/tmp/a.txt']);
    // Surrogate-pair inputs with rejected numeric extensions must terminate cleanly without looping.
    expect(findChatFileReferencesInText('𠮷/30.00')).toEqual([]);
    expect(findChatFileReferencesInText('𠮷.00')).toEqual([]);
    expect(findChatFileReferencesInText('𠮷/30.00 /tmp/a.txt').map((m) => m.path)).toEqual(['/tmp/a.txt']);
    expect(findChatFileReferencesInText('𠮷.00 /tmp/a.txt').map((m) => m.path)).toEqual(['/tmp/a.txt']);
    // Directory names ending with closing parens/brackets must remain intact as full paths.
    for (const fullPath of [
      '/home/user/Docs (old)/report.pdf',
      '/tmp/备份（旧）/报告.pdf',
      '/tmp/Build[1]/main.ts',
    ]) {
      expect(findChatFileReferencesInText(fullPath).map((m) => m.path), fullPath).toEqual([fullPath]);
      expect(extractChatFileReferences(fullPath), `extract:${fullPath}`).toEqual([fullPath]);
    }
  });
});
