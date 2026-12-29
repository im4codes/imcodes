import { describe, expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import {
  extractAllowlistedPublicRejectionText,
  extractSafeUpstreamRejectionMessage,
} from '../../src/agent/providers/acp-safe-error-text.js';
import { TraeCliProvider } from '../../src/agent/providers/trae-cli.js';
import { CodeBuddyChinaProvider } from '../../src/agent/providers/codebuddy.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';

describe('ACP safe upstream rejection extraction', () => {
  it('surfaces real TRAE CLI -32603 membership rejection cleanly without query string or false AUTH_FAILED', () => {
    const traeErr = new RequestError(-32603, 'Internal error', {
      message: '会员可使用 CLI 功能，请升级权益 (https://www.trae.cn/pricing?utm_source=traecli&utm_content=login_blocked)',
      trae_error_info: 'other',
      additional_details: null,
      turn_id: '01a2c314-31a6-7953-9055-7a81b083cfa6',
      will_retry: false,
    });

    expect(extractSafeUpstreamRejectionMessage(traeErr)).toBe('会员可使用 CLI 功能，请升级权益');

    const provider = new TraeCliProvider();
    const normalized = (provider as any).normalizeErrorCore(traeErr);
    expect(normalized.code).toBe(PROVIDER_ERROR_CODES.PROVIDER_ERROR);
    expect(normalized.message).toBe('TRAE CLI: 会员可使用 CLI 功能，请升级权益');
    expect(normalized.message).not.toContain('utm_source');
    expect(normalized.message).not.toContain('login_blocked');
  });

  it('surfaces English and Chinese subscription/plan upgrade rejections and preserves model-tier rejections', () => {
    expect(
      extractAllowlistedPublicRejectionText('Membership required to use CLI. Please upgrade your plan.'),
    ).toBe('Membership required to use CLI. Please upgrade your plan.');
    expect(
      extractAllowlistedPublicRejectionText('Please upgrade your subscription to use CLI (https://example.com/pricing?utm_content=login_blocked)'),
    ).toBe('Please upgrade your subscription to use CLI');
    expect(
      extractAllowlistedPublicRejectionText('当前账号类型暂不支持该模型。'),
    ).toBe('当前账号类型暂不支持该模型。');

    const displayMsgErr = new RequestError(-32603, 'Internal error', {
      displayMsg: { en: 'Your account type does not support this model.' },
    });
    const cb = new CodeBuddyChinaProvider();
    expect((cb as any).normalizeErrorCore(displayMsgErr)).toMatchObject({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'CodeBuddy China: Your account type does not support this model.',
    });

    const tierErr = new RequestError(-32603, 'Internal error', {
      details: '400 model [hy3] is not allowed for user type [personal_free_user] (01a27ea7a7d97f3caf3513fc85442c3a/01a27ea7-9d2a-78df-abee-a66ede5bb4d0).',
    });
    expect((cb as any).normalizeErrorCore(tierErr)).toMatchObject({
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
      message: 'CodeBuddy China: 400 model [hy3] is not allowed for user type [personal_free_user]',
    });
  });

  it('fails closed on paths, tokens, sensitive URLs, prompts, stack traces, and non-allowlisted text', () => {
    const provider = new TraeCliProvider();
    const sensitiveCases = [
      new RequestError(-32603, 'Internal error', {
        message: '会员可使用 CLI 功能，请升级权益 (https://evil.example/cb?token=SECRET123)',
      }),
      new RequestError(-32603, 'Internal error', {
        message: '会员可使用 CLI 功能，请升级权益 (https://user:pass@evil.example/pricing)',
      }),
      new RequestError(-32603, 'Internal error', {
        message: '会员可使用 CLI 功能，请升级权益 /Users/alice/secret.json',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'Your account type does not support this model. https://evil.example/x?foo=1',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijkl',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'sk-1234567890abcdef failed upstream',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'User prompt echoed: hello world at /home/alice/project/src/index.ts:12',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'Unexpected internal error: foo bar baz',
      }),
      // Free-text suffix / newline / token appended to allowlisted entitlement phrase MUST fail closed
      new RequestError(-32603, 'Internal error', {
        message: 'Membership required to use CLI user prompt hello world',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'Please upgrade your plan to use CLI\nmy secret is hello',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'Please upgrade your plan to use CLI ghp_FAKEexample123',
      }),
      new RequestError(-32603, 'Internal error', {
        message: '会员可使用 CLI 功能，请升级权益 附加提示词',
      }),
      new RequestError(-32603, 'Internal error', {
        message: '会员可使用 CLI 功能，请升级权益\n秘密内容',
      }),
    ];

    for (const err of sensitiveCases) {
      const normalized = (provider as any).normalizeErrorCore(err);
      expect(normalized.code).toBe(PROVIDER_ERROR_CODES.PROVIDER_ERROR);
      expect(normalized.message).toBe('TRAE CLI ACP request failed.');
    }
  });

  it('does not trigger AUTH_FAILED from login_blocked in pricing URL (including sensitive or bare URLs), while preserving genuine AUTH_FAILED from record.message and data.message', () => {
    const provider = new TraeCliProvider();
    const urlNoiseCases = [
      new RequestError(
        -32603,
        'Internal error (https://www.trae.cn/pricing?utm_content=login_blocked)',
      ),
      new RequestError(-32603, 'Internal error', {
        details: '会员可使用 CLI 功能，请升级权益 (https://www.trae.cn/pricing?utm_content=login_blocked&token=example)',
      }),
      new RequestError(-32603, 'Internal error', {
        details: '会员可使用 CLI 功能，请升级权益 https://www.trae.cn/pricing?utm_content=login_blocked',
      }),
      new RequestError(-32603, 'Internal error', {
        message: 'credential format mismatch',
      }),
    ];
    for (const err of urlNoiseCases) {
      const normalized = (provider as any).normalizeErrorCore(err);
      expect(normalized.code).toBe(PROVIDER_ERROR_CODES.PROVIDER_ERROR);
      expect(normalized.message).toBe('TRAE CLI ACP request failed.');
    }

    for (const authMsg of ['Authentication required', 'Please run login to continue', '401 Unauthorized']) {
      const authErr = new RequestError(-32000, authMsg);
      const normalized = (provider as any).normalizeErrorCore(authErr);
      expect(normalized.code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    }

    for (const dataAuthMsg of ['Authentication required', 'Please run login']) {
      const dataAuthErr = new RequestError(-32603, 'Internal error', { message: dataAuthMsg });
      const normalized = (provider as any).normalizeErrorCore(dataAuthErr);
      expect(normalized.code).toBe(PROVIDER_ERROR_CODES.AUTH_FAILED);
    }
  });
});
