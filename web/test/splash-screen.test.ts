import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

describe('startup splash screen contract', () => {
  const indexHtml = readFileSync(resolve(__dirname, '../index.html'), 'utf8');
  const appSource = readFileSync(resolve(__dirname, '../src/app.tsx'), 'utf8');

  it('keeps the logo centered and renders all foreground splash elements together with eager avatar decoding', () => {
    expect(indexHtml).toContain('--splash-avatar-size');
    expect(indexHtml).toContain('--splash-avatar-size: clamp(96px, 18vw, 156px)');
    expect(indexHtml).toContain('<link rel="preload" as="image" href="/imcodes-robot-avatar.png" fetchpriority="high" />');
    expect(indexHtml).toContain('class="splash-avatar" src="/imcodes-robot-avatar.png" loading="eager" decoding="sync" fetchpriority="high"');
    expect(indexHtml).toMatch(/\.splash-avatar\s*\{[^}]*width:\s*var\(--splash-avatar-size\)/);
    expect(indexHtml).toMatch(/\.splash-avatar\s*\{[^}]*object-fit:\s*contain/);
    expect(indexHtml).toMatch(/\.splash-avatar\s*\{[^}]*drop-shadow\(/);
    const splashAvatarRule = indexHtml.match(/\.splash-avatar\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(splashAvatarRule).not.toContain('border-radius: 22.37%');
    expect(splashAvatarRule).not.toMatch(/\bborder:/);
    expect(splashAvatarRule).not.toMatch(/\bbackground:/);
    expect(splashAvatarRule).not.toMatch(/opacity:\s*0\b/);
    expect(indexHtml).toMatch(/--splash-bg:\s*#0a0e1a/);
    expect(indexHtml).toContain('--splash-logo-width');
    expect(indexHtml).toMatch(/\.splash-logo\s*\{[^}]*width:\s*var\(--splash-logo-width\)/);
    expect(indexHtml).toMatch(/\.splash-top\s*\{[^}]*justify-content:\s*center/);
    expect(indexHtml).toMatch(/\.splash-codes\s*\{[^}]*width:\s*3\.08em/);
    expect(indexHtml).not.toContain('clip-path: inset(0 100% 0 0)');
    expect(indexHtml).toContain('@keyframes splashEnter');
    expect(indexHtml).not.toContain('@keyframes typeOut');
    for (const removed of ['glitchIn', 'avatarBoot', 'crownBoot', 'dotAppear', 'revealCodes', 'fadeUp']) {
      expect(indexHtml).not.toContain(`@keyframes ${removed}`);
    }
    const stageMatch = indexHtml.match(/<div class="splash-stage">([\s\S]*?)<div class="splash-beam"><\/div>/);
    expect(stageMatch?.[1]).toBeTruthy();
    for (const cls of ['splash-avatar-wrap', 'splash-logo', 'splash-im', 'splash-dot', 'splash-codes', 'splash-sub', 'splash-pro-pill']) {
      expect(stageMatch![1]).toContain(cls);
    }
  });

  it('runs one unified zero-delay splash entrance (<=0.25s) and routes cold mobile vs warm/web exit timing through html-splash', () => {
    const htmlSplashSource = readFileSync(resolve(__dirname, '../src/html-splash.ts'), 'utf8');
    const appDelegateSource = readFileSync(resolve(__dirname, '../ios/App/App/AppDelegate.swift'), 'utf8');
    const mainActivitySource = readFileSync(resolve(__dirname, '../android/app/src/main/java/com/im/codes/MainActivity.java'), 'utf8');
    const proguardSource = readFileSync(resolve(__dirname, '../android/app/proguard-rules.pro'), 'utf8');

    expect(indexHtml).toMatch(/\.splash-stage\s*\{[^}]*animation:\s*splashEnter 0\.16s ease-out both/);
    expect(indexHtml).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.splash-stage\s*\{[^}]*animation:\s*none;/);
    for (const cls of ['splash-avatar', 'splash-pro-crown', 'splash-logo-pro-crown', 'splash-im', 'splash-dot', 'splash-codes', 'splash-sub', 'splash-pro-pill']) {
      const rule = indexHtml.match(new RegExp(`\\.${cls}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
      expect(rule, `.${cls} must not hide independently`).not.toMatch(/opacity:\s*0\b/);
      expect(rule, `.${cls} must not animate independently`).not.toMatch(/\banimation:/);
    }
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

    expect(indexHtml).not.toContain('html.splash-skip #splash');

    // iOS WKWebContent termination recovery + Jetsam warm-launch detection inject warm restore atDocumentStart before initial load
    expect(appDelegateSource).toContain('class IMCodesBridgeViewController: CAPBridgeViewController');
    expect(appDelegateSource).toContain('prepareWebViewBeforeInitialLoad');
    expect(appDelegateSource).toContain('struct WarmLaunchDetectionPolicy');
    expect(appDelegateSource).toContain('recordBackgroundEnterForWarmLaunch');
    expect(appDelegateSource).toContain('clearBackgroundEnterForActiveSession');
    expect(appDelegateSource).toContain('recordCleanTerminationForWarmLaunch');
    expect(appDelegateSource).toContain('window.__imcodesSplashWarmRestore = true;');
    expect(appDelegateSource).toContain('installWarmRestoreUserScriptIfNeeded');
    expect(appDelegateSource).toContain('guard installedWebView !== webView else { return }');

    // iOS background wakes (e.g. remote-notification) must keep warm-launch state read-only until handleSceneDidBecomeActive
    const didFinishMatch = appDelegateSource.match(/func application\(_ application: UIApplication, didFinishLaunchingWithOptions[\s\S]*?\n    \}/)?.[0] ?? '';
    expect(didFinishMatch).toBeTruthy();
    expect(didFinishMatch).not.toContain('resolveLaunchedAsWarmRestore');
    expect(didFinishMatch).not.toContain('consumeLaunchedAsWarmRestore');
    expect(didFinishMatch).not.toContain('clearBackgroundEnterForActiveSession');
    expect(appDelegateSource).toContain('peekLaunchedAsWarmRestore');
    const didBecomeActiveMatch = appDelegateSource.match(/func handleSceneDidBecomeActive\([\s\S]*?\n    \}/)?.[0] ?? '';
    expect(didBecomeActiveMatch).toContain('resolveLaunchedAsWarmRestore()');
    expect(didBecomeActiveMatch).toContain('clearBackgroundEnterForActiveSession()');
    expect(didBecomeActiveMatch.indexOf('resolveLaunchedAsWarmRestore()')).toBeLessThan(
      didBecomeActiveMatch.indexOf('clearBackgroundEnterForActiveSession()'),
    );
    const clearBgMatch = appDelegateSource.match(/static func clearBackgroundEnterForActiveSession\([\s\S]*?\n    \}/)?.[0] ?? '';
    expect(clearBgMatch).toContain('removeObject(forKey: lastBackgroundAtDefaultsKey)');
    expect(clearBgMatch).toContain('set(false, forKey: cleanTerminatedDefaultsKey)');

    const mainStoryboard = readFileSync(resolve(__dirname, '../ios/App/App/Base.lproj/Main.storyboard'), 'utf8');
    expect(mainStoryboard).toContain('customClass="IMCodesBridgeViewController"');

    // Android registers SplashWarmRestorePlugin BEFORE super.onCreate() so __imcodesAndroidSplashBridge is installed in Plugin.load() prior to Bridge.loadWebView()
    expect(mainActivitySource).toContain('if (savedInstanceState != null)');
    expect(mainActivitySource).toContain('consumeBackgroundWarmRestore');
    expect(mainActivitySource).toContain('isWarmRestoreLaunch');
    expect(mainActivitySource).toContain('SplashWarmRestorePlugin');
    expect(mainActivitySource).toContain('__imcodesAndroidSplashBridge');
    const onCreateMatch = mainActivitySource.match(/protected void onCreate\(Bundle savedInstanceState\)\s*\{[\s\S]*?\n    \}/)?.[0] ?? '';
    expect(onCreateMatch).toContain('registerPlugin(SplashWarmRestorePlugin.class)');
    expect(onCreateMatch.indexOf('registerPlugin(SplashWarmRestorePlugin.class)')).toBeLessThan(
      onCreateMatch.indexOf('super.onCreate(savedInstanceState)'),
    );
    expect(onCreateMatch.slice(onCreateMatch.indexOf('super.onCreate(savedInstanceState)'))).not.toContain('addJavascriptInterface');
    expect(proguardSource).toContain('-keep class com.im.codes.MainActivity$SplashBridge { *; }');
    expect(proguardSource).toContain('-keep class com.im.codes.MainActivity$SplashWarmRestorePlugin { *; }');
  });

  it('switches owned servers in-app without page reloads or splash flags', () => {
    expect(appSource).not.toContain('imcodes:fast-server-switch-splash');
    expect(appSource).not.toContain('markFastServerSwitchSplash');
    const handleSelectServerMatch = appSource.match(/const handleSelectServer = use(?:Stable)?Callback\([\s\S]*?\n\s*\}(?:,\s*\[[^\]]*\])?\);/);
    expect(handleSelectServerMatch?.[0]).toBeTruthy();
    expect(handleSelectServerMatch?.[0]).not.toContain('window.location.reload()');
  });

  it('uses a dynamic light mobile native surface while preserving the Mac host surface', () => {
    const swift = readFileSync(resolve(__dirname, '../ios/App/App/AppDelegate.swift'), 'utf8');
    const appearance = swift.slice(swift.indexOf('private func configureMacHostAppearance'), swift.indexOf('private func captureResumeSnapshotIfNeeded'));
    expect(appearance).toContain('Self.currentMacHostFlags().isMacDesktop');
    expect(appearance).toContain('? Self.macHostBackgroundColor');
    expect(appearance).toContain('UIColor { traits in');
    expect(appearance).toContain('traits.userInterfaceStyle == .dark');
    expect(appearance).toContain('UIColor(red: 248 / 255, green: 250 / 255, blue: 252 / 255, alpha: 1)');
    expect(appearance).toContain('targetWebView.underPageBackgroundColor = bg');
  });

  it('waits for startup readiness before beginning the splash exit', () => {
    expect(appSource).toContain('The HTML splash masks JS/native startup work');
    expect(appSource).toMatch(/if \(!nativeUiReady && !nativeCallback\) return/);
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

    const runBootstrap = (stored: string | null, appTheme: string | null = 'dark') => {
      const classes = new Set<string>();
      const metaAttrs: Record<string, string> = { content: '#f8fafc' };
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
          getItem: (key: string) => (
            key === 'imcodes_pro_theme_unlocked'
              ? stored
              : (key === 'imcodes_app_theme' ? appTheme : null)
          ),
        },
      };
      new Function('window', 'document', bootstrapCode)(fakeWindow, fakeDocument);
      return { classes, themeColor: metaAttrs.content };
    };

    const defaultLightRes = runBootstrap(null, null);
    expect(defaultLightRes.classes.has('pro-unlocked')).toBe(false);
    expect(defaultLightRes.themeColor).toBe('#f8fafc');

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

  it('keeps the Capacitor androidBridge intact when inline scripts run in browser global scope', () => {
    const headScript = indexHtml.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/head>/)?.[1] ?? '';
    const bodyScript = indexHtml.match(/<div id="splash">[\s\S]*?<\/div>\s*<script>\s*([\s\S]*?)<\/script>/)?.[1] ?? '';
    expect(headScript).not.toContain('splash-skip');
    expect(bodyScript).toBe('');

    function runGlobalScripts(warmRestore: boolean) {
      const classes = new Set<string>();
      const dataset: Record<string, string> = {};
      let splashRemoved = false;
      let consumePending = warmRestore;
      const originalBridge = { postMessage: () => 'native bridge intact' };
      const document = {
        documentElement: {
          classList: {
            add: (name: string) => classes.add(name),
            contains: (name: string) => classes.has(name),
          },
          dataset,
        },
        querySelector: () => null,
        getElementById: (id: string) => (
          id === 'splash' && !splashRemoved
            ? { remove: () => { splashRemoved = true; } }
            : null
        ),
      };
      const sandbox: Record<string, unknown> = {
        document,
        navigator: { userAgent: 'Mozilla/5.0 Android' },
        Capacitor: { isNativePlatform: () => true },
        androidBridge: originalBridge,
        __imcodesAndroidSplashBridge: warmRestore
          ? {
              consumeWarmRestore: () => {
                if (!consumePending) return false;
                consumePending = false;
                return true;
              },
            }
          : undefined,
        localStorage: { getItem: () => null },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        performance: { now: () => 42, getEntriesByType: () => [] },
        matchMedia: () => ({ matches: false }),
      };
      sandbox.window = sandbox;
      const initialGlobals = new Set(Object.keys(sandbox));

      vm.runInNewContext(headScript, sandbox);
      vm.runInNewContext(bodyScript, sandbox);

      const unexpectedGlobals = Object.keys(sandbox).filter((key) => (
        !initialGlobals.has(key)
        && key !== '__imcodesSplashFirstPaintMs'
        && key !== '__imcodesSplashWarmRestore'
      ));
      return { sandbox, originalBridge, classes, dataset, splashRemoved, unexpectedGlobals, consumePending };
    }

    const coldLaunch = runGlobalScripts(false);
    expect(coldLaunch.sandbox.androidBridge).toBe(coldLaunch.originalBridge);
    expect((coldLaunch.sandbox.androidBridge as { postMessage: () => string }).postMessage()).toBe('native bridge intact');
    expect(coldLaunch.unexpectedGlobals).toEqual([]);
    expect(coldLaunch.classes.has('splash-skip')).toBe(false);
    expect(coldLaunch.splashRemoved).toBe(false);

    const warmRestore = runGlobalScripts(true);
    expect(warmRestore.sandbox.androidBridge).toBe(warmRestore.originalBridge);
    expect((warmRestore.sandbox.androidBridge as { postMessage: () => string }).postMessage()).toBe('native bridge intact');
    expect(warmRestore.unexpectedGlobals).toEqual([]);
    expect(warmRestore.consumePending).toBe(false);
    expect(warmRestore.classes.has('splash-skip')).toBe(false);
    expect(warmRestore.dataset.imcodesSplashSkip).toBeUndefined();
    expect(warmRestore.sandbox.__imcodesSplashWarmRestore).toBe(true);
    expect(warmRestore.splashRemoved).toBe(false);
  });

  it('retains the logo before UI commit on every entry while preserving warm restore timing', async () => {
    const { resolveSplashExitTiming } = await import('../src/html-splash.js');
    const headScriptMatch = indexHtml.match(/<script>\s*([\s\S]*?)<\/script>\s*<\/head>/);
    const bodyScriptMatch = indexHtml.match(/<div id="splash">[\s\S]*?<\/div>\s*<script>\s*([\s\S]*?)<\/script>/);
    const headScript = headScriptMatch?.[1] ?? '';
    const bodyScript = bodyScriptMatch?.[1] ?? '';
    expect(headScript).not.toContain('splash-skip');
    expect(bodyScript).toBe('');
    expect(indexHtml).not.toContain('splashEl.remove');

    function runPrePaintScripts(opts: {
      isNativeCap?: boolean;
      isMacDesktop?: boolean;
      imcodesDesktop?: boolean;
      userAgent?: string;
      warmRestore?: boolean;
      androidConsumeOnce?: boolean;
      sessionColdBooted?: string | null;
      navType?: string;
      throwStorage?: boolean;
      throwDataset?: boolean;
    }) {
      const classes = new Set<string>();
      const dataset: Record<string, string> = {};
      const sessionData: Record<string, string> = {};
      if (opts.sessionColdBooted != null) {
        sessionData.imcodes_splash_cold_booted = opts.sessionColdBooted;
      }
      let splashRemoved = false;
      let androidPending = Boolean(opts.androidConsumeOnce);

      const docEl: Record<string, unknown> = {
        classList: {
          add: (c: string) => classes.add(c),
          contains: (c: string) => classes.has(c),
        },
      };
      if (opts.throwDataset) {
        Object.defineProperty(docEl, 'dataset', {
          get() {
            throw new DOMException('restricted', 'SecurityError');
          },
        });
      } else {
        docEl.dataset = dataset;
      }

      const fakeDocument = {
        documentElement: docEl,
        querySelector: () => null,
        getElementById: (id: string) => (
          id === 'splash' && !splashRemoved
            ? { remove: () => { splashRemoved = true; } }
            : null
        ),
      };

      const fakeWindow: Record<string, unknown> = {
        navigator: { userAgent: opts.userAgent ?? 'Mozilla/5.0' },
        Capacitor: opts.isNativeCap ? { isNativePlatform: () => true } : undefined,
        __IMCODES_NATIVE_HOST__: opts.isMacDesktop ? { isMacDesktop: true } : undefined,
        imcodesDesktop: opts.imcodesDesktop ? {} : undefined,
        __imcodesSplashWarmRestore: opts.warmRestore,
        __imcodesAndroidSplashBridge: opts.androidConsumeOnce !== undefined
          ? {
              consumeWarmRestore: () => {
                if (!androidPending) return false;
                androidPending = false;
                return true;
              },
            }
          : undefined,
        performance: {
          now: () => 42,
          getEntriesByType: () => (opts.navType ? [{ type: opts.navType }] : []),
        },
      };
      if (opts.throwStorage) {
        Object.defineProperty(fakeWindow, 'sessionStorage', {
          get() {
            throw new DOMException('restricted', 'SecurityError');
          },
        });
      } else {
        fakeWindow.sessionStorage = {
          getItem: (k: string) => sessionData[k] ?? null,
          setItem: (k: string, v: string) => { sessionData[k] = v; },
        };
      }

      new Function('window', 'document', headScript)(fakeWindow, fakeDocument);
      new Function('window', 'document', bodyScript)(fakeWindow, fakeDocument);

      return {
        skipped: classes.has('splash-skip'),
        splashRemoved,
        datasetSkip: opts.throwDataset ? undefined : dataset.imcodesSplashSkip,
        androidPending,
        sessionData,
        fakeWindow,
        fakeDocument,
      };
    }

    // 1. Mobile native genuine cold launch -> keep #splash visible for 2000ms animation
    const coldMobile = runPrePaintScripts({ isNativeCap: true, navType: 'navigate' });
    expect(coldMobile.skipped).toBe(false);
    expect(coldMobile.splashRemoved).toBe(false);
    expect(coldMobile.datasetSkip).toBeUndefined();

    // 2. iOS Jetsam recovery retains the cover and carries immediate-exit timing to App.
    const iosWarm = runPrePaintScripts({ isNativeCap: true, warmRestore: true, navType: 'navigate' });
    expect(iosWarm.skipped).toBe(false);
    expect(iosWarm.splashRemoved).toBe(false);
    expect(iosWarm.datasetSkip).toBeUndefined();
    expect(iosWarm.fakeWindow.__imcodesSplashWarmRestore).toBe(true);
    expect(resolveSplashExitTiming({
      isNativeMobile: true,
      win: iosWarm.fakeWindow as never,
      doc: iosWarm.fakeDocument as never,
    })).toEqual({ minPaintMs: 0, exitMs: 0, immediate: true });
    expect(iosWarm.fakeWindow.__imcodesSplashWarmRestore).toBeUndefined();

    // 3. Android single-consume SplashBridge -> cached so html-splash.ts also sees warm restore (no 2000ms race!)
    const androidWarm = runPrePaintScripts({ isNativeCap: true, androidConsumeOnce: true, navType: 'navigate' });
    expect(androidWarm.skipped).toBe(false);
    expect(androidWarm.splashRemoved).toBe(false);
    expect(androidWarm.androidPending).toBe(false);
    expect(androidWarm.fakeWindow.__imcodesSplashWarmRestore).toBe(true);
    expect(resolveSplashExitTiming({
      isNativeMobile: true,
      win: androidWarm.fakeWindow as never,
      doc: androidWarm.fakeDocument as never,
    })).toEqual({ minPaintMs: 0, exitMs: 0, immediate: true });

    // 4. Reloads retain the cover until UI commits.
    const sessionReload = runPrePaintScripts({ isNativeCap: true, sessionColdBooted: '1', navType: 'navigate' });
    expect(sessionReload.skipped).toBe(false);
    expect(sessionReload.splashRemoved).toBe(false);
    const navReload = runPrePaintScripts({ isNativeCap: true, navType: 'reload' });
    expect(navReload.skipped).toBe(false);
    expect(navReload.splashRemoved).toBe(false);

    // 5. Desktop entries also retain the cover before UI commits.
    expect(runPrePaintScripts({ isNativeCap: false }).splashRemoved).toBe(false);
    expect(runPrePaintScripts({ isNativeCap: true, isMacDesktop: true }).splashRemoved).toBe(false);
    expect(runPrePaintScripts({ isNativeCap: false, imcodesDesktop: true }).splashRemoved).toBe(false);

    // 6. Restricted storage/dataset getters -> never throw, degrade gracefully
    const restrictedCold = runPrePaintScripts({ isNativeCap: true, throwStorage: true, throwDataset: true });
    expect(restrictedCold.skipped).toBe(false);
    expect(restrictedCold.splashRemoved).toBe(false);
    const restrictedWarm = runPrePaintScripts({ isNativeCap: true, warmRestore: true, throwStorage: true, throwDataset: true });
    expect(restrictedWarm.skipped).toBe(false);
    expect(restrictedWarm.splashRemoved).toBe(false);
  });
});
