/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/preact';
import {
  type EnterpriseWebPlugin,
  resolveEnterprisePanelLabel,
  resolveEnterprisePanelTitle,
} from '../src/enterprise/contract.js';

describe('Enterprise console toolbar label and tooltip localization', () => {
  it('resolves custom panelLabelKey when translated', () => {
    const plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {
      panelLabelKey: 'custom.enterprise.label',
      panelLabel: 'Custom English',
    };
    const trans = (key: string, options?: { defaultValue?: string }) => {
      if (key === 'custom.enterprise.label') return '企业中心';
      return options?.defaultValue ?? key;
    };

    expect(resolveEnterprisePanelLabel(plugin, trans)).toBe('企业中心');
    expect(resolveEnterprisePanelTitle(plugin, trans)).toBe('企业中心');
  });

  it('falls back through navLabel -> title -> panelLabel -> Enterprise when panelLabelKey is missing in translations', () => {
    const plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {
      panelLabelKey: 'missing.key',
      panelLabel: 'Legacy English',
    };

    // 1. navLabel present
    const transNav = (key: string, options?: { defaultValue?: string }) => {
      if (key === 'enterprise.navLabel') return '企业';
      if (key === 'enterprise.title') return '企业控制台';
      return options?.defaultValue ?? key;
    };
    expect(resolveEnterprisePanelLabel(plugin, transNav)).toBe('企业');
    expect(resolveEnterprisePanelTitle(plugin, transNav)).toBe('企业控制台');

    // 2. navLabel missing, title present
    const transTitle = (key: string, options?: { defaultValue?: string }) => {
      if (key === 'enterprise.title') return '企业控制台';
      return options?.defaultValue ?? key;
    };
    expect(resolveEnterprisePanelLabel(plugin, transTitle)).toBe('企业控制台');
    expect(resolveEnterprisePanelTitle(plugin, transTitle)).toBe('企业控制台');

    // 3. Both missing, panelLabel present
    const transNone = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
    expect(resolveEnterprisePanelLabel(plugin, transNone)).toBe('Legacy English');
    expect(resolveEnterprisePanelTitle(plugin, transNone)).toBe('Legacy English');

    // 4. No panelLabel either -> 'Enterprise'
    const emptyPlugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {
      panelLabelKey: 'missing.key',
    };
    expect(resolveEnterprisePanelLabel(emptyPlugin, transNone)).toBe('Enterprise');
    expect(resolveEnterprisePanelTitle(emptyPlugin, transNone)).toBe('Enterprise');
  });

  it('resolves enterprise.navLabel when panelLabelKey is not provided', () => {
    const plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {
      panelLabel: 'Enterprise',
    };
    const trans = (key: string, options?: { defaultValue?: string }) => {
      if (key === 'enterprise.navLabel') return '企业';
      if (key === 'enterprise.title') return '企业控制台';
      return options?.defaultValue ?? key;
    };

    expect(resolveEnterprisePanelLabel(plugin, trans)).toBe('企业');
    expect(resolveEnterprisePanelTitle(plugin, trans)).toBe('企业控制台');
  });

  it('supports older enterprise plugins without enterprise.navLabel (fallback to enterprise.title)', () => {
    const plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {};
    const trans = (key: string, options?: { defaultValue?: string }) => {
      if (key === 'enterprise.title') return '企业控制台';
      return options?.defaultValue ?? key;
    };

    expect(resolveEnterprisePanelLabel(plugin, trans)).toBe('企业控制台');
    expect(resolveEnterprisePanelTitle(plugin, trans)).toBe('企业控制台');
  });

  it('handles completely unlocalized / legacy plugin safely without throwing', () => {
    const legacyPlugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {
      panelLabel: 'Custom Org',
    };
    const identityTrans = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;

    expect(resolveEnterprisePanelLabel(legacyPlugin, identityTrans)).toBe('Custom Org');
    expect(resolveEnterprisePanelTitle(legacyPlugin, identityTrans)).toBe('Custom Org');

    const blankPlugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {};
    expect(resolveEnterprisePanelLabel(blankPlugin, identityTrans)).toBe('Enterprise');
    expect(resolveEnterprisePanelTitle(blankPlugin, identityTrans)).toBe('Enterprise');
  });

  it('supports all 7 UI locales with simulated enterprise plugin translations', () => {
    const mockTranslations: Record<string, { navLabel?: string; title?: string }> = {
      'en': { navLabel: 'Enterprise', title: 'Enterprise Console' },
      'zh-CN': { navLabel: '企业', title: '企业控制台' },
      'zh-TW': { navLabel: '企業', title: '企業主控台' },
      'es': { navLabel: 'Empresa', title: 'Consola de empresa' },
      'ru': { navLabel: 'Организация', title: 'Панель организации' },
      'ja': { navLabel: '組織', title: '組織コンソール' },
      'ko': { navLabel: '조직', title: '조직 콘솔' },
    };

    const plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {};

    for (const [locale, bundle] of Object.entries(mockTranslations)) {
      const trans = (key: string, options?: { defaultValue?: string }) => {
        if (key === 'enterprise.navLabel' && bundle.navLabel) return bundle.navLabel;
        if (key === 'enterprise.title' && bundle.title) return bundle.title;
        return options?.defaultValue ?? key;
      };

      const label = resolveEnterprisePanelLabel(plugin, trans);
      const title = resolveEnterprisePanelTitle(plugin, trans);

      expect(label, `locale ${locale} label`).toBe(bundle.navLabel);
      expect(title, `locale ${locale} title`).toBe(bundle.title);
    }
  });

  it('renders desktop and mobile buttons with localized label and title in DOM', () => {
    const plugin: Pick<EnterpriseWebPlugin, 'panelLabel' | 'panelLabelKey'> = {};
    const trans = (key: string, options?: { defaultValue?: string }) => {
      if (key === 'enterprise.navLabel') return '企业';
      if (key === 'enterprise.title') return '企业控制台';
      return options?.defaultValue ?? key;
    };

    const enterprisePanelLabel = resolveEnterprisePanelLabel(plugin, trans);
    const enterprisePanelTitle = resolveEnterprisePanelTitle(plugin, trans);

    // Desktop button simulation matching web/src/app.tsx
    render(
      <button
        type="button"
        class="btn desktop-enterprise-console-btn"
        data-testid="desktop-enterprise-console-btn"
        style={{ background: '#334155', color: '#e2e8f0', fontSize: 12 }}
        title={enterprisePanelTitle}
      >
        {enterprisePanelLabel}
      </button>,
    );

    const desktopBtn = screen.getByTestId('desktop-enterprise-console-btn');
    expect(desktopBtn.textContent).toBe('企业');
    expect(desktopBtn.getAttribute('title')).toBe('企业控制台');

    // Mobile button simulation matching web/src/app.tsx
    render(
      <button
        type="button"
        class="mobile-sidebar-hdr-btn"
        data-testid="mobile-enterprise-console-btn"
        title={enterprisePanelTitle}
      >ENT</button>,
    );

    const mobileBtn = screen.getByTestId('mobile-enterprise-console-btn');
    expect(mobileBtn.textContent).toBe('ENT');
    expect(mobileBtn.getAttribute('title')).toBe('企业控制台');
  });
});
