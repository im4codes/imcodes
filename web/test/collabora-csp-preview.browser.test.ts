// @vitest-environment node
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_CSP_DIRECTIVES, buildAppContentSecurityPolicy } from '../../shared/app-content-security-policy.js';
import { resolveCollaboraExternalCspOrigin } from '../../shared/office-engine.js';
import { nodeBuiltinBrowserStubPlugin } from './helpers/esbuild-browser-stubs.js';

describe('Collabora external-origin CSP & OfficePreview real Chromium lifecycle', () => {
  it('blocks unpermitted cross-origin Collabora frame under base CSP and allows + loads + recovers under dynamic frame-src CSP', { timeout: 60000 }, async () => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    if (!existsSync(chromium.executablePath())) {
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const officePreviewPath = resolve(webDir, 'src/components/OfficePreview.tsx');

    const compiled = await build({
      absWorkingDir: webDir,
      stdin: {
        contents: `
          import { render } from 'preact';
          import i18next from 'i18next';
          import { initReactI18next } from 'react-i18next';
          import OfficePreview from ${JSON.stringify(officePreviewPath)};

          i18next.use(initReactI18next).init({
            lng: 'en',
            resources: { en: { translation: {
              'fileBrowser.officePreview.unavailable': 'Office preview unavailable',
              'fileBrowser.officePreview.retry': 'Retry',
              'fileBrowser.officePreview.openInOffice': 'Open',
              'fileBrowser.officePreview.editInOffice': 'Edit',
              'fileBrowser.officePreview.switchToPreview': 'Preview',
              'fileBrowser.officePreview.fullscreen': 'Fullscreen',
              'fileBrowser.officePreview.exitFullscreen': 'Exit Fullscreen',
              'fileBrowser.officePreview.download': 'Download',
              'fileBrowser.officePreview.collaboraFallback': 'Fallback',
            } } },
          });

          window.__mountCollaboraPreview = () => {
            const events = [];
            window.__events = events;
            render(
              <OfficePreview
                cloudDocId="cdoc_csp"
                path="Spec.pptx"
                mimeType="application/vnd.openxmlformats-officedocument.presentationml.presentation"
                onOnlyOfficeOpened={(info) => events.push({ type: 'opened', info })}
              />,
              document.getElementById('root'),
            );
          };
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: {
        react: 'preact/compat',
        'react-dom': 'preact/compat',
        'react/jsx-runtime': 'preact/jsx-runtime',
      },
      plugins: [nodeBuiltinBrowserStubPlugin()],
    });
    const bundleJs = compiled.outputFiles[0]!.text;

    const collaboraPublicUrl = 'http://collabora-cdn.test/collabora';
    const appOrigin = 'http://app.test';
    const cspOrigin = resolveCollaboraExternalCspOrigin({
      OFFICE_ENGINE: 'collabora',
      COLLABORA_PUBLIC_URL: collaboraPublicUrl,
      SERVER_URL: appOrigin,
    });
    expect(cspOrigin).toBe('http://collabora-cdn.test');

    const baseCsp = buildAppContentSecurityPolicy();
    const externalFrameCsp = buildAppContentSecurityPolicy({
      ...APP_CSP_DIRECTIVES,
      'frame-src': ["'self'", cspOrigin!],
    });

    const browser = await chromium.launch({ headless: true });
    try {
      // 1. Base CSP without external frame-src blocks cross-origin Collabora frame submission
      {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.route('http://app.test/**', async (route) => {
          const url = route.request().url();
          if (url.endsWith('/index.html')) {
            await route.fulfill({
              status: 200,
              headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': baseCsp },
              body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
            });
            return;
          }
          if (url.endsWith('/bundle.js')) {
            await route.fulfill({ status: 200, contentType: 'application/javascript', body: bundleJs });
            return;
          }
          if (url.includes('/api/onlyoffice/status')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ enabled: true, engine: 'collabora', publicUrl: collaboraPublicUrl }),
            });
            return;
          }
          if (url.includes('/onlyoffice/config')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                enabled: true,
                engine: 'collabora',
                role: 'editor',
                allowDownload: true,
                mode: 'edit',
                publicUrl: collaboraPublicUrl,
                fileType: 'pptx',
                documentType: 'slide',
                wopiSrc: 'http://app.test/api/wopi/files/cd_cdoc_csp',
                wopiAccessToken: 'tok_csp_1',
                wopiAccessTokenTtl: Date.now() + 3600_000,
                collaboraUrl: `${collaboraPublicUrl}/browser/deadbeef/cool.html?WOPISrc=test`,
              }),
            });
            return;
          }
          await route.fulfill({ status: 404, body: '' });
        });
        await page.route('http://collabora-cdn.test/**', async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: '<!doctype html><html><body>Collabora Frame</body></html>',
          });
        });

        await page.goto('http://app.test/index.html');
        const violation = await page.evaluate(async () => {
          const p = new Promise<string>((resolveViolation) => {
            window.addEventListener('securitypolicyviolation', (e) => {
              resolveViolation(e.violatedDirective);
            }, { once: true });
          });
          (window as unknown as { __mountCollaboraPreview: () => void }).__mountCollaboraPreview();
          return await p;
        });
        expect(violation).toBe('frame-src');
        await context.close();
      }

      // 2. Dynamic frame-src CSP allows cross-origin Collabora frame, surfaces Failed -> Retry, and delivers Document_Loaded cleanly
      {
        const context = await browser.newContext();
        const page = await context.newPage();
        let frameAttempt = 0;
        const violations: string[] = [];

        await page.route('http://app.test/**', async (route) => {
          const url = route.request().url();
          if (url.endsWith('/index.html')) {
            await route.fulfill({
              status: 200,
              headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': externalFrameCsp },
              body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
            });
            return;
          }
          if (url.endsWith('/bundle.js')) {
            await route.fulfill({ status: 200, contentType: 'application/javascript', body: bundleJs });
            return;
          }
          if (url.includes('/api/onlyoffice/status')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ enabled: true, engine: 'collabora', publicUrl: collaboraPublicUrl }),
            });
            return;
          }
          if (url.includes('/onlyoffice/config')) {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({
                enabled: true,
                engine: 'collabora',
                role: 'editor',
                allowDownload: true,
                mode: 'edit',
                publicUrl: collaboraPublicUrl,
                fileType: 'pptx',
                documentType: 'slide',
                wopiSrc: 'http://app.test/api/wopi/files/cd_cdoc_csp',
                wopiAccessToken: 'tok_csp_2',
                wopiAccessTokenTtl: Date.now() + 3600_000,
                collaboraUrl: `${collaboraPublicUrl}/browser/deadbeef/cool.html?WOPISrc=test`,
              }),
            });
            return;
          }
          await route.fulfill({ status: 404, body: '' });
        });

        await page.route('http://collabora-cdn.test/**', async (route) => {
          frameAttempt += 1;
          const statusMsg = frameAttempt === 1 ? 'Failed' : 'Document_Loaded';
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: `<!doctype html><html><body><script>
              window.parent.postMessage(JSON.stringify({
                MessageId: 'App_LoadingStatus',
                Values: { Status: '${statusMsg}' }
              }), '*');
            </script></body></html>`,
          });
        });

        await page.goto('http://app.test/index.html');
        await page.evaluate(() => {
          window.addEventListener('securitypolicyviolation', (e) => {
            (window as unknown as { __cspViolations?: string[] }).__cspViolations ??= [];
            (window as unknown as { __cspViolations: string[] }).__cspViolations.push(e.violatedDirective);
          });
          (window as unknown as { __mountCollaboraPreview: () => void }).__mountCollaboraPreview();
        });

        // Attempt 1 receives Status=Failed -> error UI + Retry button appear
        await page.waitForSelector('[data-testid="onlyoffice-script-error"]', { timeout: 10000 });
        await page.click('[data-testid="onlyoffice-error-retry-btn"]');

        // Attempt 2 receives Document_Loaded -> opened callback fires cleanly with 0 CSP violations
        await page.waitForFunction(() => {
          const evs = (window as unknown as { __events?: Array<{ type: string }> }).__events ?? [];
          return evs.some((e) => e.type === 'opened');
        }, undefined, { timeout: 10000 });

        const collectedViolations = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        );
        violations.push(...collectedViolations);
        expect(violations).toEqual([]);
        expect(frameAttempt).toBe(2);
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
});
