/**
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import type { AdvisoryDriftAlertPayload } from '@shared/advisory-council-drift.js';

const { ackMock } = vi.hoisted(() => ({
  ackMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'zh-CN', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  acknowledgeAdvisoryCouncilDriftAlert: ackMock,
}));

import { AdvisoryCouncilDriftAlertPill } from '../src/components/AdvisoryCouncilDriftAlertPill.js';
import {
  __resetAdvisoryCouncilStoreForTests,
  setAdvisoryCouncilDriftAlertUpdate,
} from '../src/stores/advisory-council-store.js';

function makeAlert(overrides: Partial<AdvisoryDriftAlertPayload> = {}): AdvisoryDriftAlertPayload {
  return {
    alertId: 'adrift_1',
    sessionName: 'deck_app_brain',
    driftClass: 'goal_drift',
    summary: 'Switched away from requested task scope.',
    trigger: 'milestone',
    advisorSessionName: 'deck_sub_adv1',
    advisorLabel: 'Risk Challenger',
    acknowledged: false,
    acknowledgedAt: null,
    createdAt: 1000,
    ...overrides,
  };
}

describe('AdvisoryCouncilDriftAlertPill & Phase 2 locale/CSS guards', () => {
  let setItemSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    __resetAdvisoryCouncilStoreForTests();
    ackMock.mockReset();
    setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  });

  afterEach(() => {
    setItemSpy.mockRestore();
    cleanup();
  });

  it('renders collapsed amber pill, expands drawer, acknowledges cleanly, and writes zero localStorage', async () => {
    const alert = makeAlert();
    ackMock.mockResolvedValue({
      ok: true,
      alert: { ...alert, acknowledged: true, acknowledgedAt: 2000 },
    });

    const { getByTestId, queryByTestId } = render(
      <AdvisoryCouncilDriftAlertPill
        eventId="advisory-drift:adrift_1"
        initialAlert={alert}
        serverId="srv_1"
      />,
    );

    expect(getByTestId('advisory-council-drift-pill')).toBeTruthy();
    expect(queryByTestId('advisory-council-drift-drawer')).toBeNull();

    fireEvent.click(getByTestId('advisory-council-drift-pill-btn'));
    expect(getByTestId('advisory-council-drift-drawer')).toBeTruthy();
    expect(getByTestId('advisory-council-drift-summary').textContent).toBe(alert.summary);

    fireEvent.click(getByTestId('advisory-council-drift-ack-btn'));
    await waitFor(() => expect(ackMock).toHaveBeenCalledWith('srv_1', 'adrift_1', 'deck_app_brain', undefined));
    await waitFor(() => {
      expect(getByTestId('advisory-council-drift-pill').className).toContain('is-acked');
    });
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('updates live from external store when acknowledged elsewhere', async () => {
    const alert = makeAlert({ alertId: 'adrift_live' });
    const { getByTestId } = render(
      <AdvisoryCouncilDriftAlertPill
        eventId="advisory-drift:adrift_live"
        initialAlert={alert}
        serverId="srv_1"
      />,
    );
    expect(getByTestId('advisory-council-drift-pill').className).not.toContain('is-acked');

    setAdvisoryCouncilDriftAlertUpdate({ ...alert, acknowledged: true, acknowledgedAt: 3000 }, { serverId: 'srv_1' });
    await waitFor(() => {
      expect(getByTestId('advisory-council-drift-pill').className).toContain('is-acked');
    });
    expect(setItemSpy).not.toHaveBeenCalled();
  });

  it('renders and acknowledges missed_commitment alerts cleanly', async () => {
    const alert = makeAlert({
      alertId: 'adrift_mc',
      driftClass: 'missed_commitment',
      trigger: 'commitment_followup',
      summary: 'Deferred merge was never scheduled or executed.',
    });
    ackMock.mockResolvedValue({
      ok: true,
      alert: { ...alert, acknowledged: true, acknowledgedAt: 4000 },
    });

    const { getByTestId } = render(
      <AdvisoryCouncilDriftAlertPill
        eventId="advisory-drift:adrift_mc"
        initialAlert={alert}
        serverId="srv_1"
      />,
    );

    expect(getByTestId('advisory-council-drift-pill-btn').textContent).toContain('advisoryCouncil.driftAlert.classes.missed_commitment');
    fireEvent.click(getByTestId('advisory-council-drift-pill-btn'));
    expect(getByTestId('advisory-council-drift-summary').textContent).toBe(alert.summary);

    fireEvent.click(getByTestId('advisory-council-drift-ack-btn'));
    await waitFor(() => expect(ackMock).toHaveBeenCalledWith('srv_1', 'adrift_mc', 'deck_app_brain', undefined));
    await waitFor(() => {
      expect(getByTestId('advisory-council-drift-pill').className).toContain('is-acked');
    });
  });

  it('ships complete 7-locale drift copy with ZERO L0/L1/L2 jargon and ZERO 副脑 wording', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'];
    const flattenValues = (obj: unknown): string[] => {
      if (typeof obj === 'string') return [obj];
      if (!obj || typeof obj !== 'object') return [];
      return Object.values(obj).flatMap(flattenValues);
    };

    for (const loc of locales) {
      const json = JSON.parse(
        readFileSync(resolve(__dirname, `../src/i18n/locales/${loc}.json`), 'utf8'),
      ) as { advisoryCouncil?: { driftWatchdog?: unknown; driftAlert?: unknown } };

      const dw = json.advisoryCouncil?.driftWatchdog;
      const da = json.advisoryCouncil?.driftAlert as { classes?: Record<string, string> } | undefined;
      expect(dw, `${loc} missing driftWatchdog`).toBeTruthy();
      expect(da, `${loc} missing driftAlert`).toBeTruthy();
      expect(da?.classes?.missed_commitment, `${loc} missing missed_commitment class label`).toBeTruthy();

      const allStrings = [...flattenValues(dw), ...flattenValues(da)];
      for (const s of allStrings) {
        expect(s, `${loc} contains internal tier jargon: ${s}`).not.toMatch(/\bL[012]\b/);
        expect(s, `${loc} contains forbidden term 副脑: ${s}`).not.toContain('副脑');
      }
    }

    const zhCn = JSON.parse(
      readFileSync(resolve(__dirname, '../src/i18n/locales/zh-CN.json'), 'utf8'),
    ) as { advisoryCouncil: { driftWatchdog: { title: string } } };
    expect(zhCn.advisoryCouncil.driftWatchdog.title).toBe('后台防跑偏巡检');

    const en = JSON.parse(
      readFileSync(resolve(__dirname, '../src/i18n/locales/en.json'), 'utf8'),
    ) as { advisoryCouncil: { driftWatchdog: { title: string } } };
    expect(en.advisoryCouncil.driftWatchdog.title).toBe('Background Drift Check');

    const darkCss = readFileSync(resolve(__dirname, '../src/styles/31-advisory-council.css'), 'utf8');
    const lightCss = readFileSync(resolve(__dirname, '../src/styles/light/22-advisory-council.css'), 'utf8');
    for (const sel of ['.advisory-council-drift-setting', '.advisory-council-drift-source-badge', '.advisory-council-drift-pill', '.advisory-council-drift-drawer']) {
      expect(darkCss).toContain(sel);
      expect(lightCss).toContain(sel);
    }
  });
});
