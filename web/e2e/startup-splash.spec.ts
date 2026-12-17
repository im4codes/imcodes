import { expect, test } from '@playwright/test';
import { APP_THEME_STORAGE_KEY } from '../../shared/theme.js';
import { REMOTE_DESKTOP_NATIVE_STEP_UP_PATH } from '../../shared/remote-desktop-access.js';

for (const theme of ['light', 'dark']) {
  test(`warm ${theme} entry keeps logo while JS is delayed, then reveals committed UI`, async ({ page }) => {
    await page.addInitScript(({ theme, themeKey }) => {
      localStorage.setItem(themeKey, theme);
      localStorage.setItem('imcodes_lang', 'ja');
      sessionStorage.setItem('imcodes_splash_cold_booted', '1');
      (window as Window & { __imcodesSplashWarmRestore?: boolean }).__imcodesSplashWarmRestore = true;
      const observer = new MutationObserver(() => {
        if (!document.getElementById('splash') && document.getElementById('app')) {
          document.documentElement.dataset.childrenAtSplashRemoval = String(document.getElementById('app')!.childElementCount);
          observer.disconnect();
        }
      });
      observer.observe(document, { childList: true, subtree: true });
    }, { theme, themeKey: APP_THEME_STORAGE_KEY });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/assets/index-*.js', async (route) => { await blocked; await route.continue(); });
    await page.route('**/api/**', (route) => route.fulfill({ status: 401, json: { error: 'unauthorized' } }));
    const locales: string[] = [];
    page.on('request', (req) => {
      if (/\/assets\/(?:zh-CN|zh-TW|es|ru|ja|ko)-.*\.js/.test(req.url())) locales.push(req.url());
    });
    await page.goto('/', { waitUntil: 'commit' });
    try {
      await expect(page.locator('#splash')).toBeVisible();
      await expect(page.locator('#app')).toBeEmpty();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      expect(await page.locator('#splash').evaluate((el) => getComputedStyle(el).backgroundColor))
        .toBe(theme === 'light' ? 'rgb(248, 250, 252)' : 'rgb(10, 14, 26)');
      const bodyChannels = await page.locator('body').evaluate((el) =>
        getComputedStyle(el).backgroundColor.match(/\d+/g)!.slice(0, 3).map(Number));
      expect(bodyChannels.every((channel) => theme === 'light' ? channel > 200 : channel < 60)).toBe(true);
    } finally { release(); }
    await expect(page.locator('#splash')).toHaveCount(0);
    await expect(page.locator('#app')).not.toBeEmpty();
    expect(Number(await page.locator('html').getAttribute('data-children-at-splash-removal'))).toBeGreaterThan(0);
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
    expect(locales.length).toBeGreaterThan(0);
    expect(locales.every((url) => /\/ja-/.test(url))).toBe(true);
  });
}

for (const route of [
  '/remote-desktop/access',
  '/?remoteDesktopServer=startup-browser-server',
  '/?remoteDesktopWall=1',
  '/?cloudDocs=1',
  '/?machineTerminal=startup-browser-server',
  `${REMOTE_DESKTOP_NATIVE_STEP_UP_PATH}?challengeId=${'A'.repeat(43)}`,
]) {
  test(`lazy direct entry commits UI and releases the cover: ${route}`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('imcodes_lang', 'en'));
    await page.route('**/api/**', (request) => request.fulfill({ status: 401, json: { error: 'unauthorized' } }));
    await page.goto(route);
    await expect(page.locator('#app')).not.toBeEmpty();
    await expect(page.locator('#splash')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}
