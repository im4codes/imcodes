import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('startup splash screen contract', () => {
  const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf8');
  const appSource = readFileSync(resolve(__dirname, '../src/app.tsx'), 'utf8');

  it('keeps the logo centered while the codes text reveals', () => {
    expect(indexHtml).toContain('--splash-avatar-size');
    expect(indexHtml).toContain('--splash-avatar-size: clamp(96px, 18vw, 156px)');
    expect(indexHtml).toContain('class="splash-avatar" src="/imcodes-robot-avatar.png"');
    expect(indexHtml).toMatch(/\.splash-avatar\s*\{[^}]*width:\s*var\(--splash-avatar-size\)/);
    expect(indexHtml).toMatch(/\.splash-avatar\s*\{[^}]*object-fit:\s*contain/);
    expect(indexHtml).toMatch(/\.splash-avatar\s*\{[^}]*drop-shadow\(/);
    const splashAvatarRule = indexHtml.match(/\.splash-avatar\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(splashAvatarRule).not.toContain('border-radius: 22.37%');
    expect(splashAvatarRule).not.toMatch(/\bborder:/);
    expect(splashAvatarRule).not.toMatch(/\bbackground:/);
    expect(indexHtml).toMatch(/--splash-bg:\s*#0a0e1a/);
    expect(indexHtml).toContain('--splash-logo-width');
    expect(indexHtml).toMatch(/\.splash-logo\s*\{[^}]*width:\s*var\(--splash-logo-width\)/);
    expect(indexHtml).toMatch(/\.splash-top\s*\{[^}]*justify-content:\s*center/);
    expect(indexHtml).toMatch(/\.splash-codes\s*\{[^}]*width:\s*3\.08em/);
    expect(indexHtml).toMatch(/\.splash-codes\s*\{[^}]*clip-path:\s*inset\(0 100% 0 0\)/);
    expect(indexHtml).toContain('@keyframes revealCodes');
    expect(indexHtml).not.toContain('@keyframes typeOut');
  });

  it('runs the compressed splash animation (<=0.45s reveal) and routes cold mobile vs warm/web exit timing through html-splash', () => {
    const htmlSplashSource = readFileSync(resolve(__dirname, '../src/html-splash.ts'), 'utf8');
    const appDelegateSource = readFileSync(resolve(__dirname, '../ios/App/App/AppDelegate.swift'), 'utf8');
    const mainActivitySource = readFileSync(resolve(__dirname, '../android/app/src/main/java/com/im/codes/MainActivity.java'), 'utf8');
    const proguardSource = readFileSync(resolve(__dirname, '../android/app/proguard-rules.pro'), 'utf8');

    expect(indexHtml).toMatch(/animation:\s*avatarBoot 0\.16s ease-out 0\.02s forwards/);
    expect(indexHtml).toMatch(/animation:\s*glitchIn 0\.18s ease-out both/);
    expect(indexHtml).toMatch(/animation:\s*dotAppear 0\.08s ease-out 0\.14s both/);
    expect(indexHtml).toMatch(/animation:\s*revealCodes 0\.14s steps\(5, end\) 0\.18s forwards/);
    expect(indexHtml).toMatch(/animation:\s*fadeUp 0\.14s ease-out 0\.28s forwards/);
    expect(indexHtml).toMatch(/animation:\s*beamSweep 0\.65s/);
    expect(indexHtml).toMatch(/animation:\s*scanDown 1\.1s/);
    expect(indexHtml).toMatch(/transition:\s*opacity 0\.08s ease,\s*visibility 0\.08s ease/);
    expect(indexHtml).toContain('__imcodesSplashFirstPaintMs');

    expect(htmlSplashSource).toContain('SPLASH_COLD_LAUNCH_MIN_PAINT_MS = 2000');
    expect(htmlSplashSource).toContain('SPLASH_WARM_RESTORE_MIN_PAINT_MS = 0');
    expect(htmlSplashSource).toContain('SPLASH_COLD_EXIT_MS = 80');
    expect(htmlSplashSource).toContain("SPLASH_COLD_BOOT_SESSION_KEY = 'imcodes_splash_cold_booted'");

    const splashEffect = appSource.slice(
      appSource.indexOf('// The HTML splash masks JS/native startup work'),
      appSource.indexOf('// Native: init push notifications after login'),
    );
    expect(splashEffect).toContain('resolveSplashExitTiming');
    expect(splashEffect).toContain('splashTimingRef.current');
    expect(splashEffect).toContain('if (nativeCallback || timing.immediate)');
    expect(splashEffect).toContain('timing.minPaintMs - elapsedMs');
    expect(splashEffect).toContain('timing.exitMs');

    // iOS WKWebContent termination recovery marks reload as warm restore once without duplicating user scripts
    expect(appDelegateSource).toContain('window.__imcodesSplashWarmRestore = true;');
    expect(appDelegateSource).toContain('installWarmRestoreUserScriptIfNeeded');
    expect(appDelegateSource).toContain('guard installedWebView !== webView else { return }');

    // Android Activity recreation (savedInstanceState != null) marks warm restore and is preserved in ProGuard
    expect(mainActivitySource).toContain('if (savedInstanceState != null)');
    expect(mainActivitySource).toContain('__imcodesAndroidSplashBridge');
    expect(proguardSource).toContain('-keep class com.im.codes.MainActivity$SplashBridge { *; }');
  });

  it('switches owned servers in-app without page reloads or splash flags', () => {
    expect(appSource).not.toContain('imcodes:fast-server-switch-splash');
    expect(appSource).not.toContain('markFastServerSwitchSplash');
    const handleSelectServerMatch = appSource.match(/const handleSelectServer = useCallback\([\s\S]*?\n\s*\}, \[/);
    expect(handleSelectServerMatch?.[0]).toBeTruthy();
    expect(handleSelectServerMatch?.[0]).not.toContain('window.location.reload()');
  });

  it('waits for startup readiness before beginning the splash exit', () => {
    expect(appSource).toContain('The HTML splash masks JS/native startup work');
    expect(appSource).toMatch(/if \(!nativeReady && !nativeCallback\) return/);
    expect(appSource).toMatch(/const timer = setTimeout\(startExit,\s*remainingMs\)/);
  });

  it('binds Android 12+ SplashScreen theme attributes and native splash colors to match HTML --splash-bg', () => {
    const htmlBg = indexHtml.match(/--splash-bg:\s*(#[0-9a-fA-F]{6})/)?.[1]?.toLowerCase();
    expect(htmlBg).toBe('#0a0e1a');

    const manifestPath = resolve(__dirname, '../android/app/src/main/AndroidManifest.xml');
    const manifest = readFileSync(manifestPath, 'utf8');
    expect(manifest).toMatch(
      /<activity[^>]*android:name="\.MainActivity"[^>]*android:theme="@style\/AppTheme\.NoActionBarLaunch"/s,
    );

    const stylesPath = resolve(__dirname, '../android/app/src/main/res/values/styles.xml');
    const stylesXml = readFileSync(stylesPath, 'utf8');
    const launchTheme = stylesXml.match(
      /<style\s+name="AppTheme\.NoActionBarLaunch"\s+parent="Theme\.SplashScreen">([\s\S]*?)<\/style>/,
    )?.[1];
    expect(launchTheme).toBeTruthy();
    expect(launchTheme).toMatch(/<item\s+name="android:background">@drawable\/splash<\/item>/);

    const splashBgRef = launchTheme?.match(
      /<item\s+name="windowSplashScreenBackground">([^<]+)<\/item>/,
    )?.[1]?.trim();
    expect(splashBgRef).toBeTruthy();

    let resolvedAndroidBg = splashBgRef?.toLowerCase();
    if (splashBgRef?.startsWith('@color/')) {
      const colorName = splashBgRef.slice('@color/'.length);
      const colorsXml = readFileSync(
        resolve(__dirname, '../android/app/src/main/res/values/colors.xml'),
        'utf8',
      );
      const colorHex = colorsXml.match(
        new RegExp(`<color\\s+name="${colorName}">([^<]+)</color>`),
      )?.[1]?.trim().toLowerCase();
      resolvedAndroidBg = colorHex;
    }
    expect(resolvedAndroidBg).toBe(htmlBg);

    const iconRef = launchTheme?.match(
      /<item\s+name="windowSplashScreenAnimatedIcon">([^<]+)<\/item>/,
    )?.[1]?.trim();
    expect(iconRef).toBeTruthy();
    const resRoot = resolve(__dirname, '../android/app/src/main/res');
    if (iconRef?.startsWith('@mipmap/')) {
      const name = iconRef.slice('@mipmap/'.length);
      // API 26-30 AndroidX SplashScreen applies a 2/3 circular mask on top of
      // AdaptiveIconDrawable's 1.5x crop (double-masking). Base theme must not point at an adaptive-icon XML.
      const adaptiveAnyDpiPath = resolve(resRoot, `mipmap-anydpi-v26/${name}.xml`);
      expect(existsSync(adaptiveAnyDpiPath)).toBe(false);
      for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
        expect(existsSync(resolve(resRoot, `mipmap-${density}/${name}.png`))).toBe(true);
      }
    } else if (iconRef?.startsWith('@drawable/')) {
      const name = iconRef.slice('@drawable/'.length);
      const drawableXmlPath = resolve(resRoot, `drawable/${name}.xml`);
      if (existsSync(drawableXmlPath)) {
        const drawableXml = readFileSync(drawableXmlPath, 'utf8');
        expect(drawableXml).not.toContain('<adaptive-icon');
      } else {
        expect(
          existsSync(resolve(resRoot, `drawable-nodpi/${name}.png`))
          || existsSync(resolve(resRoot, `drawable/${name}.png`)),
        ).toBe(true);
      }
    } else {
      throw new Error(`Unexpected windowSplashScreenAnimatedIcon reference: ${iconRef}`);
    }

    const capacitorConfig = readFileSync(resolve(__dirname, '../capacitor.config.ts'), 'utf8');
    expect(capacitorConfig).toMatch(/SplashScreen:\s*\{[^}]*backgroundColor:\s*'#0a0e1a'/s);
    expect(capacitorConfig).toMatch(/SplashScreen:\s*\{[^}]*launchShowDuration:\s*0\b/s);
    expect(capacitorConfig).toMatch(/SplashScreen:\s*\{[^}]*launchAutoHide:\s*true\b/s);
    expect(capacitorConfig).toMatch(/SplashScreen:\s*\{[^}]*launchFadeOutDuration:\s*0\b/s);
    expect(capacitorConfig).toMatch(/ios:\s*\{[^}]*backgroundColor:\s*'#0a0e1a'/s);
  });

  it('applies Pro Crown + Obsidian-Gold splash styling synchronously only when imcodes_pro_theme_unlocked is 1', () => {
    const scriptMatch = indexHtml.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/head>/);
    const bootstrapCode = scriptMatch?.[1] ?? '';
    expect(bootstrapCode).toContain('imcodes_pro_theme_unlocked');
    expect(indexHtml.indexOf('imcodes_pro_theme_unlocked')).toBeLessThan(indexHtml.indexOf('<div id="splash">'));

    const runBootstrap = (stored: string | null) => {
      const classes = new Set<string>();
      const metaAttrs: Record<string, string> = { content: '#0a0e1a' };
      const fakeDocument = {
        documentElement: {
          classList: {
            add: (name: string) => classes.add(name),
            contains: (name: string) => classes.has(name),
          },
        },
        querySelector: (selector: string) => (
          selector === 'meta[name="theme-color"]'
            ? { setAttribute: (k: string, v: string) => { metaAttrs[k] = v; } }
            : null
        ),
      };
      const fakeWindow = {
        localStorage: {
          getItem: (key: string) => (key === 'imcodes_pro_theme_unlocked' ? stored : null),
        },
      };
      new Function('window', 'document', bootstrapCode)(fakeWindow, fakeDocument);
      return { classes, themeColor: metaAttrs.content };
    };

    const absentRes = runBootstrap(null);
    expect(absentRes.classes.has('pro-unlocked')).toBe(false);
    expect(absentRes.themeColor).toBe('#0a0e1a');

    const zeroRes = runBootstrap('0');
    expect(zeroRes.classes.has('pro-unlocked')).toBe(false);
    expect(zeroRes.themeColor).toBe('#0a0e1a');

    const proRes = runBootstrap('1');
    expect(proRes.classes.has('pro-unlocked')).toBe(true);
    expect(proRes.themeColor).toBe('#080b10');

    expect(indexHtml).toContain('class="splash-avatar-wrap"');
    expect(indexHtml).toContain('class="splash-pro-crown"');
    expect(indexHtml).toContain('class="splash-im-wrap"');
    expect(indexHtml).toContain('class="splash-logo-pro-crown"');
    expect(indexHtml).toContain('class="splash-pro-pill"');
    expect(indexHtml).toMatch(/\.splash-pro-crown\s*\{[^}]*display:\s*none;/);
    expect(indexHtml).toMatch(/\.splash-logo-pro-crown\s*\{[^}]*display:\s*none;/);
    expect(indexHtml).toMatch(/\.splash-pro-pill\s*\{[^}]*display:\s*none;/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-pro-crown\s*\{[^}]*display:\s*block;/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-logo-pro-crown\s*\{[^}]*display:\s*block;/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-pro-pill\s*\{[^}]*display:\s*inline-flex;/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-avatar-wrap\s*\{[^}]*margin-bottom:/);
    const avatarWrapHtml = indexHtml.match(/<div class="splash-avatar-wrap">([\s\S]*?)<\/div>/)?.[1] ?? '';
    expect(avatarWrapHtml).toContain('class="splash-pro-crown"');
    expect(avatarWrapHtml).toContain('id="splashProCrownGrad"');
    const splashLogoHtml = indexHtml.match(/<div class="splash-logo">([\s\S]*?)<div class="splash-sub">/)?.[1] ?? '';
    expect(splashLogoHtml).toContain('class="splash-logo-pro-crown"');
    expect(splashLogoHtml).toContain('id="splashLogoProCrownGrad"');
    expect(splashLogoHtml).toContain('<span class="splash-im">IM</span>');
    expect(splashLogoHtml).toContain('<span class="splash-dot">.</span>');
    expect(indexHtml).toContain('id="splashProCrownGrad"');
    expect(indexHtml).toContain('url(#splashProCrownGrad)');
    expect(indexHtml).toContain('id="splashLogoProCrownGrad"');
    expect(indexHtml).toContain('url(#splashLogoProCrownGrad)');
    expect(indexHtml.match(/id="splashProCrownGrad"/g)).toHaveLength(1);
    expect(indexHtml.match(/id="splashLogoProCrownGrad"/g)).toHaveLength(1);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+#splash\s*\{[^}]*#080b10/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-dot\s*\{[^}]*color:\s*#f5c451/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-im\s*\{[^}]*color:\s*#fef3c7/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-beam::after\s*\{[^}]*#f5c451/);
    expect(indexHtml).toMatch(/html\.pro-unlocked\s+\.splash-scan\s*\{[^}]*rgba\(245,\s*196,\s*81/);
    expect(appSource).toContain("window.localStorage.setItem('imcodes_pro_theme_unlocked', proThemeUnlocked ? '1' : '0')");
  });
});
