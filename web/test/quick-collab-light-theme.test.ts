import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const stylesLightEntry = readFileSync(resolve(__dirname, '../src/styles-light.css'), 'utf8');
const quickCollabLight = readFileSync(resolve(__dirname, '../src/styles/light/11-quick-collab.css'), 'utf8');
const collabPart2Light = readFileSync(
  resolve(__dirname, '../src/styles/light/03-cloud-docs-nodes-collab-part2.css'),
  'utf8',
);
const lightTokens = readFileSync(
  resolve(__dirname, '../src/styles/light/01-tokens-base-chat-part1.css'),
  'utf8',
);

describe('Quick-Collab & task-mode hint keycap light theme contract', () => {
  it('imports 11-quick-collab.css from styles-light.css', () => {
    expect(stylesLightEntry).toContain('@import "./styles/light/11-quick-collab.css";');
  });

  it('scopes every selector in 11-quick-collab.css under html[data-theme="light"]', () => {
    const stripped = quickCollabLight.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectorMatches = [...stripped.matchAll(/([^{}]+)\{/g)];
    expect(selectorMatches.length).toBeGreaterThan(25);
    for (const match of selectorMatches) {
      for (const branch of match[1].split(',')) {
        const trimmed = branch.trim();
        if (!trimmed) continue;
        expect(trimmed, `Unscoped light selector: ${trimmed}`).toMatch(/^html\[data-theme="light"\]\s+/);
      }
    }
  });

  it('overrides every key Quick-Collab modal, row, input, tab, button, chip, and card selector', () => {
    const requiredSelectors = [
      '.quick-collab-modal-backdrop',
      '.quick-collab-modal-card',
      '.quick-collab-modal-header',
      '.quick-collab-modal-title',
      '.quick-collab-modal-count',
      '.quick-collab-close-btn',
      '.quick-collab-error',
      '.quick-collab-section-title',
      '.quick-collab-empty',
      '.quick-collab-server-header',
      '.quick-collab-pinned-row',
      '.quick-collab-candidate-row',
      '.quick-collab-pinned-jump',
      '.quick-collab-pinned-sub',
      '.quick-collab-candidate-sub',
      '.quick-collab-candidate-name',
      '.quick-collab-kind-badge',
      '.quick-collab-offline-tag',
      '.quick-collab-missing-tag',
      '.quick-collab-tab',
      '.quick-collab-tab.is-active',
      '.quick-collab-search-input',
      '.quick-collab-alias-input',
      '.quick-collab-btn',
      '.quick-collab-btn.is-primary',
      '.quick-collab-btn.is-danger',
      '.quick-collab-btn.is-added',
      '.quick-collab-expand-btn',
      '.quick-collab-strip-chip',
      '.quick-collab-strip-divider',
      '.quick-collab-wake-toggle',
      '.quick-collab-wake-toggle.is-active',
      '.chat-quick-collab-chip',
      '.chat-quick-collab-chip-icon',
      '.chat-quick-collab-chip.is-all',
      '.chat-quick-collab-card',
      '.chat-quick-collab-reply',
      '.chat-quick-collab-card-badge',
      '.chat-quick-collab-card-badge.is-reply',
      '.chat-quick-collab-card-badge.is-closed',
      '.chat-quick-collab-card-woke',
      '.chat-quick-collab-end-btn',
      '.chat-quick-collab-status-dot',
      '.chat-quick-collab-status-dot.is-delivered',
      '.chat-quick-collab-status-dot.is-queued',
      '.chat-quick-collab-status-dot.is-failed',
      '.chat-quick-collab-card-server',
    ];
    for (const sel of requiredSelectors) {
      expect(quickCollabLight, `Missing light override for ${sel}`).toContain(`html[data-theme="light"] ${sel}`);
    }
  });

  it('avoids dark slate surfaces and unreadable pale dark-only text hexes in 11-quick-collab.css', () => {
    const forbidden = [
      'rgba(30, 41, 59',
      'rgba(15, 23, 42, 0.85)',
      '#ddd6fe',
      '#f5f3ff',
      '#fca5a5',
      '#86efac',
      '#93c5fd',
      '#ede9fe',
      '#c4b5fd',
      '#e0f2fe',
      '#bae6fd',
      '#fcd34d',
      '#f8fafc',
    ];
    for (const token of forbidden) {
      expect(quickCollabLight.toLowerCase(), `Forbidden dark-only color ${token}`).not.toContain(token.toLowerCase());
    }
  });

  it('provides a light-mode override for .pinch-task-mode-hint-kbd using declared tokens', () => {
    expect(collabPart2Light).toContain('html[data-theme="light"] .pinch-task-mode-hint-kbd');
    const declaredTokens = new Set(
      [...lightTokens.matchAll(/(--light-[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
    );
    const usedTokens = [...quickCollabLight.matchAll(/var\((--light-[a-z0-9-]+)/g)].map((m) => m[1]);
    for (const token of usedTokens) {
      expect(declaredTokens.has(token), `Undeclared token ${token} in 11-quick-collab.css`).toBe(true);
    }
  });
});
