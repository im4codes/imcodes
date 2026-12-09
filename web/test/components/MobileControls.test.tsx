/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from 'vitest';
import { h } from 'preact';
import { render, fireEvent } from '@testing-library/preact';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { MobileControls } from '../../src/components/MobileControls.js';
import * as haptics from '../../src/util/haptics.js';

describe('MobileControls', () => {
  it('triggers haptic feedback and calls onStop when clicking the stop button', () => {
    const hapticSpy = vi.spyOn(haptics, 'triggerHaptic');
    const onStop = vi.fn();
    const { container } = render(
      <MobileControls
        sessions={['s1']}
        activeSession="s1"
        onSessionChange={vi.fn()}
        onSend={vi.fn()}
        onStop={onStop}
      />,
    );

    const stopBtn = container.querySelector('.btn-mobile-stop') as HTMLButtonElement | null;
    expect(stopBtn).not.toBeNull();
    fireEvent.click(stopBtn!);

    expect(hapticSpy).toHaveBeenCalledWith('medium', 20);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    hapticSpy.mockRestore();
  });
});
