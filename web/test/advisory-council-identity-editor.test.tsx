/**
 * @vitest-environment jsdom
 */
import { h } from 'preact';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  updateAdvisoryCouncilIdentities: vi.fn(),
}));

vi.mock('../src/api/advisory-council.js', () => ({
  updateAdvisoryCouncilIdentities: apiMocks.updateAdvisoryCouncilIdentities,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown> | string) => {
      if (typeof opts === 'string') return opts;
      return key;
    },
  }),
}));

import { AdvisoryCouncilIdentityEditor } from '../src/components/AdvisoryCouncilIdentityEditor.js';
import type { AdvisoryCouncilConfig } from '@shared/advisory-council.js';

const LOCALES = ['en', 'zh-CN', 'zh-TW', 'es', 'ru', 'ja', 'ko'] as const;

describe('AdvisoryCouncilIdentityEditor & 7-locale parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('preserves dirty shared and individual drafts across parent re-renders and saves independently', async () => {
    const baseConfig: AdvisoryCouncilConfig = {
      templateId: 'general_3',
      sharedIdentity: 'Initial shared',
      slots: [
        { slotId: 'slot_1', roleKey: 'architect', roleLabel: 'Architect', roleGuidance: 'Focus arch', sessionName: 'deck_sub_1' },
        { slotId: 'slot_2', roleKey: 'risk', roleLabel: 'Risk', roleGuidance: 'Focus risk', sessionName: 'deck_sub_2' },
      ],
      updatedAt: 1000,
    };
    const onConfigUpdated = vi.fn();

    const { getByTestId, rerender } = render(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: baseConfig,
      onConfigUpdated,
      testIdPrefix: 'id-ed',
    }));

    fireEvent.click(getByTestId('id-ed-shared-toggle'));
    const sharedTa = getByTestId('id-ed-shared-textarea') as HTMLTextAreaElement;
    fireEvent.input(sharedTa, { target: { value: 'Draft shared rule' } });

    fireEvent.click(getByTestId('id-ed-slot-toggle-slot_1'));
    const slotTa = getByTestId('id-ed-slot-textarea-slot_1') as HTMLTextAreaElement;
    fireEvent.input(slotTa, { target: { value: 'Draft arch guidance' } });

    // Parent re-renders with new object identity & updated timestamp: dirty drafts must survive!
    rerender(h(AdvisoryCouncilIdentityEditor, {
      serverId: 'srv_1',
      sessionName: 'deck_app_brain',
      config: { ...baseConfig, updatedAt: 2000, slots: [...baseConfig.slots] },
      onConfigUpdated,
      testIdPrefix: 'id-ed',
    }));
    expect((getByTestId('id-ed-shared-textarea') as HTMLTextAreaElement).value).toBe('Draft shared rule');
    expect((getByTestId('id-ed-slot-textarea-slot_1') as HTMLTextAreaElement).value).toBe('Draft arch guidance');

    apiMocks.updateAdvisoryCouncilIdentities.mockResolvedValueOnce({
      ok: true,
      config: { ...baseConfig, sharedIdentity: 'Draft shared rule', updatedAt: 3000 },
    });
    fireEvent.click(getByTestId('id-ed-shared-save'));
    await waitFor(() => {
      expect(apiMocks.updateAdvisoryCouncilIdentities).toHaveBeenCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', sharedIdentity: 'Draft shared rule' },
        null,
      );
    });
    expect(onConfigUpdated).toHaveBeenCalledTimes(1);

    apiMocks.updateAdvisoryCouncilIdentities.mockResolvedValueOnce({
      ok: true,
      config: {
        ...baseConfig,
        sharedIdentity: 'Draft shared rule',
        slots: [
          { ...baseConfig.slots[0]!, roleGuidance: 'Draft arch guidance' },
          baseConfig.slots[1]!,
        ],
        updatedAt: 4000,
      },
    });
    fireEvent.click(getByTestId('id-ed-slot-save-slot_1'));
    await waitFor(() => {
      expect(apiMocks.updateAdvisoryCouncilIdentities).toHaveBeenLastCalledWith(
        'srv_1',
        { sessionName: 'deck_app_brain', slotId: 'slot_1', roleGuidance: 'Draft arch guidance' },
        null,
      );
    });
  });

  it('ships complete advisoryCouncil.identity keys across all 7 locales without banned jargon', () => {
    const baseDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/i18n/locales');
    const enJson = JSON.parse(readFileSync(path.join(baseDir, 'en.json'), 'utf8'));
    const enKeys = Object.keys(enJson.advisoryCouncil.identity).sort();
    expect(enKeys.length).toBeGreaterThanOrEqual(12);

    for (const locale of LOCALES) {
      const json = JSON.parse(readFileSync(path.join(baseDir, `${locale}.json`), 'utf8'));
      const keys = Object.keys(json.advisoryCouncil.identity ?? {}).sort();
      expect(keys, `missing keys in ${locale}`).toEqual(enKeys);
      const serialized = JSON.stringify(json.advisoryCouncil.identity);
      expect(serialized, `banned term in ${locale}`).not.toMatch(/副脑|\bL[012]\b/);
    }
  });
});
