import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_FILTER_REASON,
  evaluateSmsFilter,
  normalizeSmsFilterConfig,
  type MobileAssistantSmsFilterConfig,
} from '@shared/mobile-assistant-sms.js';

const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock('../src/api.js', () => ({
  apiFetch: apiFetchMock,
}));

import {
  createSmsWebhook,
  formatSmsTokensForInput,
  listSmsMessages,
  saveSmsFilter,
  updateSmsWebhook,
} from '../src/api/mobile-assistant-sms.js';
import { MOBILE_ASSISTANT_EVENT_CATEGORY } from '@shared/mobile-assistant-sms.js';

describe('web/src/api/mobile-assistant-sms wire encoding', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({
      defaultConfig: {},
      deviceConfig: null,
      effectiveConfig: {},
      deviceId: null,
      webhook: { id: 'wh_1' },
      token: 'imsms_tok',
      webhookUrl: 'https://example.com/hook',
    });
  });

  const phraseConfig: MobileAssistantSmsFilterConfig = {
    filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST,
    blockOtp: true,
    allowSenders: ['Bank of China', '95555'],
    allowKeywords: ['credit card', 'a,b', 'foo"bar baz'],
    denySenders: ['spam center'],
    denyKeywords: ['loan offer'],
    allowApps: [],
    denyApps: [],
  };

  it('reversibly quotes multi-word and separator tokens across saveSmsFilter, createSmsWebhook, and updateSmsWebhook so server normalizeSmsFilterConfig preserves exact phrases', async () => {
    await saveSmsFilter({ filterConfig: phraseConfig });
    await createSmsWebhook({ name: 'Spare', filterConfig: phraseConfig });
    await updateSmsWebhook('wh_1', { filterConfig: phraseConfig });

    expect(apiFetchMock).toHaveBeenCalledTimes(3);

    for (let i = 0; i < 3; i += 1) {
      const init = apiFetchMock.mock.calls[i]?.[1] as { body: string };
      const parsedBody = JSON.parse(init.body) as { filterConfig: MobileAssistantSmsFilterConfig };
      // Run through the REAL server normalizer WITHOUT preserveArrayEntries.
      const normalized = normalizeSmsFilterConfig(parsedBody.filterConfig);
      expect(normalized.ok).toBe(true);
      if (!normalized.ok) continue;
      expect(normalized.value).toEqual(phraseConfig);

      // Single component words MUST NOT match the multi-word phrase.
      expect(evaluateSmsFilter(normalized.value, '10086', 'your credit arrived')).toEqual({
        allow: false,
        reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS,
      });
      expect(evaluateSmsFilter(normalized.value, '10086', 'your card arrived')).toEqual({
        allow: false,
        reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS,
      });
      // Full phrase matches cleanly.
      expect(evaluateSmsFilter(normalized.value, '10086', 'your credit card statement')).toEqual({
        allow: true,
        reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
      });
    }

    // Round-trip helper used by webhook edit form preserves quotes identically.
    expect(formatSmsTokensForInput(['Bank of China', '95555'])).toBe('"Bank of China", 95555');
  });

  it('round-trips allowApps/denyApps through normalizeSmsFilterConfig and passes category query param in listSmsMessages', async () => {
    const appConfig: MobileAssistantSmsFilterConfig = {
      filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.BLACKLIST,
      blockOtp: true,
      allowSenders: [],
      allowKeywords: [],
      denySenders: [],
      denyKeywords: [],
      allowApps: ['com.tencent.mm', 'Apple Pay'],
      denyApps: ['com.spam.ads'],
    };
    await saveSmsFilter({ filterConfig: appConfig });
    const body = JSON.parse((apiFetchMock.mock.calls[0]?.[1] as { body: string }).body) as {
      filterConfig: MobileAssistantSmsFilterConfig;
    };
    const normalized = normalizeSmsFilterConfig(body.filterConfig);
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.value.allowApps).toEqual(['com.tencent.mm', 'Apple Pay']);
      expect(normalized.value.denyApps).toEqual(['com.spam.ads']);
    }

    apiFetchMock.mockResolvedValueOnce({ messages: [] });
    await listSmsMessages({ category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION, limit: 20 });
    expect(apiFetchMock.mock.calls[1]?.[0]).toContain('category=transaction');
    expect(apiFetchMock.mock.calls[1]?.[0]).toContain('limit=20');
  });
});
