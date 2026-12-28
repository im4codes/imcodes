/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../../src/components/ErrorBoundary.js';

let shouldThrow: Error | null = null;

function FlakyRoot() {
  if (shouldThrow) throw shouldThrow;
  return <div data-testid="healthy-root">ok</div>;
}

describe('Root ErrorBoundary (fullScreen)', () => {
  afterEach(() => {
    shouldThrow = null;
    cleanup();
    document.getElementById('splash')?.remove();
    vi.restoreAllMocks();
  });

  it('dismisses #splash on catch and renders full-screen Retry and Reload controls', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const splash = document.createElement('div');
    splash.id = 'splash';
    document.body.appendChild(splash);

    shouldThrow = new Error('boom during root render');
    const view = render(
      <ErrorBoundary fullScreen>
        <FlakyRoot />
      </ErrorBoundary>,
    );

    expect(document.getElementById('splash')).toBeNull();
    const container = view.getByTestId('root-error-boundary');
    expect(container.style.minHeight).toBe('100vh');
    expect(view.getByText('boom during root render')).toBeTruthy();

    const retryBtn = view.getByRole('button', { name: /Retry/i });
    const reloadBtn = view.getByRole('button', { name: /Reload/i });
    expect(retryBtn).toBeTruthy();
    expect(reloadBtn).toBeTruthy();

    shouldThrow = null;
    fireEvent.click(retryBtn);
    expect(view.getByTestId('healthy-root')).toBeTruthy();
  });

  it('renders both Retry and Reload actions on chunk load failure in fullScreen mode', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    shouldThrow = new Error('Failed to fetch dynamically imported module: https://app.im.codes/assets/foo.js');
    const view = render(
      <ErrorBoundary fullScreen>
        <FlakyRoot />
      </ErrorBoundary>,
    );

    const retryBtn = view.getByRole('button', { name: /Retry/i });
    const reloadBtn = view.getByRole('button', { name: /Reload/i });
    expect(retryBtn).toBeTruthy();
    expect(reloadBtn).toBeTruthy();
    expect(view.getByText(/reload to continue/i)).toBeTruthy();

    shouldThrow = null;
    fireEvent.click(retryBtn);
    expect(view.getByTestId('healthy-root')).toBeTruthy();
  });
});
