import { describe, expect, it } from 'vitest';
import {
  MOBILE_ASSISTANT_EVENT_CATEGORY,
  MOBILE_ASSISTANT_SMS_API_PATH,
  MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES,
  MOBILE_ASSISTANT_SMS_FILTER_MODE,
  MOBILE_ASSISTANT_SMS_FILTER_REASON,
  MOBILE_ASSISTANT_SMS_LIMITS,
  MOBILE_ASSISTANT_SMS_SOURCE,
  buildBoundedSmsRuleDaemonPayload,
  clampSmsAttachmentFilename,
  computeSmsDedupKey,
  defaultMobileAssistantSmsFilterConfig,
  evaluateSmsFilter,
  isLikelyOtpSms,
  matchSmsDispatchRules,
  matchesSmsRuleFilter,
  normalizeSmsAttachmentId,
  normalizeSmsFilterConfig,
  normalizeSmsSenderForMatch,
  normalizeSmsWebhookPayload,
  parseSmsMatchTokens,
  splitSmsRulePatterns,
  validateSmsOptionalText,
} from '../../shared/mobile-assistant-sms.js';
import { matchDaemonTokenRoute } from '../../shared/daemon-token-routes.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';

describe('shared/mobile-assistant-sms contract', () => {
  it('filters CN/EN/JA/KO OTP SMS while allowing bank alerts and parcel pickup codes', () => {
    // Must BLOCK (OTP)
    expect(isLikelyOtpSms('某银行', '您的登录验证码为 482910，5分钟内有效')).toBe(true);
    expect(isLikelyOtpSms('Service', 'Your verification code is 918273')).toBe(true);
    expect(isLikelyOtpSms('Google', 'G-482910 is your Google verification code.')).toBe(true);
    expect(isLikelyOtpSms('Bank', 'Your one-time passcode is 739104. Do not share.')).toBe(true);
    expect(isLikelyOtpSms('Auth', 'Use OTP 552190 to sign in.')).toBe(true);
    expect(isLikelyOtpSms('招商银行', '您正在转账支付，校验码839201')).toBe(true);
    expect(isLikelyOtpSms('App', '为了您的账号安全，请不要将动态码告诉任何人：391042')).toBe(true);
    expect(isLikelyOtpSms('サービス', '認証コードは 482910 です。5分間有効です。')).toBe(true);
    expect(isLikelyOtpSms('서비스', '[서비스] 인증번호 [482910]를 입력해주세요.')).toBe(true);
    // Alphanumeric OTP codes across common EN/CN/JA/KO connectors and prefix phrasing
    expect(isLikelyOtpSms('Service', 'Your verification code is AB12CD')).toBe(true);
    expect(isLikelyOtpSms('Pay', 'Your payment verification code is 72X4A9')).toBe(true);
    expect(isLikelyOtpSms('Bank', 'Your one-time passcode is: 9K4M2P')).toBe(true);
    expect(isLikelyOtpSms('Auth', '2FA code = A1B2C3')).toBe(true);
    expect(isLikelyOtpSms('Login', 'AB12CD is your login code.')).toBe(true);
    expect(isLikelyOtpSms('某银行', '您的动态密码为 A8B9C0，5分钟内有效')).toBe(true);
    expect(isLikelyOtpSms('サービス', '認証コードは AB12CD です。')).toBe(true);
    expect(isLikelyOtpSms('서비스', '인증번호는 7X4A92 입니다.')).toBe(true);
    // Mixed parcel + explicit login OTP MUST still block
    expect(isLikelyOtpSms('菜鸟驿站', '取件码123456，同时您的登录验证码为654321，5分钟内有效')).toBe(true);

    // Must ALLOW (bank alerts, parcel pickup codes, normal notices, non-digit words)
    expect(isLikelyOtpSms('招商银行', '【招商银行】您账户*1234入账50000.00元，余额120000.00元')).toBe(false);
    expect(isLikelyOtpSms('建设银行', '【建设银行】您尾号1234的储蓄卡收入人民币10000.00元，活期余额25000.00元。切勿向陌生人泄露短信验证码。')).toBe(false);
    expect(isLikelyOtpSms('ICBC', 'Your account ending 1234 received 5000.00 CNY. Never share your verification code with anyone.')).toBe(false);
    expect(isLikelyOtpSms('Auth', 'Your verification code expired. Request a new one in settings.')).toBe(false);
    expect(isLikelyOtpSms('Shop', 'Your order number is AB12CD')).toBe(false);
    expect(isLikelyOtpSms('菜鸟驿站', '【菜鸟驿站】凭取件码 8-2-3041 取件')).toBe(false);
    expect(isLikelyOtpSms('丰巢', '【丰巢】凭取件码 123456 到 3 号柜取件')).toBe(false);
    expect(isLikelyOtpSms('XX物流', '【XX物流】您的提货码为 884213，请于今日提货')).toBe(false);
    expect(isLikelyOtpSms('航旅纵横', '您的航班 MU5101 将于 14:30 起飞，登机口 A12')).toBe(false);
  });

  it('normalizes senders and enforces unified filter precedence (blockOtp > deny > whitelist > allow)', () => {
    expect(normalizeSmsSenderForMatch('+86 138-0013-8000')).toBe('13800138000');
    expect(normalizeSmsSenderForMatch('86 138 0013 8000')).toBe('13800138000');
    expect(normalizeSmsSenderForMatch('0086-95555')).toBe('95555');
    expect(normalizeSmsSenderForMatch('+86 95555')).toBe('95555');
    // Short codes starting with 86 must not lose their prefix.
    expect(normalizeSmsSenderForMatch('8612')).toBe('8612');
    expect(normalizeSmsSenderForMatch('  CMB Bank  ')).toBe('cmbbank');

    // Empty whitelist MUST fail closed.
    const emptyWhitelist = {
      ...defaultMobileAssistantSmsFilterConfig(),
      filterMode: MOBILE_ASSISTANT_SMS_FILTER_MODE.WHITELIST,
    };
    expect(evaluateSmsFilter(emptyWhitelist, '95555', '入账1000元')).toEqual({
      allow: false,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS,
    });

    // Whitelist allows matching sender (normalizing +86/spaces) OR matching keyword.
    const whitelistCfg = normalizeSmsFilterConfig({
      filterMode: 'whitelist',
      blockOtp: true,
      allowSenders: ['95555', '138-0013-8000'],
      allowKeywords: ['取件码'],
      denySenders: ['13800138000'],
      denyKeywords: ['广告'],
    });
    expect(whitelistCfg.ok).toBe(true);
    if (!whitelistCfg.ok) return;

    // 1. OTP always beats whitelist.
    expect(evaluateSmsFilter(whitelistCfg.value, '95555', '您的验证码是 123456')).toEqual({
      allow: false,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OTP,
    });
    // 2. Deny sender beats allow sender (+86 / dashes normalized).
    expect(evaluateSmsFilter(whitelistCfg.value, '+86 138 0013 8000', '你好')).toEqual({
      allow: false,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_SENDER,
    });
    // 3. Deny keyword beats allow sender / allow keyword.
    expect(evaluateSmsFilter(whitelistCfg.value, '95555', '取件码 1234 限时广告活动')).toEqual({
      allow: false,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_KEYWORD,
    });
    // 4. Matching allow sender (+86 format) passes.
    expect(evaluateSmsFilter(whitelistCfg.value, '+86 95555', '您账户入账50000元')).toEqual({
      allow: true,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
    });
    // 5. Matching allow keyword passes even for unlisted sender.
    expect(evaluateSmsFilter(whitelistCfg.value, '菜鸟驿站', '凭取件码 8-2-3041 取件')).toEqual({
      allow: true,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
    });
    // 6. Unmatched sender/keyword rejected in whitelist mode.
    expect(evaluateSmsFilter(whitelistCfg.value, '10690000', '会员积分到期')).toEqual({
      allow: false,
      reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS,
    });

    // Rejects invalid modes and oversized lists.
    expect(normalizeSmsFilterConfig({ filterMode: 'invalid' }).ok).toBe(false);
    expect(normalizeSmsFilterConfig({
      denyKeywords: Array.from({ length: MOBILE_ASSISTANT_SMS_LIMITS.MAX_FILTER_ENTRIES + 1 }, (_, i) => `k${i}`),
    }).ok).toBe(false);
  });

  it('produces stable dedup keys, parses Shortcut aliases, and bounds daemon payload size', () => {
    // Same Android device SMS collapses push and pull.
    const pushKey = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PUSH,
      deviceId: 'dev-1',
      sourceMsgId: 'sms-42',
      sender: '95555',
      body: '入账 100 元',
      receivedAt: 1_700_000_000_000,
    });
    const pullKey = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_PULL,
      deviceId: 'dev-1',
      sourceMsgId: 'sms-42',
      sender: '95555',
      body: '入账 100 元',
      receivedAt: 1_700_000_120_000,
    });
    expect(pushKey).toBe(pullKey);

    // Webhook retry within the same minute bucket collapses; next minute creates a distinct key.
    const wh1 = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
      webhookId: 'wh-1',
      sender: ' 95555 ',
      body: '入账  100 元',
      receivedAt: 60_000 * 10 + 1_000,
    });
    const wh2 = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
      webhookId: 'wh-1',
      sender: '95555',
      body: '入账 100 元',
      receivedAt: 60_000 * 10 + 55_000,
    });
    const wh3 = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
      webhookId: 'wh-1',
      sender: '95555',
      body: '入账 100 元',
      receivedAt: 60_000 * 11 + 1_000,
    });
    expect(wh1).toBe(wh2);
    expect(wh1).not.toBe(wh3);

    // Shortcut alias keys + epoch seconds timestamp.
    const parsed = normalizeSmsWebhookPayload({
      from: '95555',
      text: '入账50000元',
      timestamp: 1_700_000_000,
      device_name: 'iPhone 16 Pro',
    });
    expect(parsed).toEqual({
      ok: true,
      item: {
        sourceMsgId: null,
        sender: '95555',
        body: '入账50000元',
        receivedAt: 1_700_000_000_000,
        deviceName: 'iPhone 16 Pro',
      },
    });
    expect(normalizeSmsWebhookPayload({
      sender: '95555',
      body: 'x'.repeat(MOBILE_ASSISTANT_SMS_LIMITS.MAX_BODY_CHARS + 1),
    }).ok).toBe(false);

    // Daemon trigger envelope strictly fits cluster NOTIFY budget.
    const bounded = buildBoundedSmsRuleDaemonPayload({
      serverId: 'srv-1',
      sessionName: 'deck_finance_brain',
      commandId: 'cmd-1',
      message: {
        ruleName: 'Bank Alert',
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        deviceName: 'iPhone',
        sender: '95555',
        body: '入'.repeat(2_000),
        receivedAt: 1_700_000_000_000,
        prompt: 'Record cashflow entry',
      },
    });
    expect(bounded.envelopeBytes).toBeLessThanOrEqual(MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES);
    expect(bounded.text).toContain('Record cashflow entry');

    // Multi-value token parsing: spaces, EN/CN commas, EN/CN semicolons, newlines, mixed, and quoted phrases.
    expect(parseSmsMatchTokens('入账 支出 转入 转出 余额')).toEqual(['入账', '支出', '转入', '转出', '余额']);
    expect(parseSmsMatchTokens('入账,支出,转入,转出,余额')).toEqual(['入账', '支出', '转入', '转出', '余额']);
    expect(parseSmsMatchTokens('入账，支出，转入')).toEqual(['入账', '支出', '转入']);
    expect(parseSmsMatchTokens('95555 95588')).toEqual(['95555', '95588']);
    expect(parseSmsMatchTokens('95555, 95588')).toEqual(['95555', '95588']);
    expect(parseSmsMatchTokens('95555;95588；95533\r\n95566\t95555')).toEqual(['95555', '95588', '95533', '95566']);
    expect(parseSmsMatchTokens('"verification code" \'bank alert\', 入账 支出，CMB;cmb')).toEqual([
      'verification code',
      'bank alert',
      '入账',
      '支出',
      'CMB',
    ]);
    expect(parseSmsMatchTokens(['95555 95588', '95588,95533'])).toEqual(['95555', '95588', '95533']);
    expect(splitSmsRulePatterns('95555, 95588，95533\n95566')).toEqual(['95555', '95588', '95533', '95566']);

    // String filter whitelist/blacklist normalization reuses parseSmsMatchTokens.
    const strCfg = normalizeSmsFilterConfig({
      filterMode: 'whitelist',
      blockOtp: true,
      allowSenders: '95555 95588',
      allowKeywords: '入账，支出 "bank alert"',
      denySenders: '10690000;10691111',
      denyKeywords: '广告 营销',
    });
    expect(strCfg.ok).toBe(true);
    if (strCfg.ok) {
      expect(strCfg.value.allowSenders).toEqual(['95555', '95588']);
      expect(strCfg.value.allowKeywords).toEqual(['入账', '支出', 'bank alert']);
      expect(strCfg.value.denySenders).toEqual(['10690000', '10691111']);
      expect(strCfg.value.denyKeywords).toEqual(['广告', '营销']);

      // Re-reading persisted JSON with preserveArrayEntries MUST NOT re-split quoted phrases.
      const reloaded = normalizeSmsFilterConfig(JSON.parse(JSON.stringify(strCfg.value)), {
        preserveArrayEntries: true,
      });
      expect(reloaded.ok).toBe(true);
      if (reloaded.ok) {
        expect(reloaded.value.allowKeywords).toEqual(['入账', '支出', 'bank alert']);
        expect(evaluateSmsFilter(reloaded.value, 'Shop', 'sale alert today')).toEqual({
          allow: false,
          reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS,
        });
        expect(evaluateSmsFilter(reloaded.value, 'Shop', 'Your bank alert arrived')).toEqual({
          allow: true,
          reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
        });
      }
    }

    // Blacklist quoted phrase: single word passes, full phrase blocked after persistence round-trip.
    const denyPhraseCfg = normalizeSmsFilterConfig({
      filterMode: 'blacklist',
      blockOtp: true,
      denyKeywords: '"free gift"',
    });
    expect(denyPhraseCfg.ok).toBe(true);
    if (denyPhraseCfg.ok) {
      const reloadedDeny = normalizeSmsFilterConfig(JSON.parse(JSON.stringify(denyPhraseCfg.value)), {
        preserveArrayEntries: true,
      });
      expect(reloadedDeny.ok).toBe(true);
      if (reloadedDeny.ok) {
        expect(reloadedDeny.value.denyKeywords).toEqual(['free gift']);
        expect(evaluateSmsFilter(reloadedDeny.value, 'Shop', 'gift box shipped')).toEqual({
          allow: true,
          reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
        });
        expect(evaluateSmsFilter(reloadedDeny.value, 'Shop', 'claim free gift now')).toEqual({
          allow: false,
          reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_KEYWORD,
        });
      }
    }

    // Space/comma/mixed rule matching: OR within field, AND across fields, empty matches all.
    const bankRule = {
      enabled: true,
      deviceId: null,
      webhookId: null,
      senderContains: '95555 95588',
      bodyContains: '入账 支出，转入\n转出,余额 "bank alert"',
      skipOtp: true,
    };
    expect(matchesSmsRuleFilter(bankRule, {
      deviceId: null,
      webhookId: 'w1',
      sender: '+86 95588',
      body: '您尾号1234账户转出1000元',
    })).toBe(true);
    expect(matchesSmsRuleFilter(bankRule, {
      deviceId: null,
      webhookId: 'w1',
      sender: '95555',
      body: 'Your bank alert: inflow received',
    })).toBe(true);
    expect(matchesSmsRuleFilter(bankRule, {
      deviceId: null,
      webhookId: 'w1',
      sender: '95555',
      body: '积分到期提醒',
    })).toBe(false);
    expect(matchesSmsRuleFilter(bankRule, {
      deviceId: null,
      webhookId: 'w1',
      sender: '10086',
      body: '账户余额50元',
    })).toBe(false);
    expect(matchSmsDispatchRules([bankRule, { ...bankRule, enabled: false }], {
      deviceId: null,
      webhookId: 'w1',
      sender: '95588',
      body: '账户入账10元',
    })).toHaveLength(1);
    expect(matchesSmsRuleFilter({
      deviceId: null,
      webhookId: null,
      senderContains: null,
      bodyContains: null,
      skipOtp: true,
    }, {
      deviceId: null,
      webhookId: 'w1',
      sender: '10086',
      body: '普通通知',
    })).toBe(true);
  });

  it('supports attachment IDs, filename sanitization, empty-body attachment dedup, rule matching, bounded manifests, and daemon route allowlist', () => {
    // Strict attachment ID validation rejects path traversal and invalid chars.
    expect(normalizeSmsAttachmentId('smsatt_0123456789abcdef01234567')).toBe('smsatt_0123456789abcdef01234567');
    for (const badId of ['', '../foo', '..', '.hidden', 'a/b', 'a\\b', 'a:b', 'id with space', 'x'.repeat(129)]) {
      expect(normalizeSmsAttachmentId(badId)).toBeNull();
    }

    // Filename sanitization strips traversal and clamps length while keeping extension.
    expect(clampSmsAttachmentFilename('../../etc/passwd')).toBe('passwd');
    const longName = clampSmsAttachmentFilename(`${'报'.repeat(220)}.pdf`);
    expect(longName.endsWith('.pdf')).toBe(true);
    expect(Array.from(longName).length).toBeLessThanOrEqual(MOBILE_ASSISTANT_SMS_LIMITS.MAX_ATTACHMENT_FILENAME_CHARS);

    // Empty body rejected without attachments, allowed with allowEmptyBody=true.
    expect(normalizeSmsWebhookPayload({ sender: '95555', body: '' }).ok).toBe(false);
    expect(normalizeSmsWebhookPayload({ sender: '95555', body: '' }, 1_000, { allowEmptyBody: true })).toEqual({
      ok: true,
      item: {
        sourceMsgId: null,
        sender: '95555',
        body: '',
        receivedAt: 1_000,
        deviceName: null,
      },
    });
    expect(normalizeSmsWebhookPayload({ sender: '95555' }, 1_000, { allowEmptyBody: true }).ok).toBe(true);
    expect(normalizeSmsWebhookPayload({
      sender: '95555',
      body: 'x'.repeat(MOBILE_ASSISTANT_SMS_LIMITS.MAX_BODY_CHARS + 1),
    }, 1_000, { allowEmptyBody: true }).ok).toBe(false);

    // Attachment-aware dedup distinguishes different files and collapses retries regardless of order.
    const baseDedup = {
      source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
      webhookId: 'wh-1',
      sender: '95555',
      body: '',
      receivedAt: 60_000 * 5,
    };
    const fileA = computeSmsDedupKey({ ...baseDedup, attachmentSha256s: ['aaa'] });
    const fileB = computeSmsDedupKey({ ...baseDedup, attachmentSha256s: ['bbb'] });
    const pair1 = computeSmsDedupKey({ ...baseDedup, attachmentSha256s: ['aaa', 'bbb'] });
    const pair2 = computeSmsDedupKey({ ...baseDedup, attachmentSha256s: ['BBB', 'AAA'] });
    expect(fileA).not.toBe(fileB);
    expect(pair1).toBe(pair2);

    // Filenames participate in allow/deny keywords, never trigger OTP classification.
    const whitelistCfg = normalizeSmsFilterConfig({
      filterMode: 'whitelist',
      blockOtp: true,
      allowKeywords: ['invoice', '报销'],
      denyKeywords: ['spam'],
    });
    expect(whitelistCfg.ok).toBe(true);
    if (whitelistCfg.ok) {
      expect(evaluateSmsFilter(whitelistCfg.value, 'Mail', '', ['invoice-123456.pdf'])).toEqual({
        allow: true,
        reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.OK,
      });
      expect(evaluateSmsFilter(whitelistCfg.value, 'Mail', '', ['invoice-spam-123456.pdf'])).toEqual({
        allow: false,
        reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.DENY_KEYWORD,
      });
      // Filename containing numeric code with empty body is never treated as OTP.
      expect(evaluateSmsFilter(whitelistCfg.value, 'Bank', '', ['验证码_654321.pdf'])).toEqual({
        allow: false,
        reason: MOBILE_ASSISTANT_SMS_FILTER_REASON.WHITELIST_MISS,
      });
    }

    // Dispatch rules match attachment filenames cleanly.
    const invoiceRule = {
      enabled: true,
      deviceId: null,
      webhookId: null,
      senderContains: null,
      bodyContains: 'invoice 发票',
      skipOtp: true,
    };
    expect(matchSmsDispatchRules([invoiceRule], {
      deviceId: null,
      webhookId: 'wh-1',
      sender: 'finance',
      body: '',
      attachments: [{ filename: '2026_发票_654321.pdf' }],
    })).toHaveLength(1);

    // Bounded daemon payload includes attachment manifest and stays <= 8 KiB even with huge filenames.
    const manifestPayload = buildBoundedSmsRuleDaemonPayload({
      serverId: 'srv-1',
      sessionName: 'deck_finance_brain',
      commandId: 'cmd-att',
      message: {
        ruleName: 'Invoice',
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        deviceName: 'iPhone',
        sender: '95555',
        body: '',
        receivedAt: 1_700_000_000_000,
        prompt: 'Process attached invoice',
        attachments: [
          { id: 'smsatt_0123456789abcdef01234567', filename: 'invoice.pdf', mimeType: 'application/pdf', sizeBytes: 2048 },
        ],
      },
    });
    expect(manifestPayload.envelopeBytes).toBeLessThanOrEqual(MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES);
    expect(manifestPayload.text).toContain('(attachment only)');
    expect(manifestPayload.text).toContain('mobile_sms_read({ attachmentId: "smsatt_0123456789abcdef01234567" })');

    const hugeManifest = buildBoundedSmsRuleDaemonPayload({
      serverId: 'srv-1',
      sessionName: 'deck_finance_brain',
      commandId: 'cmd-huge',
      message: {
        ruleName: 'Huge',
        source: MOBILE_ASSISTANT_SMS_SOURCE.IOS_SHORTCUT,
        deviceName: 'iPhone',
        sender: '95555',
        body: '文'.repeat(2_000),
        receivedAt: 1_700_000_000_000,
        prompt: 'Keep prompt intact '.repeat(40),
        attachments: Array.from({ length: 5 }, (_, i) => ({
          id: `smsatt_${String(i).padStart(24, '0')}`,
          filename: `${'发'.repeat(175)}.pdf`,
          mimeType: 'application/pdf',
          sizeBytes: 999999,
        })),
      },
    });
    expect(hugeManifest.envelopeBytes).toBeLessThanOrEqual(MOBILE_ASSISTANT_SMS_CLUSTER_MAX_ENVELOPE_BYTES);

    // Daemon token route allowlist permits FULL owner daemon on attachment download, denies CONTROLLED.
    const downloadPath = MOBILE_ASSISTANT_SMS_API_PATH.attachmentById('smsatt_0123456789abcdef01234567');
    expect(matchDaemonTokenRoute('GET', downloadPath, NODE_ROLE.FULL)).toBeDefined();
    expect(matchDaemonTokenRoute('GET', downloadPath, NODE_ROLE.CONTROLLED)).toBeUndefined();
    expect(matchDaemonTokenRoute('DELETE', downloadPath, NODE_ROLE.FULL)).toBeUndefined();
  });

  it('distinguishes reused sourceMsgId notifications by canonical metadata and validates optional rule text strictly', () => {
    const k1 = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      appName: 'Alipay',
      sender: 'Alipay',
      title: 'Paid',
      body: 'Order paid',
      metadata: { amount: 100, merchant: 'A' },
      receivedAt: 1_700_000_000_000,
    });
    const k2 = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      appName: 'Alipay',
      sender: 'Alipay',
      title: 'Paid',
      body: 'Order paid',
      metadata: { amount: 200, merchant: 'A' },
      receivedAt: 1_700_000_000_000,
    });
    const k1Retry = computeSmsDedupKey({
      source: MOBILE_ASSISTANT_SMS_SOURCE.ANDROID_NOTIFICATION,
      category: MOBILE_ASSISTANT_EVENT_CATEGORY.TRANSACTION,
      deviceId: 'dev-1',
      sourceMsgId: '42',
      appName: 'Alipay',
      sender: 'Alipay',
      title: 'Paid',
      body: 'Order paid',
      metadata: { merchant: 'A', amount: 100 },
      receivedAt: 1_700_000_000_000,
    });
    expect(k1).not.toBe(k2);
    expect(k1).toBe(k1Retry);

    expect(validateSmsOptionalText(undefined, 'titleContains', 10)).toEqual({ ok: true, value: undefined });
    expect(validateSmsOptionalText(null, 'titleContains', 10)).toEqual({ ok: true, value: null });
    expect(validateSmsOptionalText('   ', 'titleContains', 10)).toEqual({ ok: true, value: null });
    expect(validateSmsOptionalText(' ok ', 'titleContains', 10)).toEqual({ ok: true, value: 'ok' });
    expect(validateSmsOptionalText('12345678901', 'titleContains', 10).ok).toBe(false);
    expect(validateSmsOptionalText(42, 'titleContains', 10).ok).toBe(false);
  });
});
