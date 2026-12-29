/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { QrScanGlyphIcon, SidebarQrScanButton } from '../../src/components/QrScanButton.js';
import { MobileServerMenuToolbar } from '../../src/components/MobileServerMenuToolbar.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}));

describe('QrScanButton & MobileServerMenuToolbar', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders QrScanGlyphIcon with requested size and aria-hidden SVG', () => {
    const { container } = render(<QrScanGlyphIcon size={18} />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('width')).toBe('18');
    expect(svg?.getAttribute('height')).toBe('18');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.querySelectorAll('path')).toHaveLength(5);
  });

  it('renders SidebarQrScanButton with title, aria-label, optional aria-pressed, and click handler', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <SidebarQrScanButton
        className="btn desktop-sidebar-scan-btn"
        testId="test-qr-btn"
        size={16}
        title="Scan QR"
        onClick={onClick}
      />,
    );

    const btn = screen.getByTestId('test-qr-btn');
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.getAttribute('type')).toBe('button');
    expect(btn.getAttribute('title')).toBe('Scan QR');
    expect(btn.getAttribute('aria-label')).toBe('Scan QR');
    expect(btn.hasAttribute('aria-pressed')).toBe(false);
    expect(btn.querySelector('svg')?.getAttribute('width')).toBe('16');

    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <SidebarQrScanButton
        className="btn desktop-sidebar-scan-btn"
        testId="test-qr-btn"
        size={16}
        active={true}
        title="Scan QR"
        onClick={onClick}
      />,
    );
    expect(screen.getByTestId('test-qr-btn').getAttribute('aria-pressed')).toBe('true');
  });

  it('renders MobileServerMenuToolbar using shared QrScanGlyphIcon and invokes onScanQr', () => {
    const onScanQr = vi.fn();
    render(
      <MobileServerMenuToolbar
        onHome={vi.fn()}
        onChangeServer={vi.fn()}
        onOpenControlledNodes={vi.fn()}
        onScanQr={onScanQr}
        isNativeApp={false}
      />,
    );

    const scanBtn = screen.getByTestId('mobile-menu-scan-qr-btn');
    expect(scanBtn.querySelector('svg')?.getAttribute('width')).toBe('15');
    expect(scanBtn.querySelectorAll('svg path')).toHaveLength(5);
    fireEvent.click(scanBtn);
    expect(onScanQr).toHaveBeenCalledTimes(1);
  });
});
