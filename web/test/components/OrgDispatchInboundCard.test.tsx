/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';
import fs from 'node:fs';
import path from 'node:path';
import {
  ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE,
  ORG_DISPATCH_RECEIPT_FOOTER_LINE,
  ORG_DISPATCH_REPORT_ACTION,
  formatOrgDispatchEnvelope,
  parseOrgDispatchDeliveryMessage,
} from '@shared/org-dispatches.js';
import { buildCollabInboundMessageText } from '@shared/cross-server-collab.js';
import { parseCollabInboundMessage } from '@shared/cross-server-collab-markers.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.sender) return `${key}:${String(params.sender)}`;
      if (params?.server) return `${key}:${String(params.server)}`;
      if (params?.target) return `${key}:${String(params.target)}`;
      return key;
    },
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

const storeMocks = vi.hoisted(() => ({
  units: [] as Array<{ id: string; name: string }>,
  dispatches: [] as Array<Record<string, unknown>>,
}));

vi.mock('../../src/stores/org-units-store.js', () => ({
  useOrgUnitsSnapshot: () => ({
    units: storeMocks.units,
    bindings: [],
    version: 1,
    updatedAt: 1,
    loading: false,
    loaded: true,
    error: null,
  }),
}));

vi.mock('../../src/stores/org-dispatches-store.js', () => ({
  useOrgDispatches: () => ({
    dispatches: storeMocks.dispatches,
    loading: false,
    loaded: true,
    error: null,
    refresh: async () => storeMocks.dispatches,
  }),
}));

import { OrgDispatchInboundCard } from '../../src/components/opc/OrgDispatchInboundCard.js';
import { extractOrgDispatchPreviewFromMessage } from '../../src/components/opc/org-dispatch-display.js';
import { CollabMessageCard } from '../../src/components/CollabMessageCard.js';
import { MessagePinsBar } from '../../src/components/MessagePinsBar.js';

function makeDeliveryMessage(overrides?: {
  dispatchId?: string;
  fromUnitId?: string;
  toUnitId?: string;
  title?: string;
  details?: string;
}): string {
  const dispatchId = overrides?.dispatchId ?? 'od_100';
  const fromUnitId = overrides?.fromUnitId ?? 'ou_ceo';
  const toUnitId = overrides?.toUnitId ?? 'ou_sales';
  const title = overrides?.title ?? '整理本周外贸报价单';
  const details = overrides?.details ?? '核对欧洲与北美客户报价并汇总毛利率。';
  const env = formatOrgDispatchEnvelope({
    orgDispatchId: dispatchId,
    fromUnitId,
    toUnitId,
    title,
    replyTo: 'deck_u661f_brain',
    reportAction: ORG_DISPATCH_REPORT_ACTION,
  });
  return [
    env,
    `Task: ${title}`,
    ...(details ? [`Details: ${details}`] : []),
    `Receipt (${ORG_DISPATCH_REPORT_ACTION}):`,
    `- Completed: dispatch={ dispatchId: "${dispatchId}", targetUnitId: "${toUnitId}", status: "completed", resultSummary: "..." }`,
    ORG_DISPATCH_RECEIPT_FOOTER_LINE,
    ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE,
  ].join('\n');
}

describe('OrgDispatchInboundCard & preview stripping', () => {
  afterEach(() => {
    cleanup();
    storeMocks.units = [];
    storeMocks.dispatches = [];
  });

  it('renders clean same-server inbound dispatch card without raw envelope/JSON/receipt boilerplate, with expandable protocol details and live status badge', () => {
    storeMocks.units = [{ id: 'ou_ceo', name: '总经理办公室' }];
    storeMocks.dispatches = [{
      id: 'row_1',
      userId: 'u1',
      dispatchId: 'od_100',
      fromUnitId: 'ou_ceo',
      fromUnitName: '总经理办公室',
      fromServerId: 'srv-1',
      fromSessionKey: 'deck_u661f_brain',
      targetUnitId: 'ou_sales',
      targetServerId: 'srv-1',
      targetSessionKey: 'deck_sales_brain',
      title: '整理本周外贸报价单',
      summary: '核对欧洲与北美客户报价并汇总毛利率。',
      resultSummary: null,
      taskId: null,
      status: 'dispatched',
      deliveredAt: 1000,
      completedAt: null,
      needsDecision: true,
      createdAt: 1000,
      updatedAt: 1000,
    }];

    const raw = makeDeliveryMessage();
    const parsed = parseOrgDispatchDeliveryMessage(raw)!;
    expect(parsed).not.toBeNull();

    const { getByTestId, queryByTestId, container } = render(
      <OrgDispatchInboundCard
        parsed={parsed}
        leadingSender={{
          kind: 'sender',
          sessionName: 'deck_u661f_u706b_brain',
          label: '星火外贸一人集团',
        }}
        eventId="ev_1"
      />,
    );

    const text = container.textContent ?? '';
    expect(getByTestId('org-dispatch-inbound-title').textContent).toBe('整理本周外贸报价单');
    expect(getByTestId('org-dispatch-inbound-details').textContent).toContain('核对欧洲与北美客户报价并汇总毛利率。');
    expect(getByTestId('org-dispatch-inbound-sender').textContent).toContain('总经理办公室');
    expect(getByTestId('org-dispatch-inbound-status').textContent).toBe('opcHub.dispatchStatus.needs_decision');

    // No raw protocol comment, JSON, Task:/Details: prefixes, raw session key, or receipt boilerplate visible by default.
    expect(text).not.toContain('IMCODES_ORG_DISPATCH_START');
    expect(text).not.toContain('report_dispatch');
    expect(text).not.toContain('Never mark blockers');
    expect(text).not.toContain('deck_u661f_u706b_brain');
    expect(text).not.toContain('Task:');
    expect(text).not.toContain('Details:');
    expect(queryByTestId('org-dispatch-inbound-protocol-panel')).toBeNull();

    // Expanding protocol details reveals dispatch ID, sender session, and raw message.
    fireEvent.click(getByTestId('org-dispatch-inbound-protocol-toggle'));
    const panel = getByTestId('org-dispatch-inbound-protocol-panel');
    expect(panel.textContent).toContain('od_100');
    expect(panel.textContent).toContain('deck_u661f_u706b_brain');
    expect(panel.textContent).toContain('IMCODES_ORG_DISPATCH_START');
  });

  it('gracefully handles missing store entry, missing fromUnitId, and title-only dispatch', () => {
    const parsed = parseOrgDispatchDeliveryMessage(makeDeliveryMessage({
      dispatchId: 'od_missing',
      fromUnitId: undefined,
      title: 'Title Only Dispatch',
      details: '',
    }))!;
    const { getByTestId, queryByTestId } = render(
      <OrgDispatchInboundCard
        parsed={parsed}
        leadingSender={{ kind: 'sender', sessionName: 'deck_ceo', label: 'CEO Office' }}
        eventId="ev_2"
      />,
    );
    expect(getByTestId('org-dispatch-inbound-title').textContent).toBe('Title Only Dispatch');
    expect(queryByTestId('org-dispatch-inbound-details')).toBeNull();
    expect(queryByTestId('org-dispatch-inbound-status')).toBeNull();
    expect(getByTestId('org-dispatch-inbound-sender').textContent).toContain('CEO Office');
    expect(getByTestId('org-dispatch-inbound-sender').textContent).not.toContain('deck_ceo');
  });

  it('formats raw Chinese session keys and legacy bare slugs in leadingSender.label when unit name is absent', () => {
    const parsed = parseOrgDispatchDeliveryMessage(makeDeliveryMessage({
      dispatchId: 'od_raw_sender',
      fromUnitId: undefined,
      title: 'Raw Sender Dispatch',
      details: '',
    }))!;
    const { getByTestId } = render(
      <OrgDispatchInboundCard
        parsed={parsed}
        leadingSender={{
          kind: 'sender',
          sessionName: 'deck_u8463_u4e8b_u957f_u529e_u516c_u5ba4_brain',
          label: 'u8463_u4e8b_u957f_u529e_u516c_u5ba4',
        }}
        eventId="ev_raw_sender"
      />,
    );
    expect(getByTestId('org-dispatch-inbound-sender').textContent).toContain('董事长办公室');
    expect(getByTestId('org-dispatch-inbound-sender').textContent).not.toContain('u8463');
    expect(getByTestId('org-dispatch-inbound-sender').textContent).not.toContain('deck_');
  });

  it('renders cross-server org dispatches cleanly inside CollabMessageCard while preserving jump and raw envelope details', () => {
    const delivery = makeDeliveryMessage({ dispatchId: 'od_cross_1', title: '跨机巡检任务' });
    const wrapped = buildCollabInboundMessageText({
      messageId: 'msg-1',
      correlationId: 'corr-1',
      fromServerId: 'srv-a',
      fromServerName: 'Alpha',
      fromSession: 'deck_alpha_brain',
      fromProject: 'alpha',
      targetSession: 'deck_beta_brain',
      body: delivery,
      createdAt: 1_700_000_000_000,
    });

    const collab = parseCollabInboundMessage(wrapped);
    expect(collab).not.toBeNull();
    expect(extractOrgDispatchPreviewFromMessage(wrapped)).toBe('跨机巡检任务 — 核对欧洲与北美客户报价并汇总毛利率。');
    const onCollabJump = vi.fn();
    const { container, getByTestId } = render(
      <CollabMessageCard message={collab!} eventId="ev_collab_1" onCollabJump={onCollabJump} />,
    );

    const visibleText = container.textContent ?? '';
    expect(getByTestId('org-dispatch-inbound-title').textContent).toBe('跨机巡检任务');
    expect(visibleText).not.toContain('IMCODES_ORG_DISPATCH_START');
    expect(visibleText).not.toContain('report_dispatch');
    expect(visibleText).not.toContain('Never mark blockers');

    // Cross-server jump button remains intact.
    fireEvent.click(container.querySelector('.chat-collab-card-jump') as HTMLButtonElement);
    expect(onCollabJump).toHaveBeenCalledTimes(1);

    // Expanding Collab details reveals dispatch ID and raw envelope.
    fireEvent.click(container.querySelector('.chat-collab-card-toggle') as HTMLButtonElement);
    expect(container.querySelector('.chat-collab-card-details')?.textContent).toContain('od_cross_1');
  });

  it('strips protocol headers in extractOrgDispatchPreviewFromMessage and MessagePinsBar while leaving ordinary mid-text mentions untouched', () => {
    const sameServerRaw = [
      '<imcodes-agent-delegation-sender-v1>',
      'Message from IM.codes session: deck_ceo_brain (label: CEO)',
      '',
      makeDeliveryMessage({ title: '核对季度预算', details: '对比上季支出与实际回款。' }),
    ].join('\n');
    expect(extractOrgDispatchPreviewFromMessage(sameServerRaw)).toBe('核对季度预算 — 对比上季支出与实际回款。');

    const ordinary = 'We discussed <!-- IMCODES_ORG_DISPATCH_START {"title":"x"} earlier in docs.';
    expect(extractOrgDispatchPreviewFromMessage(ordinary)).toBeNull();

    const { getByText, container } = render(
      <MessagePinsBar
        pins={[{
          id: 'pin_1',
          sessionName: 'deck_sales_brain',
          eventId: 'ev_1',
          eventType: 'user.message',
          eventTs: 1_700_000_000_000,
          text: sameServerRaw,
          createdAt: 1_700_000_000_000,
        }]}
        currentSessionName="deck_sales_brain"
        expanded
        onLocate={() => {}}
        onUnpin={() => {}}
      />,
    );
    expect(getByText('核对季度预算 — 对比上季支出与实际回款。')).toBeTruthy();
    expect(container.textContent).not.toContain('IMCODES_ORG_DISPATCH_START');
    expect(container.textContent).not.toContain('report_dispatch');
  });

  it('keeps all 7 locale files in exact key parity for opcHub.inboundCard and imports dark CSS before Liquid Glass', () => {
    const localesDir = path.resolve(__dirname, '../../src/i18n/locales');
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const enJson = JSON.parse(fs.readFileSync(path.join(localesDir, 'en.json'), 'utf8')) as {
      opcHub?: { inboundCard?: Record<string, string> };
    };
    const expectedKeys = Object.keys(enJson.opcHub?.inboundCard ?? {}).sort();
    expect(expectedKeys.length).toBe(10);
    for (const locale of locales) {
      const json = JSON.parse(fs.readFileSync(path.join(localesDir, `${locale}.json`), 'utf8')) as {
        opcHub?: { inboundCard?: Record<string, string> };
      };
      expect(Object.keys(json.opcHub?.inboundCard ?? {}).sort()).toEqual(expectedKeys);
    }

    const stylesCss = fs.readFileSync(path.resolve(__dirname, '../../src/styles.css'), 'utf8');
    const importIdx = stylesCss.indexOf('./styles/36-org-dispatch-inbound.css');
    const glassIdx = stylesCss.indexOf('Global Apple Liquid Glass Shell');
    expect(importIdx).toBeGreaterThan(-1);
    expect(glassIdx).toBeGreaterThan(importIdx);

    const lightStylesCss = fs.readFileSync(path.resolve(__dirname, '../../src/styles-light.css'), 'utf8');
    expect(lightStylesCss).toContain('./styles/light/26-org-dispatch-inbound.css');
  });
});
