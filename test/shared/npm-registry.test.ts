import { describe, expect, it } from 'vitest';
import { INSTALLER_MIRROR_NPM_REGISTRY, INSTALLER_OFFICIAL_NPM_REGISTRY } from '../../shared/installer-contract.js';
import {
  NPM_REGISTRY_ENV_KEYS,
  OFFICIAL_NPM_REGISTRY,
  TENCENT_NPM_MIRROR_REGISTRY,
  hasExplicitNpmRegistryEnv,
  isChineseLocaleHint,
  pickFallbackNpmRegistry,
  readExplicitNpmRegistry,
  resolveConfiguredNpmRegistryOverride,
  resolveNpmRegistryPlan,
} from '../../shared/npm-registry.js';

describe('shared npm registry policy', () => {
  it('re-exports single-source-of-truth official and Tencent mirror URLs', () => {
    expect(OFFICIAL_NPM_REGISTRY).toBe(INSTALLER_OFFICIAL_NPM_REGISTRY);
    expect(TENCENT_NPM_MIRROR_REGISTRY).toBe(INSTALLER_MIRROR_NPM_REGISTRY);
    expect(TENCENT_NPM_MIRROR_REGISTRY).toBe('https://mirrors.cloud.tencent.com/npm/');
    expect(NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY).toBe('npm_config_registry');
    expect(NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY_UPPER).toBe('NPM_CONFIG_REGISTRY');
  });

  it('strictly preserves explicit npm_config_registry and NPM_CONFIG_REGISTRY without rewriting', () => {
    const custom = 'https://corp-npm.internal/repository/npm';
    const planLower = resolveNpmRegistryPlan({
      env: {
        npm_config_registry: custom,
        IMCODES_NPM_REGISTRY: 'tencent',
        LANG: 'zh_CN.UTF-8',
      },
      configRegistry: TENCENT_NPM_MIRROR_REGISTRY,
      preferMirror: true,
    });
    expect(planLower.explicit).toBe(true);
    expect(planLower.primary).toBe(`${custom}/`);
    expect(planLower.fallback).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(planLower.shouldInjectChildEnv).toBe(false);

    const planUpper = resolveNpmRegistryPlan({
      env: { NPM_CONFIG_REGISTRY: TENCENT_NPM_MIRROR_REGISTRY },
    });
    expect(planUpper.explicit).toBe(true);
    expect(planUpper.primary).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(planUpper.fallback).toBe(OFFICIAL_NPM_REGISTRY);
    expect(planUpper.shouldInjectChildEnv).toBe(false);
    expect(readExplicitNpmRegistry({ NPM_CONFIG_REGISTRY: custom })).toBe(`${custom}/`);

    // Even malformed non-empty explicit value is treated as explicit and not overwritten.
    const malformed = resolveNpmRegistryPlan({
      env: { npm_config_registry: 'not-a-valid-registry', LANG: 'zh_CN.UTF-8' },
    });
    expect(hasExplicitNpmRegistryEnv({ npm_config_registry: 'not-a-valid-registry' })).toBe(true);
    expect(malformed.explicit).toBe(true);
    expect(malformed.shouldInjectChildEnv).toBe(false);

    // Empty lowercase npm_config_registry='' must NOT mask non-empty uppercase NPM_CONFIG_REGISTRY.
    const emptyLowerNonEmptyUpper = {
      npm_config_registry: '',
      NPM_CONFIG_REGISTRY: 'https://example.org/',
      LANG: 'zh_CN.UTF-8',
    };
    expect(hasExplicitNpmRegistryEnv(emptyLowerNonEmptyUpper)).toBe(true);
    expect(readExplicitNpmRegistry(emptyLowerNonEmptyUpper)).toBe('https://example.org/');
    const upperPlan = resolveNpmRegistryPlan({ env: emptyLowerNonEmptyUpper, preferMirror: true });
    expect(upperPlan.explicit).toBe(true);
    expect(upperPlan.primary).toBe('https://example.org/');
    expect(upperPlan.shouldInjectChildEnv).toBe(false);

    // Reverse key order must behave identically.
    const reverseOrder = {
      NPM_CONFIG_REGISTRY: 'https://example.org/',
      npm_config_registry: '   ',
      LANG: 'zh_CN.UTF-8',
    };
    expect(hasExplicitNpmRegistryEnv(reverseOrder)).toBe(true);
    expect(readExplicitNpmRegistry(reverseOrder)).toBe('https://example.org/');
    expect(resolveNpmRegistryPlan({ env: reverseOrder, preferMirror: true }).primary).toBe('https://example.org/');
  });

  it('supports IMCODES_NPM_REGISTRY overrides, aliases, configRegistry, Chinese locale/TZ mirror fallback, and official default', () => {
    expect(resolveConfiguredNpmRegistryOverride('tencent')).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(resolveConfiguredNpmRegistryOverride('mirror')).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(resolveConfiguredNpmRegistryOverride('official')).toBe(OFFICIAL_NPM_REGISTRY);
    expect(resolveConfiguredNpmRegistryOverride('https://npm.example.org')).toBe('https://npm.example.org/');

    const viaOverride = resolveNpmRegistryPlan({
      env: { IMCODES_NPM_REGISTRY: 'tencent' },
    });
    expect(viaOverride).toEqual({
      primary: TENCENT_NPM_MIRROR_REGISTRY,
      fallback: OFFICIAL_NPM_REGISTRY,
      candidates: [TENCENT_NPM_MIRROR_REGISTRY, OFFICIAL_NPM_REGISTRY],
      explicit: false,
      shouldInjectChildEnv: true,
    });

    const viaConfig = resolveNpmRegistryPlan({
      env: {},
      configRegistry: 'https://mirrors.cloud.tencent.com/npm',
    });
    expect(viaConfig.primary).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(viaConfig.shouldInjectChildEnv).toBe(true);

    expect(isChineseLocaleHint({ LANG: 'zh_CN.UTF-8' })).toBe(true);
    expect(isChineseLocaleHint({ LC_ALL: 'zh-Hans-CN' })).toBe(true);
    expect(isChineseLocaleHint({ TZ: 'Asia/Shanghai' })).toBe(true);
    expect(isChineseLocaleHint({ LANG: 'en_US.UTF-8', TZ: 'UTC' })).toBe(false);

    const viaZhLocale = resolveNpmRegistryPlan({
      env: { LANG: 'zh_CN.UTF-8' },
    });
    expect(viaZhLocale.primary).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(viaZhLocale.shouldInjectChildEnv).toBe(true);

    const viaNonZh = resolveNpmRegistryPlan({
      env: { LANG: 'en_US.UTF-8', TZ: 'America/Los_Angeles' },
    });
    expect(viaNonZh).toEqual({
      primary: OFFICIAL_NPM_REGISTRY,
      fallback: TENCENT_NPM_MIRROR_REGISTRY,
      candidates: [OFFICIAL_NPM_REGISTRY, TENCENT_NPM_MIRROR_REGISTRY],
      explicit: false,
      shouldInjectChildEnv: false,
    });
  });

  it('picks next fallback registry cleanly when primary fails', () => {
    expect(pickFallbackNpmRegistry(OFFICIAL_NPM_REGISTRY)).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(pickFallbackNpmRegistry('https://registry.npmjs.org')).toBe(TENCENT_NPM_MIRROR_REGISTRY);
    expect(pickFallbackNpmRegistry(TENCENT_NPM_MIRROR_REGISTRY)).toBe(OFFICIAL_NPM_REGISTRY);
    expect(pickFallbackNpmRegistry(undefined)).toBe(TENCENT_NPM_MIRROR_REGISTRY);
  });
});
