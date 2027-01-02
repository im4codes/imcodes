import { describe, expect, it } from 'vitest';
import {
  MOBILE_ASSISTANT_ACTION_API_PATH,
  MOBILE_ASSISTANT_ACTION_DELIVERY,
  MOBILE_ASSISTANT_ACTION_LIMITS,
  MOBILE_ASSISTANT_ACTION_PUSH_TYPE,
  MOBILE_ASSISTANT_ACTION_TYPE,
  MOBILE_ASSISTANT_ACTION_TYPE_LIST,
  checkMobileAssistantActionPolicy,
  clampMobileAssistantActionTtlSeconds,
  defaultMobileAssistantActionSettings,
  getVisibleMobileAssistantActionTypes,
  isMobileAssistantActionTypeVisibleOnPlatform,
  normalizeMobileAssistantActionId,
  normalizeMobileAssistantActionSettings,
  normalizeMobileAssistantActionTriggerInput,
  validateActionPhoneNumber,
  validateMobileAssistantActionPayload,
  validateMobileAssistantActionUrl,
} from '../../shared/mobile-assistant-actions.js';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY,
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_FILTER_REASON,
  MOBILE_ASSISTANT_SMS_SOURCE,
  computeSmsDedupKey,
  evaluateSmsFilter,
  formatSmsRuleTriggerMessage,
  matchesSmsRuleFilter,
  normalizeEventMetadata,
  normalizeSmsFilterConfig,
  normalizeSmsRuleCategories,
  normalizeSmsSource,
  normalizeSmsWebhookPayload,
} from '../../shared/mobile-assistant-sms.js';
import { DAEMON_TOKEN_ROUTES } from '../../shared/daemon-token-routes.js';

describe('shared/mobile-assistant-actions contract', () => {
  it('validates action URLs, phones, and all 8 action payload schemas strictly', () => {
    // Allowed schemes
    expect(validateMobileAssistantActionUrl('https://im.codes/open')).toBe('https://im.codes/open');
    expect(validateMobileAssistantActionUrl('http://localhost:3000/test')).toBe('http://localhost:3000/test');
    expect(validateMobileAssistantActionUrl('imcodes://session/deck_a?serverId=srv-1')).toBe(
      'imcodes://session/deck_a?serverId=srv-1',
    );
    // Forbidden schemes & malformed URLs
    for (const bad of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,<h1>x</h1>',
      'vbscript:msgbox(1)',
      'tel:10086',
      'https://user:pass@example.com',
      'https://example.com/\r\n',
      'https://example.com/ has space',
      '',
    ]) {
      expect(validateMobileAssistantActionUrl(bad)).toBeNull();
    }

    // Phone validation
    expect(validateActionPhoneNumber('+86 138-0013-8000')).toBe('+86 138-0013-8000');
    expect(validateActionPhoneNumber('10086')).toBe('10086');
    expect(validateActionPhoneNumber('---')).toBeNull();
    expect(validateActionPhoneNumber('tel:10086')).toBeNull();
    expect(validateActionPhoneNumber('1'.repeat(33))).toBeNull();

    // All 8 action types
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT, {
      shortcutName: '  Morning Brief  ',
      input: { mode: 'voice' },
    })).toEqual({
      ok: true,
      payload: { shortcutName: 'Morning Brief', input: { mode: 'voice' } },
    });
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT, {
      shortcutName: 'bad\nname',
    }).ok).toBe(false);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION, {
      destination: 'Hangzhou East Station',
      latitude: 30.29,
      longitude: 120.21,
      mode: 'driving',
    }).ok).toBe(true);
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.OPEN_NAVIGATION, {}).ok).toBe(false);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE, {
      phoneNumber: '+86 95555',
    }).ok).toBe(true);
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.DIAL_PHONE, {
      phoneNumber: 'javascript:1',
    }).ok).toBe(false);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_SMS, {
      recipient: '13800138000',
      body: 'On my way',
    }).ok).toBe(true);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_EMAIL, {
      to: 'boss@example.com',
      subject: 'Daily Digest',
      body: 'Attached.',
    }).ok).toBe(true);
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.COMPOSE_EMAIL, {}).ok).toBe(false);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL, {
      url: 'javascript:alert(1)',
    }).ok).toBe(false);
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.OPEN_URL, {
      url: 'https://im.codes',
    }).ok).toBe(true);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD, {
      text: 'ORDER-2026-001',
    }).ok).toBe(true);
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD, {
      text: '',
    }).ok).toBe(false);

    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, {
      action: 'net.dinglisch.android.tasker.ACTION_TASK',
      packageName: 'net.dinglisch.android.taskerm',
      extras: { task: 'mute', level: 0, urgent: true },
    }).ok).toBe(true);
    expect(validateMobileAssistantActionPayload(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, {
      action: 'bad action; rm -rf /',
    }).ok).toBe(false);
  });

  it('enforces default-OFF settings, shortcut/broadcast allowlists, TTL clamping, and daemon route allowlist', () => {
    const defaults = defaultMobileAssistantActionSettings();
    expect(defaults.enabled).toBe(false);
    expect(defaults.allowUnlistedShortcuts).toBe(false);
    expect(defaults.defaultTtlSeconds).toBe(MOBILE_ASSISTANT_ACTION_LIMITS.DEFAULT_TTL_SECONDS);
    expect(MOBILE_ASSISTANT_ACTION_PUSH_TYPE).toBe('mobile_assistant.action');

    expect(checkMobileAssistantActionPolicy(defaults, MOBILE_ASSISTANT_ACTION_TYPE.COPY_CLIPBOARD, { text: 'hi' }))
      .toMatchObject({ ok: false, disabled: true });

    const enabledRes = normalizeMobileAssistantActionSettings({
      enabled: true,
      allowedShortcuts: ['Evening Summary', 'evening summary'],
      allowedBroadcastActions: ['com.example.DO_WORK', 'com.example.do_work'],
      defaultTtlSeconds: 10,
    });
    expect(enabledRes.ok).toBe(true);
    if (!enabledRes.ok) return;
    expect(enabledRes.value.allowedShortcuts).toEqual(['Evening Summary']);
    expect(enabledRes.value.allowedBroadcastActions).toEqual(['com.example.DO_WORK', 'com.example.do_work']);
    expect(enabledRes.value.defaultTtlSeconds).toBe(MOBILE_ASSISTANT_ACTION_LIMITS.MIN_TTL_SECONDS);

    expect(checkMobileAssistantActionPolicy(enabledRes.value, MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT, {
      shortcutName: 'evening summary',
    })).toEqual({ ok: true });
    expect(checkMobileAssistantActionPolicy(enabledRes.value, MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT, {
      shortcutName: 'Unlisted Shortcut',
    }).ok).toBe(false);
    expect(checkMobileAssistantActionPolicy(enabledRes.value, MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, {
      action: 'com.example.DO_WORK',
    })).toEqual({ ok: true });
    expect(checkMobileAssistantActionPolicy(enabledRes.value, MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, {
      action: 'com.example.Do_Work',
    }).ok).toBe(false);
    expect(checkMobileAssistantActionPolicy(enabledRes.value, MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, {
      action: 'com.evil.OTHER',
    }).ok).toBe(false);

    expect(clampMobileAssistantActionTtlSeconds(999_999_999)).toBe(MOBILE_ASSISTANT_ACTION_LIMITS.MAX_TTL_SECONDS);
    expect(normalizeMobileAssistantActionId('mact_abc123')).toBe('mact_abc123');
    expect(normalizeMobileAssistantActionId('../bad')).toBeNull();

    const trigger = normalizeMobileAssistantActionTriggerInput({
      actionType: 'open_url',
      delivery: 'queue',
      title: 'Open Report',
      payload: { url: 'https://im.codes/reports/1' },
    });
    expect(trigger.ok).toBe(true);
    if (trigger.ok) {
      expect(trigger.value.delivery).toBe(MOBILE_ASSISTANT_ACTION_DELIVERY.QUEUE);
    }

    // Daemon tokens may only trigger/list/get/cancel/read-settings; claim/ack/PUT settings/shortcuts stay human-only.
    const daemonPaths = DAEMON_TOKEN_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(daemonPaths).toContain(`GET ${MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS}`);
    expect(daemonPaths).toContain(`POST ${MOBILE_ASSISTANT_ACTION_API_PATH.TRIGGER}`);
    expect(daemonPaths).toContain(`GET ${MOBILE_ASSISTANT_ACTION_API_PATH.LIST}`);
    expect(daemonPaths).not.toContain(`PUT ${MOBILE_ASSISTANT_ACTION_API_PATH.SETTINGS}`);
    expect(daemonPaths).not.toContain(`POST ${MOBILE_ASSISTANT_ACTION_API_PATH.CLAIM}`);
    expect(daemonPaths).not.toContain(`POST ${MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_SEND}`);
    expect(daemonPaths).not.toContain(`GET ${MOBILE_ASSISTANT_ACTION_API_PATH.SHORTCUTS_TARGETS}`);
  });

  it('supports multi-source event categories, app filters, metadata bounds, and rule matching', () => {
    expect(normalizeSmsSource('android_notification')).toBe(MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION);

    const payload = normalizeSmsWebhookPayload({
      sender: 'Alipay',
      body: 'Received 1280.00 CNY',
      category: 'transaction',
      title: 'Payment Received',
      appName: 'Alipay',
      packageName: 'com.eg.android.AlipayGphone',
      metadata: { amount: 1280, currency: 'CNY', verified: true },
    });
    expect(payload.ok).toBe(true);
    if (!payload.ok) return;
    expect(payload.item.category).toBe(MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION);
    expect(payload.item.title).toBe('Payment Received');
    expect(payload.item.appName).toBe('Alipay');
    expect(payload.item.packageName).toBe('com.eg.android.AlipayGphone');
    expect(payload.item.metadata).toEqual({ amount: 1280, currency: 'CNY', verified: true });

    expect(normalizeEventMetadata({ nested: { bad: 1 } }).ok).toBe(false);
    expect(normalizeEventMetadata({ huge: 'x'.repeat(2_200) }).ok).toBe(false);
    expect(normalizeSmsRuleCategories(['transaction', 'email'])).toEqual({
      ok: true,
      value: ['transaction', 'email'],
    });
    expect(normalizeSmsRuleCategories(['bogus']).ok).toBe(false);

    const cfg = normalizeSmsFilterConfig({
      filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST,
      blockOtp: true,
      allowApps: ['Alipay'],
      denyApps: ['com.spam.app'],
    });
    expect(cfg.ok).toBe(true);
    if (!cfg.ok) return;

    expect(evaluateSmsFilter(cfg.value, 'Shop', 'Promo', [], { packageName: 'com.spam.app' })).toEqual({
      allow: false,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_APP,
    });
    expect(evaluateSmsFilter(cfg.value, 'Alipay', 'Received 100', [], { appName: 'Alipay' })).toEqual({
      allow: true,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
    });

    // Legacy rule with null categories/titleContains/appContains matches all categories.
    expect(matchesSmsRuleFilter(
      { deviceId: null, webhookId: null, senderContains: null, bodyContains: null, skipOtp: true },
      { deviceId: null, webhookId: null, category: 'transaction', sender: 'Bank', body: 'Inflow 500' },
    )).toBe(true);

    // Category/title/app rule matches only matching events.
    const rule = {
      deviceId: null,
      webhookId: null,
      categories: [MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION],
      titleContains: 'Payment',
      appContains: 'Alipay',
      senderContains: null,
      bodyContains: null,
      skipOtp: true,
    };
    expect(matchesSmsRuleFilter(rule, {
      deviceId: null,
      webhookId: null,
      category: 'transaction',
      title: 'Payment Received',
      appName: 'Alipay',
      sender: 'Alipay',
      body: '1280',
    })).toBe(true);
    expect(matchesSmsRuleFilter(rule, {
      deviceId: null,
      webhookId: null,
      category: 'sms',
      title: 'Payment Received',
      appName: 'Alipay',
      sender: 'Alipay',
      body: '1280',
    })).toBe(false);

    const formatted = formatSmsRuleTriggerMessage({
      ruleName: 'Ledger',
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      title: 'Payment Received',
      appName: 'Alipay',
      packageName: 'com.eg.android.AlipayGphone',
      deviceName: 'Pixel',
      sender: 'Alipay',
      body: '1280',
      receivedAt: 1_700_000_000_000,
      prompt: 'Record this payment.',
    });
    expect(formatted).toContain('Category: transaction');
    expect(formatted).toContain('App: Alipay (com.eg.android.AlipayGphone)');
    expect(formatted).toContain('Title: Payment Received');

    // Legacy SMS dedup remains identical across android_push & android_pull.
    expect(computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      sender: '95555',
      body: 'hi',
      receivedAt: 1_700_000_000_000,
    })).toBe(computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      sender: '95555',
      body: 'hi',
      receivedAt: 1_700_000_000_000,
    }));

    // Notification IDs do not collide with SMS IDs sharing the same deviceId & sourceMsgId.
    expect(computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.APP_NOTIFICATION,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      sender: 'Alipay',
      body: 'hi',
      receivedAt: 1_700_000_000_000,
    })).not.toBe(computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      sender: '95555',
      body: 'hi',
      receivedAt: 1_700_000_000_000,
    }));

    // Two distinct transactions with same sender/body/bucket produce distinct keys; exact retry matches.
    const txA = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      deviceId: 'dev-1',
      sender: 'Alipay',
      body: 'Payment received',
      title: 'Received 100',
      appName: 'Alipay',
      metadata: { amount: 100, currency: 'CNY' },
      receivedAt: 1_700_000_000_000,
    });
    const txB = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      deviceId: 'dev-1',
      sender: 'Alipay',
      body: 'Payment received',
      title: 'Received 200',
      appName: 'Alipay',
      metadata: { amount: 200, currency: 'CNY' },
      receivedAt: 1_700_000_000_000,
    });
    const txARetry = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      deviceId: 'dev-1',
      sender: 'Alipay',
      body: 'Payment received',
      title: 'Received 100',
      appName: 'Alipay',
      metadata: { currency: 'CNY', amount: 100 }, // different key order still deduplicates
      receivedAt: 1_700_000_000_000,
    });
    expect(txA).not.toBe(txB);
    expect(txA).toBe(txARetry);
  });

  it('filters visible reverse action types per client platform with cross-device fallback', () => {
    expect(isMobileAssistantActionTypeVisibleOnPlatform(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, 'ios')).toBe(false);
    expect(isMobileAssistantActionTypeVisibleOnPlatform(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT, 'ios')).toBe(true);
    expect(isMobileAssistantActionTypeVisibleOnPlatform(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT, 'android')).toBe(false);
    expect(isMobileAssistantActionTypeVisibleOnPlatform(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST, 'android')).toBe(true);

    const iosTypes = getVisibleMobileAssistantActionTypes('iOS');
    expect(iosTypes).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST);
    expect(iosTypes).toContain(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT);
    expect(iosTypes).toHaveLength(7);

    const androidTypes = getVisibleMobileAssistantActionTypes('Android');
    expect(androidTypes).not.toContain(MOBILE_ASSISTANT_ACTION_TYPE.RUN_SHORTCUT);
    expect(androidTypes).toContain(MOBILE_ASSISTANT_ACTION_TYPE.ANDROID_BROADCAST);
    expect(androidTypes).toHaveLength(7);

    for (const fallbackPlatform of ['web', 'electron', '', null, undefined]) {
      expect(getVisibleMobileAssistantActionTypes(fallbackPlatform)).toEqual(MOBILE_ASSISTANT_ACTION_TYPE_LIST);
    }
  });
});
