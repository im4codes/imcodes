/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

import { AskQuestionDialog } from '../src/components/AskQuestionDialog.js';

describe('AskQuestionCouncilBanner in AskQuestionDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('hides banner completely when pending.advisoryCouncil is absent', () => {
    const { queryByTestId, getByText } = render(
      <AskQuestionDialog
        pending={{
          sessionName: 'deck_app_brain',
          toolUseId: 'tu_1',
          questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
        }}
        onSubmit={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(queryByTestId('ask-question-council-banner')).toBeNull();
    expect(getByText('Yes')).toBeTruthy();
  });

  it('renders collapsed tally bar with expandable vertical advisor stances while keeping decision buttons accessible', () => {
    const onSubmit = vi.fn();
    const { getByTestId, queryByTestId, getByText } = render(
      <AskQuestionDialog
        pending={{
          sessionName: 'deck_app_brain',
          toolUseId: 'tu_2',
          questions: [{ question: 'Force deploy?', options: [{ label: 'Proceed' }, { label: 'Hold' }] }],
          advisoryCouncil: {
            voteId: 'vote_esc_1',
            reviewKind: 'council',
            outcome: 'escalated',
            summary: 'Advisors are split on rollback window safety.',
            totalVotes: 3,
            eligibleCount: 3,
            stances: [
              { alias: 'Risk', optionIndex: 1, stance: 'Hold until backup completes' },
              { alias: 'Ops', optionIndex: 0, stance: 'Window is safe' },
              { alias: 'Arch', optionIndex: 1 },
            ],
          },
        }}
        onSubmit={onSubmit}
        onDismiss={() => {}}
      />,
    );

    const banner = getByTestId('ask-question-council-banner');
    expect(banner).toBeTruthy();
    expect(queryByTestId('ask-question-council-body')).toBeNull();
    expect(getByTestId('ask-question-council-toggle').textContent).toContain('escalated');
    expect(getByTestId('ask-question-council-toggle').textContent).toContain('"voted":3');

    // Expand stances.
    fireEvent.click(getByTestId('ask-question-council-toggle'));
    expect(getByTestId('ask-question-council-body').textContent).toContain('Advisors are split on rollback window safety.');
    const stances = document.querySelectorAll('[data-testid="ask-question-council-stance"]');
    expect(stances.length).toBe(3);
    expect(stances[0]!.textContent).toContain('Hold until backup completes');
    expect(stances[2]!.textContent).toContain('"option":2');

    // Primary decision controls remain intact.
    fireEvent.click(getByText('Proceed'));
    expect(document.querySelector('.ask-btn-submit')?.textContent).toContain('askQuestion.answer');
    fireEvent.click(document.querySelector('.ask-btn-submit')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
