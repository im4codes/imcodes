/** @vitest-environment jsdom */
import { cleanup, render } from '@testing-library/preact';
import { createElement } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '../src/i18n/locales/en.json';
import zhCN from '../src/i18n/locales/zh-CN.json';
import zhTW from '../src/i18n/locales/zh-TW.json';
import ja from '../src/i18n/locales/ja.json';
import ko from '../src/i18n/locales/ko.json';
import es from '../src/i18n/locales/es.json';
import ru from '../src/i18n/locales/ru.json';

function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(vars[k] ?? ''));
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const template = resolveKey(en as Record<string, unknown>, key);
      return typeof template === 'string' ? interpolate(template, opts) : key;
    },
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { PeerAuditAuditorChooser } from '../src/peerAudit/PeerAuditAuditorChooser.js';
import type { PeerAuditControllerApi } from '../src/peerAudit/types.js';

const LOCALES = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, es, ru } as const;

const REQUIRED_KEYS = [
  'p2p.conflict_alert',
  'controlled_nodes.loading',
  'common.retry',
  'sharedContext.management.processingLoading',
  'sidebar.serverNav',
  'quick_input.verification_source',
] as const;

function resolveKey(obj: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

describe('p2-web-i18n-missing-keys-and-confirm i18n coverage', () => {
  afterEach(() => {
    cleanup();
  });

  it('defines all 6 missing UI/ARIA keys with non-empty translations in all 7 locales', () => {
    for (const [localeName, bundle] of Object.entries(LOCALES)) {
      for (const key of REQUIRED_KEYS) {
        const val = resolveKey(bundle as Record<string, unknown>, key);
        expect(typeof val, `${localeName}:${key}`).toBe('string');
        expect((val as string).trim().length, `${localeName}:${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('interpolates {{auditor}} in PeerAuditAuditorChooser consentConfirm button (and falls back when auditorLabel is empty)', () => {
    const baseApi: PeerAuditControllerApi = {
      state: {
        kind: 'consent',
        attemptId: 'att-1',
        auditorSessionName: 'deck_sub_audit',
        auditorLabel: 'Sol Auditor',
        normalizedModelId: 'gpt-6.1-sol',
        providerFamily: 'openai',
      },
      start: vi.fn(),
      chooseCandidate: vi.fn(),
      confirmConsent: vi.fn(),
      cancelConsent: vi.fn(),
      cancel: vi.fn(),
      reset: vi.fn(),
    };

    const view1 = render(createElement(PeerAuditAuditorChooser, { api: baseApi, onClose: vi.fn() }));
    expect(view1.getByText('Send to Sol Auditor')).toBeTruthy();
    expect(view1.container.textContent).not.toContain('{{auditor}}');
    cleanup();

    const emptyLabelApi: PeerAuditControllerApi = {
      ...baseApi,
      state: {
        ...(baseApi.state as Extract<PeerAuditControllerApi['state'], { kind: 'consent' }>),
        auditorLabel: '',
      },
    };
    const view2 = render(createElement(PeerAuditAuditorChooser, { api: emptyLabelApi, onClose: vi.fn() }));
    expect(view2.getByText('Send to gpt-6.1-sol')).toBeTruthy();
    expect(view2.container.textContent).not.toContain('{{auditor}}');
  });
});
