/**
 * @vitest-environment jsdom
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { FloatingPanel } from '../src/components/FloatingPanel.js';
import { AuditFindings } from '../src/components/AuditFindings.js';
import { IssueQueue } from '../src/components/IssueQueue.js';
import { GettingStarted } from '../src/components/GettingStarted.js';
import { LinuxDesktopManualInstallDialog } from '../src/components/LinuxDesktopManualInstallDialog.js';

const WEB_ROOT = path.resolve(import.meta.dirname, '..');

function collectTsxFiles(): string[] {
  const dirs = ['src/components', 'src/pages'];
  const files: string[] = [path.join(WEB_ROOT, 'src/app.tsx')];
  for (const dir of dirs) {
    const abs = path.join(WEB_ROOT, dir);
    for (const entry of fs.readdirSync(abs)) {
      if (entry.endsWith('.tsx')) files.push(path.join(abs, entry));
    }
  }
  return files;
}

describe('inline theme tokens and dark-mode fallback preservation', () => {
  afterEach(() => {
    cleanup();
  });

  it('uses only declared CSS custom properties in TSX files and keeps dark :root tokens non-conflicting', () => {
    const darkCss = fs.readFileSync(path.join(WEB_ROOT, 'src/styles.css'), 'utf8');
    const lightCss = fs.readFileSync(path.join(WEB_ROOT, 'src/styles-light.css'), 'utf8');

    const rootVars = new Map<string, string>();
    const rootBlock = darkCss.match(/:root\s*\{([\s\S]*?)\}/);
    expect(rootBlock).not.toBeNull();
    for (const m of rootBlock![1].matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
      rootVars.set(m[1], m[2].trim());
    }

    const allDeclared = new Set<string>([
      ...[...darkCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
      ...[...lightCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
    ]);
    const runtimeVars = new Set([
      '--vvh',
      '--sat',
      '--sab',
      '--sal',
      '--sar',
      '--safe-area-inset-top',
      '--safe-area-inset-bottom',
      '--imcodes-ui-vw',
      '--imcodes-ui-dvh',
      '--imcodes-global-font-delta',
    ]);

    const undeclared: string[] = [];
    const lightTokensInDarkRoot: string[] = [];
    const invalidHexConcat: string[] = [];

    for (const file of collectTsxFiles()) {
      const rel = path.relative(WEB_ROOT, file);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, idx) => {
        for (const m of line.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)) {
          const name = m[1];
          if (!allDeclared.has(name) && !runtimeVars.has(name)) {
            undeclared.push(`${rel}:${idx + 1}: ${name}`);
          }
          if (name.startsWith('--light-') && rootVars.has(name)) {
            lightTokensInDarkRoot.push(`${rel}:${idx + 1}: ${name}`);
          }
        }
        if (/var\(--[^)]+\)[0-9a-fA-F]{2}\b/.test(line)) {
          invalidHexConcat.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(undeclared).toEqual([]);
    expect(lightTokensInDarkRoot).toEqual([]);
    expect(invalidHexConcat).toEqual([]);

    // FloatingPanel dark :root chrome values remain exact matches to its fallbacks
    expect(rootVars.get('--chrome-panel')).toBe('#12161c');
    expect(rootVars.get('--chrome-panel-2')).toBe('#181c22');
  });

  it('FloatingPanel inline styles reference theme tokens while preserving exact dark fallbacks', () => {
    const { getByTestId } = render(
      <FloatingPanel id="test-panel" title="Panel Title" onClose={() => {}}>
        <div>body</div>
      </FloatingPanel>,
    );
    const panel = getByTestId('floating-panel-test-panel');
    const panelStyle = panel.getAttribute('style') ?? '';
    expect(panelStyle).toContain('var(--chrome-panel, #12161c)');
    expect(panelStyle).toContain('var(--light-border, rgba(255, 255, 255, 0.16))');

    const titlebar = panel.querySelector('.floating-panel-titlebar');
    const tbStyle = titlebar?.getAttribute('style') ?? '';
    expect(tbStyle).toContain('var(--chrome-panel-2, #181c22)');
    expect(tbStyle).toContain('var(--light-border, rgba(255, 255, 255, 0.12))');

    const titleSpan = titlebar?.querySelector('span');
    expect(titleSpan?.getAttribute('style') ?? '').toContain('var(--light-text-muted, #94a3b8)');
  });

  it('AuditFindings uses --light-* tokens with exact dark-mode fallbacks', () => {
    const { container } = render(
      <AuditFindings
        findings={[
          { round: 1, type: 'finding', agent: 'auditor', content: 'Bug found', timestamp: 1700000000000 },
        ]}
      />,
    );
    const card = container.querySelector('.audit-card--finding');
    const cardStyle = card?.getAttribute('style') ?? '';
    expect(cardStyle).toContain('var(--light-danger-bg, #1a0a0a)');

    const agent = card?.querySelector('.audit-card__agent');
    expect(agent?.getAttribute('style') ?? '').toContain('var(--light-danger, #f87171)');

    const badge = card?.querySelector('.badge');
    const badgeStyle = badge?.getAttribute('style') ?? '';
    expect(badgeStyle).toContain('var(--light-danger-bg, #450a0a)');
    expect(badgeStyle).toContain('var(--light-danger, #f87171)');
  });

  it('IssueQueue uses valid --light-* tokens without hex-alpha interpolation on CSS vars', () => {
    const { container } = render(
      <IssueQueue
        currentIssueId="1"
        completedIssues={[{ id: '2', success: true }]}
        issues={[
          { id: '1', title: 'Fix theme', priority: 1, labels: ['ui'], url: '' },
          { id: '2', title: 'Done item', priority: 3, labels: [], url: '' },
          { id: '3', title: 'Queued item', priority: 0, labels: [], url: '' },
        ]}
      />,
    );
    const currentCard = container.querySelector('.issue-card--current');
    expect(currentCard?.getAttribute('style') ?? '').toContain('var(--light-bg-elevated, #0a0f1a)');

    const html = container.innerHTML;
    expect(html).toContain('var(--light-text-muted, #94a3b8)');
    expect(html).toContain('var(--light-bg-elevated, #0a0a0f)');
    expect(html).not.toMatch(/var\(--[^)]+\)[0-9a-fA-F]{2}/);
  });

  it('GettingStarted and LinuxDesktopManualInstallDialog use declared --light-* tokens', () => {
    const gs = render(
      <GettingStarted
        keys={[{ id: 'k1', label: 'default', createdAt: 1700000000000, revokedAt: null } as never]}
        onKeyCreated={() => {}}
        onDeviceAppeared={() => {}}
      />,
    );
    expect(gs.container.innerHTML).toContain('var(--light-text-muted, #94a3b8)');
    expect(gs.container.innerHTML).toContain('var(--light-text, #e2e8f0)');

    const dlg = render(
      <LinuxDesktopManualInstallDialog
        machine={{
          serverId: 'srv-1',
          name: 'linux-box',
          online: true,
          capabilities: [],
        } as never}
        onClose={() => {}}
      />,
    );
    const dlgHtml = dlg.container.innerHTML;
    expect(dlgHtml).toContain('var(--light-text, #e2e8f0)');
    expect(dlgHtml).toContain('var(--light-text-secondary, #94a3b8)');
    expect(dlgHtml).toContain('var(--light-border,');
    expect(dlgHtml).not.toContain('--text-primary');
    expect(dlgHtml).not.toContain('--text-secondary');
    expect(dlgHtml).not.toContain('--border-color');
    expect(dlgHtml).not.toContain('--text-muted');
  });
});
