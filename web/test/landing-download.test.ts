import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

const LANDING_DIR = resolve(__dirname, '../../landing');
const LANDING_HTML_PATH = resolve(LANDING_DIR, 'index.html');
const landingHtml = readFileSync(LANDING_HTML_PATH, 'utf8');

interface MockNavOptions {
  userAgent: string;
  platform?: string;
  language?: string;
  maxTouchPoints?: number;
  userAgentData?: {
    platform?: string;
    getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
  };
}

function bootLanding(nav: MockNavOptions) {
  const dom = new JSDOM(landingHtml, {
    url: 'https://im.codes/',
    runScripts: 'dangerously',
    beforeParse(win) {
      Object.defineProperty(win.navigator, 'userAgent', {
        value: nav.userAgent,
        configurable: true,
      });
      if (nav.platform !== undefined) {
        Object.defineProperty(win.navigator, 'platform', {
          value: nav.platform,
          configurable: true,
        });
      }
      Object.defineProperty(win.navigator, 'language', {
        value: nav.language ?? 'en-US',
        configurable: true,
      });
      Object.defineProperty(win.navigator, 'maxTouchPoints', {
        value: nav.maxTouchPoints ?? 0,
        configurable: true,
      });
      if (nav.userAgentData !== undefined) {
        Object.defineProperty(win.navigator, 'userAgentData', {
          value: nav.userAgentData,
          configurable: true,
        });
      }
    },
  });
  return dom;
}

describe('landing/index.html Liquid Glass UI, IM.codes pain-point narrative & desktop-first downloads', () => {
  it('uses Apple Liquid Glass tokens, capsule CTAs, mobile 375px safety, and restores IM.codes AI Agent IM Hero', () => {
    expect(landingHtml).toContain('--nd-bg: #080b10;');
    expect(landingHtml).toContain('--nd-glass:');
    expect(landingHtml).toContain('--nd-glass-strong:');
    expect(landingHtml).toContain('--nd-glass-edge:');
    expect(landingHtml).toContain('background: #dce2e8;');
    expect(landingHtml).toContain('border-radius: 999px;');
    expect(landingHtml).toContain('overflow-x: clip;');
    expect(landingHtml).toContain('color-scheme: dark;');
    expect(landingHtml).toContain('scrollbar-width: thin;');
    expect(landingHtml).toContain('scrollbar-color: rgba(148, 163, 184, 0.28) transparent;');
    expect(landingHtml).toMatch(/@media\s*\(max-width:\s*768px\),\s*\(pointer:\s*coarse\)[\s\S]*scrollbar-width:\s*none[\s\S]*display:\s*none;\s*width:\s*0;\s*height:\s*0;/);
    expect(landingHtml).toMatch(/@media\s*\(max-width:\s*640px\)[\s\S]*grid-template-columns:\s*1fr/);

    // Zero third-party remote-desktop competitor names leaked
    const forbiddenNames = [
      'anydesk',
      'teamviewer',
      'todesk',
      'sunlogin',
      'oray',
      'rustdesk',
      'parsec',
      'splashtop',
    ];
    const lowerHtml = landingHtml.toLowerCase();
    for (const name of forbiddenNames) {
      expect(lowerHtml).not.toContain(name);
    }

    // Windows is no longer experimental & retired OpenSpec Auto Deliver is not promoted (all 7 languages)
    expect(landingHtml).not.toMatch(/experimental|试验性|試驗性|实验性|實驗性|実験的|실험적|экспериментал/i);
    expect(landingHtml).not.toMatch(/openspec|auto[\s-]?deliver/i);
    // Removed runtimes, multiplexer/pseudo-terminal clauses & retired slogan stay zero across all 7 languages
    expect(landingHtml).not.toMatch(/openclaw|tmux|conpty|effortless|claude-code-cli-sdk|multiplex|复用器|多工器|マルチプレクサ|멀티플렉서|мультиплексор|pseudo[- ]?terminal|伪终端|偽終端|疑似端末|가상\s*터미널|seudoterminal|псевдотерминал/i);
    // Pain 1 drops unfamiliar unread-badge / idle-flash jargon & Pain 5 centers phone-first computer-free control
    expect(landingHtml).not.toMatch(/未读红点|未讀紅點|unread badges|idle flash|未读角标|未讀角標|空闲闪烁|空閒閃爍|未読バッジ|アイドル点滅|미읽음 배지|읽지 않은 배지|유휴 깜빡임/i);

    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
    });
    const doc = dom.window.document;

    // Hero leads with IM.codes official AI Agent IM couplet and imcodes0.png showcase
    const heroText = doc.querySelector('.hero')?.textContent ?? '';
    expect(heroText).toContain('Stop chatting with one AI. Command an AI Force.');
    expect(heroText).toContain('One workbench — every model, every machine, under your command.');
    expect(heroText).toContain('IM.codes');
    expect(heroText).toContain('SDK-native');
    expect(heroText).toContain('AIDesk');
    expect(heroText).toContain('AIDesk.to');
    expect(heroText).toContain('4K');
    expect(heroText).not.toMatch(/BSL/i);
    expect(doc.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('dark');
    const metaDesc = doc.querySelector('meta[name="description"]')?.getAttribute('content') ?? '';
    expect(metaDesc).not.toMatch(/BSL/i);
    const bodyOutsideAllowedBsl = doc.body.cloneNode(true) as HTMLElement;
    bodyOutsideAllowedBsl.querySelectorAll('script, style, #license-info, #aikvm').forEach((el) => el.remove());
    expect(bodyOutsideAllowedBsl.textContent ?? '').not.toMatch(/BSL/i);
    expect(doc.querySelector('footer')?.textContent ?? '').not.toMatch(/BSL/i);
    const heroCouplet = doc.querySelector('.hero-couplet')?.textContent ?? '';
    expect(heroCouplet.toLowerCase()).not.toContain('aikvm');

    const heroPreview = doc.querySelector('.hero-showcase');
    expect(heroPreview?.getAttribute('onclick')).toContain('openLightbox(1)');
    expect(heroPreview?.querySelector('img')?.getAttribute('src')).toBe('imcodes0.png');

    // #live-demos presents 3 auto-rotating large-font 1080p MP4 demos backed by files in landing/media/
    const demoTabs = Array.from(doc.querySelectorAll('#live-demos .demo-tab'));
    expect(demoTabs.length).toBe(3);
    const expectedDemoMp4s = [
      'media/01-global-task-mode-auto-loop.mp4',
      'media/02-multi-server-7d-quota-balance.mp4',
      'media/03-phone-first-4k-rd-ocu.mp4',
    ];
    for (const rel of expectedDemoMp4s) {
      expect(existsSync(resolve(LANDING_DIR, rel)), `missing demo video ${rel}`).toBe(true);
    }
    const demoVideo = doc.getElementById('demo-main-video') as HTMLVideoElement;
    expect(demoVideo.getAttribute('src')).toBe(expectedDemoMp4s[0]);
    demoVideo.load = () => {};
    demoVideo.play = async () => {};
    const landingWin = dom.window as unknown as {
      selectDemo: (idx: number) => void;
      __IMCODES_LANDING__: {
        setLang: (lang: string) => void;
        I18N: Record<string, Record<string, string>>;
      };
    };
    landingWin.selectDemo(1);
    expect(demoVideo.getAttribute('src')).toBe(expectedDemoMp4s[1]);
    expect(doc.getElementById('demo-main-desc')?.getAttribute('data-i18n')).toBe('demo2_desc');
    landingWin.__IMCODES_LANDING__.setLang('zh-CN');
    expect(doc.getElementById('demo-main-desc')?.textContent).toBe(
      landingWin.__IMCODES_LANDING__.I18N['zh-CN'].demo2_desc,
    );
    landingWin.selectDemo(2);
    expect(demoVideo.getAttribute('src')).toBe(expectedDemoMp4s[2]);
    expect(doc.getElementById('demo-main-desc')?.textContent).toBe(
      landingWin.__IMCODES_LANDING__.I18N['zh-CN'].demo3_desc,
    );
    landingWin.__IMCODES_LANDING__.setLang('en');
    landingWin.selectDemo(0);

    // #pillars presents 7 crisp Pain Points → Solutions cards
    const pillars = Array.from(doc.querySelectorAll('#pillars .pillar-card'));
    expect(pillars.length).toBe(7);
    expect(pillars[0].classList.contains('featured')).toBe(true);
    for (const card of pillars) {
      expect(card.querySelector('.pain-line')).toBeTruthy();
    }
    expect(pillars[0].textContent).toContain('Aggregated Workbench');
    expect(pillars[0].textContent).toContain('Split View');
    expect(pillars[0].textContent).toContain("what's running, blocked by P0 audit, awaiting approval, or done");
    expect(pillars[1].textContent).toContain('windows, projects, servers, and model providers');
    expect(pillars[1].textContent).toContain('Cross-machine chat history');
    expect(pillars[2].textContent).toContain('7-day quota');
    expect(pillars[2].textContent).toContain('separate OS users');
    expect(pillars[2].textContent).toContain('Execution Pool');
    expect(pillars[3].textContent).toContain('Executor × Auditor');
    expect(pillars[3].textContent).toContain('pair_resource_claim');
    expect(pillars[3].textContent).toContain('supervised execution');
    expect(pillars[4].textContent).toContain('Controlled Nodes');
    expect(pillars[4].textContent).toContain('AIDesk');
    expect(pillars[4].textContent).toContain('16-host');
    expect(pillars[4].textContent).toContain('Open Computer Use');
    expect(pillars[4].textContent).toContain('UI-tree');
    expect(pillars[4].textContent).toContain('multi-step batch');
    expect(pillars[4].textContent).toContain('Phone-first command center');
    expect(pillars[4].textContent).toContain('leave your laptop behind');
    const natNote = pillars[4].querySelector('.nat-note[data-i18n="p1_nat_note"]');
    expect(natNote).toBeTruthy();
    expect(natNote?.textContent).toContain('NAT1–NAT3');
    expect(natNote?.textContent).toContain('NAT4');
    expect(pillars[5].textContent).toContain('localhost');
    expect(pillars[5].textContent).toContain('HMR');
    expect(pillars[5].textContent).toContain('OTA');
    expect(pillars[6].textContent).toContain(';;(name)');
    expect(pillars[6].textContent).toContain('Cloud Docs');
    expect(pillars[6].textContent).toContain('ONLYOFFICE');
    expect(pillars[6].textContent).toContain('Collabora Online');
    expect(pillars[6].textContent).toContain('viewer');
    expect(pillars[6].textContent).toContain('participant');

    // #compare presents 6-row Before vs IM.codes table
    const compareRows = Array.from(doc.querySelectorAll('#compare .compare-table tbody tr'));
    expect(compareRows.length).toBe(6);

    // #about keeps updated Antigravity + Codex narrative
    const aboutText = doc.querySelector('[data-i18n="about_text"]')?.textContent ?? '';
    expect(aboutText).toContain('Claude Code');
    expect(aboutText).toContain('Antigravity');
    expect(aboutText).toContain('Codex');
    expect(aboutText).toContain('Bye, Claude');

    // Optional #aikvm hardware add-on sits cleanly below #screenshots, #download, and #selfhost
    const bodyHtml = doc.body.innerHTML;
    expect(bodyHtml.indexOf('id="live-demos"')).toBeLessThan(bodyHtml.indexOf('id="pillars"'));
    expect(bodyHtml.indexOf('id="pillars"')).toBeLessThan(bodyHtml.indexOf('id="compare"'));
    expect(bodyHtml.indexOf('id="compare"')).toBeLessThan(bodyHtml.indexOf('id="screenshots"'));
    expect(bodyHtml.indexOf('id="screenshots"')).toBeLessThan(bodyHtml.indexOf('id="download"'));
    expect(bodyHtml.indexOf('id="download"')).toBeLessThan(bodyHtml.indexOf('id="selfhost"'));
    expect(bodyHtml.indexOf('id="selfhost"')).toBeLessThan(bodyHtml.indexOf('id="aikvm"'));
    expect(bodyHtml.indexOf('id="aikvm"')).toBeLessThan(bodyHtml.indexOf('id="license-info"'));

    const aikvmText = doc.querySelector('#aikvm')?.textContent ?? '';
    expect(aikvmText).toContain('Optional Hardware Add-On');
    expect(aikvmText).toContain('1080p · Up to 60 FPS');
    expect(aikvmText).toContain('Hardware H.264');
    expect(aikvmText).toContain('~$15 AIKVMbox');
    expect(aikvmText).toContain('7.5 MB');
    expect(aikvmText).toContain('zero GPL/AGPL source code is copied');

    // Pure SDK-native & ACP positioning in Requirements (zero tmux/ConPTY references)
    const reqText = doc.querySelector('[data-i18n="req_mux"]')?.textContent ?? '';
    expect(reqText).toContain('SDK-native');
    expect(reqText).toContain('ACP');
    expect(reqText).not.toMatch(/tmux|conpty/i);

    // User Guide linked from nav, hero CTAs, and footer
    expect(doc.querySelector('.nav-links a[href="guide/index.html"][data-i18n="nav_guide"]')).toBeTruthy();
    expect(doc.querySelector('.hero-ctas a[href="guide/index.html"][data-i18n="nav_guide"]')).toBeTruthy();
    expect(doc.querySelector('footer a[href="guide/index.html"][data-i18n="nav_guide"]')).toBeTruthy();

    dom.window.close();
  });

  it('places Desktop installers first in #download and preserves all download routes, 23 screenshots, BSL 1.1 & CLI fallbacks', () => {
    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
    });
    const doc = dom.window.document;

    const heroPrimary = doc.querySelector('.hero-ctas a.cta-btn.primary');
    expect(heroPrimary?.id).toBe('hero-primary-cta');

    const downloadPanel = doc.querySelector('#download .panel');
    expect(downloadPanel).toBeTruthy();

    const groups = Array.from(downloadPanel!.querySelectorAll('.dl-group'));
    expect(groups.length).toBe(3);
    expect(groups[0].getAttribute('data-dl-group')).toBe('pc-app');
    expect(groups[1].getAttribute('data-dl-group')).toBe('desktop');
    expect(groups[2].getAttribute('data-dl-group')).toBe('android');

    const panelHtml = downloadPanel!.innerHTML;
    expect(panelHtml.indexOf('data-dl-group="pc-app"')).toBeLessThan(
      panelHtml.indexOf('data-dl-group="desktop"'),
    );
    expect(panelHtml.indexOf('data-dl-group="desktop"')).toBeLessThan(
      panelHtml.indexOf('apps.apple.com/us/app/im-codes/id6761014424'),
    );
    expect(panelHtml.indexOf('apps.apple.com/us/app/im-codes/id6761014424')).toBeLessThan(
      panelHtml.indexOf('data-dl-group="android"'),
    );

    const expectedRoutes = [
      '/api/downloads/latest/pc-app-mac',
      '/api/downloads/latest/pc-app-win',
      '/api/downloads/latest/desktop-mac',
      '/api/downloads/latest/desktop-mac-intel',
      '/api/downloads/latest/desktop-win',
      '/api/downloads/latest/desktop-linux-deb',
      '/api/downloads/latest/desktop-linux-sh',
      '/api/downloads/latest/android-with-fcm',
      '/api/downloads/latest/android-without-fcm',
    ];
    for (const route of expectedRoutes) {
      expect(doc.querySelector(`#download a[href="${route}"]`)).toBeTruthy();
    }
    expect(doc.querySelector('#download a[href="https://github.com/im4codes/imcodes/releases"]')).toBeTruthy();

    // All 23 screenshots present in #screenshots: 7 interactive desktop showcase thumbs (0..6) + 16 .shot-card items (7..22)
    const desktopThumbs = Array.from(doc.querySelectorAll('#screenshots .desktop-shot-thumb'));
    expect(desktopThumbs.length).toBe(7);
    const shotCards = Array.from(doc.querySelectorAll('#screenshots .shot-card'));
    expect(shotCards.length).toBe(16);
    const seenIndices = new Set<number>();
    for (const thumb of desktopThumbs) {
      const img = thumb.querySelector('img');
      const src = img?.getAttribute('src') ?? '';
      expect(existsSync(resolve(LANDING_DIR, src)), `missing desktop screenshot ${src}`).toBe(true);
      const onclick = thumb.getAttribute('onclick') ?? '';
      const m = onclick.match(/selectDesktopShot\((\d+)\)/);
      expect(m).toBeTruthy();
      seenIndices.add(Number(m![1]));
    }
    for (const card of shotCards) {
      const img = card.querySelector('img');
      const src = img?.getAttribute('src') ?? '';
      expect(existsSync(resolve(LANDING_DIR, src)), `missing screenshot file ${src}`).toBe(true);
      const onclick = card.getAttribute('onclick') ?? '';
      const m = onclick.match(/openLightbox\((\d+)\)/);
      expect(m).toBeTruthy();
      seenIndices.add(Number(m![1]));
    }
    expect(seenIndices.size).toBe(23);
    for (let i = 0; i < 23; i++) {
      expect(seenIndices.has(i)).toBe(true);
    }
    const desktopImgs = desktopThumbs.map((el) => el.querySelector('img')?.getAttribute('src'));
    expect(desktopImgs.slice(0, 3)).toEqual(['imcodes-sidebar.png', 'imcodes0.png', 'imcodes1.png']);
    const stageLink = doc.getElementById('desktop-shot-stage');
    expect(stageLink?.getAttribute('onclick')).toContain('openLightbox(window.__desktopShotIdx || 0)');
    const shotWin = dom.window as unknown as {
      selectDesktopShot: (i: number) => void;
      __IMCODES_LANDING__: {
        setLang: (lang: string) => void;
        I18N: Record<string, Record<string, string>>;
      };
    };
    shotWin.selectDesktopShot(2);
    const mainImg = doc.getElementById('desktop-shot-main-img') as HTMLImageElement;
    const mainCap = doc.getElementById('desktop-shot-main-cap')!;
    expect(mainImg.getAttribute('src')).toBe('imcodes1.png');
    expect(mainCap.textContent).toBe('Desktop · Global Task Mode (31 Tasks · 6 Servers)');
    expect(mainImg.getAttribute('alt')).toBe('Desktop · Global Task Mode (31 Tasks · 6 Servers)');
    shotWin.__IMCODES_LANDING__.setLang('zh-CN');
    expect(mainImg.getAttribute('src')).toBe('imcodes1.png');
    expect(mainCap.textContent).toBe(shotWin.__IMCODES_LANDING__.I18N['zh-CN'].dshot_cap_2);
    expect(mainImg.getAttribute('alt')).toBe(shotWin.__IMCODES_LANDING__.I18N['zh-CN'].dshot_cap_2);
    shotWin.__IMCODES_LANDING__.setLang('ja');
    expect(mainCap.textContent).toBe(shotWin.__IMCODES_LANDING__.I18N.ja.dshot_cap_2);
    expect(mainImg.getAttribute('alt')).toBe(shotWin.__IMCODES_LANDING__.I18N.ja.dshot_cap_2);
    shotWin.__IMCODES_LANDING__.setLang('en');
    expect(mainCap.textContent).toBe('Desktop · Global Task Mode (31 Tasks · 6 Servers)');
    expect(mainImg.getAttribute('alt')).toBe('Desktop · Global Task Mode (31 Tasks · 6 Servers)');

    // BSL 1.1 & CLI install / npm fallback remain documented
    expect(doc.querySelector('#license-info')?.textContent).toContain('Business Source License 1.1 / BSL 1.1');
    const installSection = doc.querySelector('#install')?.textContent ?? '';
    expect(installSection).toContain('https://im.codes/install.sh');
    expect(installSection).toContain('https://im.codes/install.ps1');
    expect(installSection).toContain('npm install -g imcodes');

    const selfhostSection = doc.querySelector('#selfhost')?.textContent ?? '';
    expect(selfhostSection).toContain('npm install -g imcodes');

    dom.window.close();
  });

  it('has complete 7-language parity for all [data-i18n] keys and PLATFORM_I18N keys', () => {
    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      platform: 'Win32',
    });
    const api = (dom.window as unknown as {
      __IMCODES_LANDING__: {
        I18N: Record<string, Record<string, string>>;
        PLATFORM_I18N: Record<string, Record<string, string>>;
        SUPPORTED: string[];
      };
    }).__IMCODES_LANDING__;

    expect(api.SUPPORTED).toEqual(['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'ru']);

    const domKeys = Array.from(dom.window.document.querySelectorAll('[data-i18n]')).map((el) =>
      el.getAttribute('data-i18n')!,
    );
    const uniqueDomKeys = Array.from(new Set(domKeys));

    const dynamicDemoKeys = new Set([
      'demo2_desc',
      'demo3_desc',
      'dshot_cap_1',
      'dshot_cap_2',
      'dshot_cap_3',
      'dshot_cap_4',
      'dshot_cap_5',
      'dshot_cap_6',
    ]);
    const allowedBslKeys = new Set(['license_note', 'aikvm_oss_note']);
    for (const lang of api.SUPPORTED.filter((l) => l !== 'en')) {
      const dict = api.I18N[lang];
      expect(dict, `missing I18N dictionary for ${lang}`).toBeTruthy();
      expect(dict.page_title).toBeTruthy();
      expect(dict.demo1_desc).toBeTruthy();
      expect(dict.demo2_desc).toBeTruthy();
      expect(dict.demo3_desc).toBeTruthy();
      expect(dict.footer_license).toBeTruthy();
      expect(dict.nav_guide, `missing I18N["${lang}"]["nav_guide"]`).toBeTruthy();
      for (let i = 0; i <= 6; i++) {
        expect(dict[`dshot_cap_${i}`], `missing I18N["${lang}"]["dshot_cap_${i}"]`).toBeTruthy();
      }
      for (const [k, v] of Object.entries(dict)) {
        if (!allowedBslKeys.has(k)) {
          expect(v, `unexpected BSL mention in I18N["${lang}"]["${k}"]`).not.toMatch(/BSL/i);
        }
      }
      for (const key of uniqueDomKeys) {
        expect(dict[key], `missing I18N["${lang}"]["${key}"]`).toBeTruthy();
      }
      for (const key of Object.keys(dict)) {
        if (key !== 'page_title' && !dynamicDemoKeys.has(key)) {
          expect(uniqueDomKeys, `dead key I18N["${lang}"]["${key}"]`).toContain(key);
        }
      }
    }

    // Verify 4-dimension core slogan ordering across all 7 languages
    expect(dom.window.document.querySelector('[data-i18n="tagline"]')?.textContent).toBe(
      'Managing dozens of projects, tasks, devices, and AIs should be as easy as breathing.',
    );
    expect(api.I18N['zh-CN'].tagline).toBe('管理多项目、多任务、多设备、多AI，就应该像喝水一样简单！');
    expect(api.I18N['zh-TW'].tagline).toBe('管理多專案、多任務、多裝置、多AI，就應該像喝水一樣簡單！');
    expect(api.I18N.ja.tagline).toBe('いくつものプロジェクト、タスク、デバイス、複数の AI を操ることは、呼吸するほど自然で簡単であるべきです。');
    expect(api.I18N.ko.tagline).toBe('수십 개의 프로젝트, 작업, 기기, AI를 다루는 일은 숨 쉬는 것처럼 쉬워야 합니다.');
    expect(api.I18N.es.tagline).toBe('Gestionar decenas de proyectos, tareas, dispositivos e IAs debería ser tan fácil como respirar.');
    expect(api.I18N.ru.tagline).toBe('Управлять десятками проектов, задач, устройств и ИИ должно быть так же просто, как дышать.');
    for (const lang of api.SUPPORTED.filter((l) => l !== 'en')) {
      expect(api.I18N[lang].tagline).not.toMatch(/effortless/i);
    }

    const platformKeys = Object.keys(api.PLATFORM_I18N.en);
    for (const lang of api.SUPPORTED) {
      const pdict = api.PLATFORM_I18N[lang];
      expect(pdict, `missing PLATFORM_I18N["${lang}"]`).toBeTruthy();
      for (const key of platformKeys) {
        expect(pdict[key], `missing PLATFORM_I18N["${lang}"]["${key}"]`).toBeTruthy();
      }
    }

    // Regression assertions for Pain 1 (blocked/stuck clarity) & Pain 5 (foldable + real-time sync + phone-first) across all 7 languages
    const enP1 = dom.window.document.querySelector('[data-i18n="p1_1"]')?.textContent ?? '';
    const enP5 = dom.window.document.querySelector('[data-i18n="p5_1"]')?.textContent ?? '';
    const blockedByLang: Record<string, string> = {
      en: 'blocked',
      'zh-CN': '卡住',
      'zh-TW': '卡住',
      ja: 'ブロック中',
      ko: '막힘',
      es: 'bloqueado',
      ru: 'застопорилось',
    };
    const foldableByLang: Record<string, string> = {
      en: 'Foldables',
      'zh-CN': '折叠屏',
      'zh-TW': '摺疊機',
      ja: '折りたたみ',
      ko: '폴더블',
      es: 'Plegable',
      ru: 'складными экранами',
    };
    const realtimeByLang: Record<string, string> = {
      en: 'synced',
      'zh-CN': '实时同步',
      'zh-TW': '即時同步',
      ja: 'リアルタイム同期',
      ko: '실시간 동기화',
      es: 'tiempo real',
      ru: 'в реальном времени',
    };
    for (const lang of api.SUPPORTED) {
      const p1 = lang === 'en'
        ? `${enP1} ${dom.window.document.querySelector('[data-i18n="p1_2"]')?.textContent ?? ''}`
        : `${api.I18N[lang].p1_1} ${api.I18N[lang].p1_2}`;
      const p5 = lang === 'en' ? enP5 : api.I18N[lang].p5_1;
      expect(p1, `${lang} p1 should express blocked/stuck`).toContain(blockedByLang[lang]);
      expect(p1, `${lang} p1 should not weaken blocked to waiting`).not.toMatch(/待機中|대기\//);
      expect(p5, `${lang} p5_1 should mention foldables`).toContain(foldableByLang[lang]);
      expect(p5, `${lang} p5_1 should mention real-time sync`).toContain(realtimeByLang[lang]);
      expect(p5, `${lang} p5_1 should mention Apple Watch`).toContain('Apple Watch');
    }
    expect(api.I18N['zh-CN'].p1_2).toContain('谁在跑、谁卡住、谁干完一眼看清');
    expect(api.I18N['zh-CN'].p5_1).toContain('手机就是随身总控台');
    expect(api.I18N['zh-CN'].p5_1).toContain('脱离电脑');
    expect(api.I18N['zh-CN'].about_text).toContain('再见了 Claude，永远不见');

    dom.window.close();
  });

  it('targets Windows Desktop App .exe and highlights pc-app-win button on Windows UA', () => {
    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Win32',
    });
    const doc = dom.window.document;
    const cta = doc.getElementById('hero-primary-cta')!;
    expect(cta.getAttribute('href')).toBe('/api/downloads/latest/pc-app-win');
    expect(cta.textContent).toContain('.exe');

    const winBtn = doc.querySelector('[data-platform-btn="pc-app-win"]')!;
    expect(winBtn.classList.contains('recommended')).toBe(true);
    expect(winBtn.querySelector('.dl-rec-badge')?.textContent).toBe('Recommended');

    dom.window.close();
  });

  it('targets Universal macOS Desktop App .pkg and highlights pc-app-mac on macOS UAs', async () => {
    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      platform: 'MacIntel',
      userAgentData: {
        platform: 'macOS',
        getHighEntropyValues: async () => ({ architecture: 'arm' }),
      },
    });
    const doc = dom.window.document;
    const cta = doc.getElementById('hero-primary-cta')!;

    expect(cta.getAttribute('href')).toBe('/api/downloads/latest/pc-app-mac');
    expect(cta.textContent).toContain('.pkg');
    expect(doc.querySelector('[data-platform-btn="pc-app-mac"]')?.classList.contains('recommended')).toBe(true);

    await new Promise((r) => setTimeout(r, 0));
    expect(cta.getAttribute('href')).toBe('/api/downloads/latest/pc-app-mac');

    dom.window.close();
  });

  it('keeps macOS Universal CTA under x86 hint and handles Linux Debian vs generic UAs', () => {
    const macIntelDom = bootLanding({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
    });
    const api = (macIntelDom.window as unknown as {
      __IMCODES_LANDING__: {
        setDetectedArchForTest: (arch: string) => void;
        applyPlatformRecommendation: () => void;
      };
    }).__IMCODES_LANDING__;
    api.setDetectedArchForTest('x86');
    api.applyPlatformRecommendation();
    expect(macIntelDom.window.document.getElementById('hero-primary-cta')?.getAttribute('href')).toBe(
      '/api/downloads/latest/pc-app-mac',
    );
    expect(
      macIntelDom.window.document.querySelector('[data-platform-btn="pc-app-mac"]')?.classList.contains('recommended'),
    ).toBe(true);
    macIntelDom.window.close();

    const ubuntuDom = bootLanding({
      userAgent: 'Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
      platform: 'Linux x86_64',
    });
    expect(ubuntuDom.window.document.getElementById('hero-primary-cta')?.getAttribute('href')).toBe(
      '/api/downloads/latest/desktop-linux-deb',
    );
    expect(
      ubuntuDom.window.document.querySelector('[data-platform-btn="linux-deb"]')?.classList.contains('recommended'),
    ).toBe(true);
    ubuntuDom.window.close();
  });

  it('never points Hero CTA to desktop binaries on iOS, Android, or iPadOS touch browsers', () => {
    const mobileCases: MockNavOptions[] = [
      {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
      },
      {
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36',
        platform: 'Linux armv8l',
      },
      {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      },
    ];

    for (const mobile of mobileCases) {
      const dom = bootLanding(mobile);
      const doc = dom.window.document;
      const cta = doc.getElementById('hero-primary-cta')!;
      expect(cta.getAttribute('href')).toBe('#download');
      expect(doc.querySelector('.dl-btn.recommended')).toBeNull();
      dom.window.close();
    }
  });

  it('preserves detected OS link & translated badge across all 7 languages via setLang()', () => {
    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0',
      platform: 'Win32',
    });
    const win = dom.window as unknown as Window & {
      __IMCODES_LANDING__: {
        SUPPORTED: string[];
        PLATFORM_I18N: Record<string, Record<string, string>>;
        setLang: (lang: string) => void;
      };
    };

    for (const lang of win.__IMCODES_LANDING__.SUPPORTED) {
      win.__IMCODES_LANDING__.setLang(lang);
      const doc = dom.window.document;
      const cta = doc.getElementById('hero-primary-cta')!;
      expect(cta.getAttribute('href')).toBe('/api/downloads/latest/pc-app-win');
      expect(cta.textContent).toBe(win.__IMCODES_LANDING__.PLATFORM_I18N[lang].cta_win);
      expect(doc.querySelector('[data-platform-btn="pc-app-win"] .dl-rec-badge')?.textContent).toBe(
        win.__IMCODES_LANDING__.PLATFORM_I18N[lang].rec_badge,
      );
    }

    dom.window.close();
  });

  it('uses RCU (Remote Computer Use) instead of OCU across landing/index.html, all 7 READMEs, and all 7 web locale JSON files', () => {
    const repoRoot = resolve(__dirname, '../..');
    // 1. landing/index.html: no visible OCU outside preserved media filename; Hero & Pain #5 highlight RCU
    const landingWithoutMedia = landingHtml.replaceAll('03-phone-first-4k-rd-ocu.mp4', '');
    expect(landingWithoutMedia).not.toMatch(/\bOCU\b/);

    const dom = bootLanding({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'Linux x86_64',
    });
    const doc = dom.window.document;
    const heroText = doc.querySelector('.hero')?.textContent ?? '';
    expect(heroText).toContain('Remote Computer Use');
    expect(heroText).toContain('RCU');
    expect(heroText.toLowerCase()).toContain('gas station');
    expect(heroText).toContain('24/7 AI robot');
    const pain3Text = doc.querySelectorAll('#pillars .pillar-card')[2]?.textContent ?? '';
    expect(pain3Text).toContain('Remote Computer Use');
    expect(pain3Text).toContain('RCU');
    const pain5Text = doc.querySelectorAll('#pillars .pillar-card')[4]?.textContent ?? '';
    expect(pain5Text).toContain('Remote Computer Use');
    expect(pain5Text).toContain('RCU');
    expect(doc.querySelector('#pillars a[href="https://github.com/im4codes/remote-computer-use"]')).toBeTruthy();
    expect(doc.querySelector('#aikvm a[href="https://github.com/im4codes/remote-computer-use"][data-i18n="rcu_cta_repo"]')).toBeTruthy();
    // Verify all 6 non-English I18N dicts highlight RCU in Hero, Demo 03, Pain #3, Pain #5, and arch_desc
    const landingApi = (dom.window as unknown as {
      __IMCODES_LANDING__: {
        I18N: Record<string, Record<string, string>>;
      };
    }).__IMCODES_LANDING__;
    for (const lang of ['zh-CN', 'zh-TW', 'ja', 'ko', 'es', 'ru']) {
      const dict = landingApi.I18N[lang];
      for (const k of ['hero_intro', 'demo3_kicker', 'p3_1', 'p5_2', 'arch_desc']) {
        expect(dict[k], `I18N.${lang}.${k} missing Remote Computer Use`).toContain('Remote Computer Use');
        expect(dict[k], `I18N.${lang}.${k} missing RCU`).toContain('RCU');
      }
    }
    dom.window.close();

    // 2. All 7 READMEs: no OCU outside preserved .gif filename; every required section highlights Remote Computer Use + RCU
    const readmeFiles = [
      'README.md',
      'README.i18n/README.zh-CN.md',
      'README.i18n/README.zh-TW.md',
      'README.i18n/README.es.md',
      'README.i18n/README.ru.md',
      'README.i18n/README.ja.md',
      'README.i18n/README.ko.md',
    ];
    for (const rel of readmeFiles) {
      const content = readFileSync(resolve(repoRoot, rel), 'utf8');
      expect(content.replaceAll('03-phone-first-4k-rd-ocu.gif', ''), `${rel} still contains OCU`).not.toMatch(/\bOCU\b/);
      expect(content, `${rel} missing remote-computer-use repo link`).toContain('https://github.com/im4codes/remote-computer-use');

      const intro = content.split('\n## ')[0] ?? '';
      expect(intro, `${rel} intro missing Remote Computer Use`).toContain('Remote Computer Use');
      expect(intro, `${rel} intro missing RCU`).toContain('RCU');

      const demo3Match = content.match(/\n### (?:03 · |3\. )[\s\S]*?(?=\n## )/);
      expect(demo3Match?.[0], `${rel} Demo 03 missing Remote Computer Use`).toContain('Remote Computer Use');
      expect(demo3Match?.[0], `${rel} Demo 03 missing RCU`).toContain('RCU');

      const pain3Idx = content.lastIndexOf('\n### 3. ');
      const pain4Idx = content.indexOf('\n### 4. ', pain3Idx);
      const pain3 = pain3Idx >= 0 && pain4Idx > pain3Idx ? content.slice(pain3Idx, pain4Idx) : '';
      expect(pain3, `${rel} Pain #3 missing Remote Computer Use`).toContain('Remote Computer Use');
      expect(pain3, `${rel} Pain #3 missing RCU`).toContain('RCU');

      const pain5Idx = content.indexOf('\n### 5. ');
      const pain6Idx = content.indexOf('\n### 6. ', pain5Idx);
      const pain5 = pain5Idx >= 0 && pain6Idx > pain5Idx ? content.slice(pain5Idx, pain6Idx) : '';
      expect(pain5, `${rel} Pain #5 missing Remote Computer Use`).toContain('Remote Computer Use');
      expect(pain5, `${rel} Pain #5 missing RCU`).toContain('RCU');

      const compareMatch = content.match(/\n\|[^\n]+\|\n\|[\s-:|]+\|\n(?:\|[^\n]+\|\n){6}/);
      expect(compareMatch?.[0], `${rel} compare table missing Remote Computer Use`).toContain('Remote Computer Use');
      expect(compareMatch?.[0], `${rel} compare table missing RCU`).toContain('RCU');
    }

    // 3. All 7 web/src/i18n/locales/*.json: valid JSON and zero OCU
    const localeFiles = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    for (const loc of localeFiles) {
      const rel = `web/src/i18n/locales/${loc}.json`;
      const raw = readFileSync(resolve(repoRoot, rel), 'utf8');
      JSON.parse(raw);
      expect(raw, `${rel} still contains OCU`).not.toMatch(/\bOCU\b/);
    }
  });

  it('states personal production use is permanently free across all 7 landing/guide/*.html files', () => {
    const forbidden = /非生产使用永久免费|非生產使用永久免費|non-production use|非商用利用|비상업적 용도|некоммерческое применение|uso no productivo/;
    const expectedByLang: Record<string, string> = {
      'zh-CN': '个人使用（含个人生产、开发、学习与自托管）永久免费',
      'zh-TW': '個人使用（含個人生產、開發、學習與自架設）永久免費',
      en: 'including personal production, development, learning, research, and self-hosting',
      ja: '個人の本番運用・開発・学習・研究・セルフホストを含む',
      ko: '개인 프로덕션·개발·학습·연구·셀프호스팅 포함',
      es: 'incluido uso personal en producción, desarrollo, aprendizaje, investigación y autoalojamiento',
      ru: 'включая личный продакшн, разработку, обучение, исследования и self-hosting',
    };
    for (const [lang, expected] of Object.entries(expectedByLang)) {
      const rel = `landing/guide/${lang}.html`;
      const html = readFileSync(resolve(LANDING_DIR, `guide/${lang}.html`), 'utf8');
      expect(html, `${rel} still has misleading non-production/non-commercial wording`).not.toMatch(forbidden);
      expect(html, `${rel} missing personal production free wording`).toContain(expected);
    }
  });

  it('replaces shared-instance warnings with neutral self-hosting notes across 7 guides and 7 READMEs, removes landing banner, and keeps safety callouts', () => {
    const landingHtml = readFileSync(resolve(LANDING_DIR, 'index.html'), 'utf8');
    expect(landingHtml).not.toContain('self_host_warning');
    expect(landingHtml).not.toMatch(/class="warning"|\.warning\s*\{/);
    const sharedWarnForbidden = /self_host_warning|Self-hosting is strongly recommended|Se recomienda encarecidamente el autoalojamiento|セルフホストを強く推奨|セルフホスティングを強く推奨|셀프 호스팅을 강력히 권장|Настоятельно рекомендуется|强烈建议自托管|強烈建議自託管|强烈建议自行部署|強烈建議自行部署|strictly for evaluation|no uptime guarantee|稼働保証|稼働率保証|가동 보장|가동률 보장|garantía de disponibilidad|garantías de disponibilidad|гарантий доступности|гарантий аптайма|不保证在线率|不保證在線率|无可用性保证|無可用性保證/i;
    expect(landingHtml).not.toMatch(sharedWarnForbidden);

    const expectedGuideTips: Record<string, { text: string; warnCount: number }> = {
      'zh-CN': {
        text: '<div class="callout tip"><p>你可以直接使用在线实例（国内 <code>https://app.imcodes.cn</code>、海外 <code>https://app.im.codes</code>），也可以随时自行托管部署到自己的服务器上。</p></div>',
        warnCount: 3,
      },
      'zh-TW': {
        text: '<div class="callout tip"><p>你可以直接使用線上實例 <code>https://app.im.codes</code>，也可以隨時自行託管部署到自己的伺服器上。</p></div>',
        warnCount: 2,
      },
      en: {
        text: '<div class="callout tip"><p>You can use the hosted instance at <code>https://app.im.codes</code> directly, or self-host IM.codes on your own server anytime.</p></div>',
        warnCount: 2,
      },
      es: {
        text: '<div class="callout tip"><p>Puedes usar directamente la instancia alojada en <code>https://app.im.codes</code> o autoalojar IM.codes en tu propio servidor cuando quieras.</p></div>',
        warnCount: 2,
      },
      ja: {
        text: '<div class="callout tip"><p>オンラインインスタンス <code>https://app.im.codes</code> をそのまま利用できるほか、いつでも自分のサーバーへセルフホストできます。</p></div>',
        warnCount: 3,
      },
      ko: {
        text: '<div class="callout tip"><p>호스팅 인스턴스 <code>https://app.im.codes</code>를 바로 사용할 수 있으며, 언제든 자신의 서버에 셀프 호스팅할 수도 있습니다.</p></div>',
        warnCount: 2,
      },
      ru: {
        text: '<div class="callout tip"><p>Вы можете сразу использовать размещённый экземпляр <code>https://app.im.codes</code> или в любой момент развернуть IM.codes на собственном сервере.</p></div>',
        warnCount: 2,
      },
    };
    for (const [lang, { text, warnCount }] of Object.entries(expectedGuideTips)) {
      const rel = `landing/guide/${lang}.html`;
      const html = readFileSync(resolve(LANDING_DIR, `guide/${lang}.html`), 'utf8');
      expect(html, `${rel} still contains shared-instance warning`).not.toMatch(sharedWarnForbidden);
      expect(html, `${rel} missing neutral self-hosting tip`).toContain(text);
      const count = (html.match(/class="callout warn"/g) ?? []).length;
      expect(count, `${rel} unexpected remaining .callout warn count`).toBe(warnCount);
    }

    const repoRoot = resolve(LANDING_DIR, '..');
    const expectedReadmeNotes: Record<string, string> = {
      'README.md': '> You can use `app.im.codes` directly, or self-host IM.codes on your own server anytime.',
      'README.i18n/README.zh-CN.md': '> 你可以直接使用 `app.im.codes`（国内节点：[app.imcodes.cn](https://app.imcodes.cn)），也可以随时自行托管部署到自己的服务器上。',
      'README.i18n/README.zh-TW.md': '> 你可以直接使用 `app.im.codes`，也可以隨時自行託管部署到自己的伺服器上。',
      'README.i18n/README.ja.md': '> `app.im.codes` をそのまま利用できるほか、いつでも自分のサーバーへセルフホストできます。',
      'README.i18n/README.ko.md': '> `app.im.codes`를 바로 사용할 수 있으며, 언제든 자신의 서버에 셀프 호스팅할 수도 있습니다.',
      'README.i18n/README.es.md': '> Puedes usar `app.im.codes` directamente o autoalojar IM.codes en tu propio servidor cuando quieras.',
      'README.i18n/README.ru.md': '> Вы можете сразу использовать `app.im.codes` или в любой момент развернуть IM.codes на собственном сервере.',
    };
    for (const [rel, note] of Object.entries(expectedReadmeNotes)) {
      const md = readFileSync(resolve(repoRoot, rel), 'utf8');
      expect(md, `${rel} still contains shared-instance warning`).not.toMatch(sharedWarnForbidden);
      expect(md, `${rel} missing neutral self-hosting note`).toContain(note);
    }
  });
});
