import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_LOCALES } from '../src/i18n/locales/index.js';

const WEB_ROOT = process.cwd().endsWith('/web') ? process.cwd() : join(process.cwd(), 'web');

const REQUIRED_ACCOUNT_KEYS = [
  'accounts_title',
  'switch_account',
  'switch_count_hint',
  'active_badge',
  'add_account',
  'add_account_subtitle',
  'sign_out',
  'sign_out_account',
  'sign_out_all',
  'no_saved_accounts',
  'max_accounts_reached',
  'saved_accounts_signin',
  'switch_error_disabled',
  'switch_error_expired',
  'switch_error_generic',
] as const;

describe('multi-account i18n parity', () => {
  it('provides non-empty multi-account and settings keys across all 7 locales', () => {
    for (const locale of SUPPORTED_LOCALES) {
      const json = JSON.parse(readFileSync(join(WEB_ROOT, 'src/i18n/locales', `${locale}.json`), 'utf8')) as {
        account?: Record<string, unknown>;
        settings?: Record<string, unknown>;
      };
      for (const key of REQUIRED_ACCOUNT_KEYS) {
        const val = json.account?.[key];
        expect(typeof val === 'string' && val.trim().length > 0, `${locale}:account.${key}`).toBe(true);
      }
      const heading = json.settings?.accounts_heading;
      expect(typeof heading === 'string' && heading.trim().length > 0, `${locale}:settings.accounts_heading`).toBe(true);
    }
  });
});
