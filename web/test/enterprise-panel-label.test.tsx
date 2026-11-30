/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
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
});
