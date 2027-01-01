/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import {
  QUICK_COLLAB_LIMITS,
  QUICK_COLLAB_TARGET_KINDS,
  QUICK_COLLAB_TIMELINE_EVENTS,
  buildQuickCollabDefaultName,
  buildQuickCollabInboundText,
  parseQuickCollabInboundMessage,
} from '@shared/quick-collab-agents.js';
import { sanitizeProjectName } from '@shared/sanitize-project-name.js';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'quick_collab_approval.kind_sub') return '子会话';
      if (key === 'quick_collab.woke_targets_badge') return `已唤醒 ${String(opts?.targets ?? '')}`;
      if (opts) return `${key}:${JSON.stringify(opts)}`;
      return key;
    },
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

import { QuickCollabInboundCard } from '../../src/components/QuickCollabInboundCard.js';
import { __ChatEventForTests } from '../../src/components/ChatView.js';

describe('Alias-only quick-collab display formatting', () => {
  afterEach(() => {
    cleanup();
  });

  it('hides truncated 64-char raw Chinese session keys in inbound card while keeping raw envelope in details', () => {
    const project = '董事长办公室技术与工具对接部';
    const sessionKey = `deck_${sanitizeProjectName(project)}_brain`;
    expect(sessionKey.length).toBeGreaterThan(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS);

    const truncatedAlias = buildQuickCollabDefaultName({
      serverName: 'office',
      serverId: 'srv-office',
      sessionKey,
      targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
    });
    expect([...truncatedAlias].length).toBe(QUICK_COLLAB_LIMITS.MAX_ALIAS_CHARS);
    expect(truncatedAlias).toContain('deck_u8463_');

    const inboundRaw = buildQuickCollabInboundText({
      messageId: 'msg-trunc-1',
      correlationId: 'corr-trunc-1',
      originServerId: 'srv-origin',
      originServerName: 'peer',
      originSessionKey: 'deck_peer_brain',
      originAlias: 'peer:deck_peer_brain',
      targetServerId: 'srv-office',
      targetSessionKey: sessionKey,
      targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
      targetAlias: truncatedAlias,
      body: '请确认截断别名的显示效果。',
      hopCount: 1,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });
    const parsed = parseQuickCollabInboundMessage(inboundRaw);
    expect(parsed).not.toBeNull();
    expect(parsed!.toAlias).toBe(truncatedAlias);

    const { container } = render(
      <QuickCollabInboundCard
        message={parsed!}
        eventId="ev-trunc-1"
        onCollabJump={vi.fn()}
      />,
    );

    const header = container.querySelector('.chat-collab-card-header')!;
    expect(header.textContent).toContain('→ @office');
    expect(header.textContent).not.toContain('deck_');
    expect(header.textContent).not.toContain('u8463');
    expect(header.textContent).not.toContain('deck_peer_brain');
    expect(header.textContent).toContain('peer · peer');

    // Expanding protocol details preserves the original wire alias & envelope intact.
    fireEvent.click(container.querySelector('.chat-collab-card-toggle') as HTMLButtonElement);
    const detailsText = container.querySelector('.chat-collab-card-details')?.textContent ?? '';
    expect(detailsText).toContain(`@${truncatedAlias}`);
    expect(detailsText).toContain('deck_peer_brain');
  });

  it('formats composite, sub, truncated, and custom-colon aliases cleanly in quick_collab.reply wokeTargets badge', () => {
    const longKey = `deck_${sanitizeProjectName('董事长办公室技术与工具对接部')}_brain`;
    const truncatedAlias = buildQuickCollabDefaultName({
      serverName: 'office',
      serverId: 'srv-office',
      sessionKey: longKey,
      targetKind: QUICK_COLLAB_TARGET_KINDS.MAIN,
    });

    const { getByTestId } = render(
      <__ChatEventForTests
        event={{
          eventId: 'ev-qc-reply-woke-1',
          sessionId: 'deck_host_brain',
          ts: 1_700_000_000_000,
          seq: 1,
          epoch: 1,
          source: 'daemon',
          confidence: 'authoritative',
          type: QUICK_COLLAB_TIMELINE_EVENTS.REPLY,
          payload: {
            correlationId: 'corr-woke-1',
            threadId: 'thr-woke-1',
            fromServerId: 'srv-office',
            fromServerName: 'office',
            fromSessionKey: 'deck_cd_brain',
            fromKind: 'main',
            fromAlias: 'office:deck_cd_brain',
            replyText: '已收到。',
            wokeTargets: [
              'office:deck_cd_brain',
              'office:deck_sub_abc123:abc123',
              truncatedAlias,
              'My Team: Notes',
            ],
          },
        } as any}
        visible
        onCollabJump={vi.fn()}
      />,
    );

    const badge = getByTestId('quick-collab-woke-targets');
    expect(badge.textContent).toBe('已唤醒 @office:cd, @office:子会话, @office, @My Team: Notes');
    expect(badge.textContent).not.toContain('deck_');
    expect(badge.textContent).not.toContain('abc123');
    expect(badge.textContent).not.toContain('u8463');
  });
});
