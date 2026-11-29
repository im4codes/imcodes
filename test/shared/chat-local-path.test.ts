import { describe, it, expect } from 'vitest';
import {
  CHAT_WEB_TLDS,
  KNOWN_BARE_FILE_EXTENSIONS,
  chatPathHasFileExtension,
  extractChatFileReferences,
  findChatFileReferencesInText,
  isBareWebDomain,
  isKnownBareFilename,
  isLikelyDomainPath,
  isValidChatFileReference,
  normalizeChatFileReference,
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
      '/home/big/Desktop/拼团经济模型v1.0.docx',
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
    expect(isLikelyDomainPath('v1.0/report.pdf')).toBe(false);
    expect(isLikelyDomainPath('dir.v2/app.js')).toBe(false);
    expect(isLikelyDomainPath('src/foo.ts')).toBe(false);
  });
});
