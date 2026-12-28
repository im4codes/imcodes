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
import { TaskCard } from '../src/components/TaskCard.js';
import { P2pChainStatus } from '../src/components/P2pChainStatus.js';
import { readStylesheetWithImports } from './helpers/read-css.js';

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
    const darkCss = readStylesheetWithImports(path.join(WEB_ROOT, 'src/styles.css'));
    const lightCss = readStylesheetWithImports(path.join(WEB_ROOT, 'src/styles-light.css'));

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

  it('preserves exact #RRGGBBAA alpha bytes for status badges in TaskCard and P2pChainStatus and across RepoPage/AdminPage/CronManager/SessionControls', () => {
    const cases: Array<[string, string, string]> = [
      ['planning', 'rgba(148, 163, 184, 0.133)', '#94a3b8'],
      ['design_review', 'rgba(59, 130, 246, 0.133)', '#3b82f6'],
      ['approved', 'rgba(34, 197, 94, 0.133)', '#22c55e'],
      ['failed', 'rgba(239, 68, 68, 0.133)', '#ef4444'],
      ['unknown_state', 'rgba(51, 65, 85, 0.133)', '#334155'],
    ];
    for (const [state, _rgbaPrefix, hex] of cases) {
      const { container, unmount } = render(
        <TaskCard
          task={{
            id: `t-${state}`,
            title: 'Check alpha',
            state: state as never,
            priority: 1,
            startedAt: 1700000000000,
          } as never}
        />,
      );
      const badge = container.querySelector('.badge');
      const style = badge?.getAttribute('style') ?? '';
      // jsdom normalizes #RRGGBBAA to rgba(r, g, b, a) where 0x22/255 ≈ 0.1333 and 0x44/255 ≈ 0.2667, never 0.13 or 0.27
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      expect(style).toContain(`rgba(${r}, ${g}, ${b}, 0.133)`);
      expect(style).toContain(`rgba(${r}, ${g}, ${b}, 0.267)`);
      unmount();
    }

    const p2p = render(
      <P2pChainStatus
        run={{
          id: 'r1',
          initiator_session: 'deck_app_brain',
          remaining_targets: JSON.stringify([{ session: 'deck_app_w1', mode: 'audit' }]),
          current_target_session: 'deck_app_w2',
          status: 'running',
          result_summary: null,
          error: null,
          mode_key: 'review',
        }}
        onCancel={() => {}}
      />,
    );
    const p2pHtml = p2p.container.innerHTML;
    expect(p2pHtml).toContain('rgba(250, 204, 21, 0.2)');
    expect(p2pHtml).toContain('rgba(96, 165, 250, 0.4)');
    expect(p2pHtml).toContain('rgba(250, 204, 21, 0.4)');
    expect(p2pHtml).toContain('rgba(100, 116, 139, 0.4)');

    const adminSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/pages/AdminPage.tsx'), 'utf8');
    expect(adminSrc).toContain('`${rawHex}22`');
    expect(adminSrc).toContain("background: '#3b82f622'");
    expect(adminSrc).not.toContain('rgba(74, 222, 128, 0.13)');
    expect(adminSrc).not.toContain('rgba(59, 130, 246, 0.13)');

    const repoSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/pages/RepoPage.tsx'), 'utf8');
    expect(repoSrc).toContain("bg: '#3b82f620', border: '#3b82f644'");
    expect(repoSrc).toContain("bg: '#64748b20', border: '#64748b44'");
    expect(repoSrc).toContain('`${actionStatusRawHex(status, conclusion)}${alpha}`');
    expect(repoSrc).not.toContain('rgba(59, 130, 246, 0.13)');

    const cronSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/pages/CronManager.tsx'), 'utf8');
    expect(cronSrc).toContain('borderColor: `${rawHex}44`');
    expect(cronSrc).toContain('background: `${rawHex}14`');
    expect(cronSrc).toContain('borderColor: `${rawHex}55`');
    expect(cronSrc).toContain('background: `${rawHex}12`');
    expect(cronSrc).not.toContain('rgba(74, 222, 128, 0.27)');
    expect(cronSrc).not.toContain('rgba(74, 222, 128, 0.33)');

    const controlsSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/components/SessionControls.tsx'), 'utf8');
    expect(controlsSrc).toContain('return `${P2P_SINGLE_HEX[mode]}40`;');
    expect(controlsSrc).toContain("return '#94a3b840';");
  });

  it('pairs light-mode surfaces and foreground tokens on feedback, toggle rows, and share badges without dark-mode drift', () => {
    const scSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/components/SharedContextManagementPanel.tsx'), 'utf8');
    expect(scSrc).toContain("background: 'var(--light-bg-muted, rgba(13,20,35,0.72))'");
    expect(scSrc).not.toMatch(/background:\s*'rgba\(13,\s*20,\s*35,\s*0\.72\)'/);

    const cbSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/components/RepoCallbackModal.tsx'), 'utf8');
    expect(cbSrc).toContain("? 'var(--light-danger-bg, rgba(127, 29, 29, 0.28))'");
    expect(cbSrc).toContain(": 'var(--light-bg-subtle, rgba(20, 83, 45, 0.28))'");
    expect(cbSrc).toContain("? 'var(--light-danger, #fecaca)'");
    expect(cbSrc).toContain(": 'var(--light-success, #bbf7d0)'");
    expect(cbSrc).toContain("background: isCi ? 'var(--light-danger-bg, rgba(127, 29, 29, 0.12))' : 'var(--light-bg-subtle, rgba(255, 255, 255, 0.04))'");

    const shareSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/components/DocShareDialog.tsx'), 'utf8');
    expect(shareSrc).toContain("color: 'var(--light-success, #6ee7b7)'");
    expect(shareSrc).not.toMatch(/color:\s*'#6ee7b7'/);

    const p2pCfgSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/components/P2pConfigPanel.tsx'), 'utf8');
    expect(p2pCfgSrc).toContain("color: saveError ? 'var(--light-danger, #fca5a5)' : 'var(--light-warn, #fcd34d)'");
  });
});
