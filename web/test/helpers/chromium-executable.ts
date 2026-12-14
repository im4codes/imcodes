import { existsSync } from 'node:fs';

/**
 * Resolves a real Chromium executable for browser integration tests across
 * env overrides, Playwright-managed downloads, macOS Chrome, and Linux Chrome/Chromium.
 */
export function resolveChromiumExecutable(chromiumPkg: typeof import('playwright').chromium): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  const bundled = chromiumPkg.executablePath();
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'darwin') {
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(systemChrome)) return systemChrome;
  }
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
