import { describe, expect, it } from 'vitest';
import {
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultsJson,
  parseSupervisorServerOverrideConfig,
  parseSupervisorServerOverrideJson,
  resolveEffectiveSupervisorDefaults,
  SUPERVISION_SERVER_OVERRIDE_PREF_PREFIX,
  supervisorServerOverridePrefKey,
} from '../../shared/supervision-config.js';

describe('per-server supervision override helpers', () => {
  it('builds trimmed per-server preference keys', () => {
    expect(supervisorServerOverridePrefKey(' srv-1 ')).toBe(`${SUPERVISION_SERVER_OVERRIDE_PREF_PREFIX}srv-1`);
  });

  it('requires boolean enabled field so account-shaped JSON never parses as a server override', () => {
    const accountPayload = normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-5.4' });
    expect(parseSupervisorServerOverrideConfig(accountPayload)).toBeNull();
    expect(parseSupervisorServerOverrideJson(JSON.stringify(accountPayload))).toBeNull();
    expect(parseSupervisorDefaultsJson(JSON.stringify(accountPayload))).toEqual(accountPayload);
  });

  it('rejects malformed or non-boolean override payloads and preserves valid enabled/disabled overrides', () => {
    expect(parseSupervisorServerOverrideJson('{broken')).toBeNull();
    expect(parseSupervisorServerOverrideConfig({ enabled: 'true', defaults: {} })).toBeNull();
    expect(parseSupervisorServerOverrideConfig({ enabled: true, defaults: 'bad' })).toBeNull();

    const validDisabled = parseSupervisorServerOverrideConfig({ enabled: false, defaults: null });
    expect(validDisabled).toEqual({ enabled: false, defaults: null });

    const validEnabled = parseSupervisorServerOverrideConfig({
      enabled: true,
      defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
    });
    expect(validEnabled).toMatchObject({
      enabled: true,
      defaults: { backend: 'claude-code-sdk', model: 'sonnet' },
    });
  });

  it('resolves device override ahead of account defaults and falls back when disabled', () => {
    const account = normalizeSupervisorDefaultConfig({ backend: 'claude-code-sdk', model: 'sonnet' });
    const device = normalizeSupervisorDefaultConfig({ backend: 'codex-sdk', model: 'gpt-6-luna' });

    expect(resolveEffectiveSupervisorDefaults(null, null)).toEqual({
      defaults: null,
      accountDefaults: null,
      deviceDefaults: null,
      deviceOverrideEnabled: false,
      effectiveScope: 'none',
    });

    expect(resolveEffectiveSupervisorDefaults(account, { enabled: false, defaults: device })).toEqual({
      defaults: account,
      accountDefaults: account,
      deviceDefaults: device,
      deviceOverrideEnabled: false,
      effectiveScope: 'account',
    });

    expect(resolveEffectiveSupervisorDefaults(account, { enabled: true, defaults: device })).toEqual({
      defaults: device,
      accountDefaults: account,
      deviceDefaults: device,
      deviceOverrideEnabled: true,
      effectiveScope: 'device',
    });
  });
});
