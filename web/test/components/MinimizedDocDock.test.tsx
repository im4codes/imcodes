/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { MinimizedDocDock } from '../../src/components/MinimizedDocDock.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts.title === 'string' ? `${key}:${opts.title}` : key,
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('MinimizedDocDock', () => {
  it('renders nothing when there are no minimized documents', () => {
    const { container } = render(<MinimizedDocDock items={[]} />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId('minimized-doc-dock')).toBeNull();
  });

  it('renders a single minimized cloud doc chip and handles restore and close independently', () => {
    const onRestore = vi.fn();
    const onClose = vi.fn();
    render(
      <MinimizedDocDock
        zIndex={10040}
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Q4 规划文档.docx',
            fullLabel: 'Q4 规划文档.docx',
            onRestore,
            onClose,
          },
        ]}
      />,
    );

    const dock = screen.getByTestId('minimized-doc-dock') as HTMLElement;
    expect(dock.getAttribute('role')).toBe('region');
    expect(dock.getAttribute('aria-label')).toBe('docDock.aria_label');
    expect(dock.style.zIndex).toBe('10040');

    const restoreBtn = screen.getByTestId('minimized-doc-dock-restore-cloud-docs');
    expect(restoreBtn.getAttribute('title')).toBe('Q4 规划文档.docx');
    expect(restoreBtn.textContent).toContain('Q4 规划文档.docx');

    fireEvent.click(restoreBtn);
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    const closeBtn = screen.getByTestId('minimized-doc-dock-close-cloud-docs');
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it('stacks multiple mixed documents vertically with full tooltips for long, CJK, and spaced names', () => {
    const longName = '2026 年度产品路线图 super long filename with spaces and details.md';
    const handlers = {
      cloud: { restore: vi.fn(), close: vi.fn() },
      file1: { restore: vi.fn(), close: vi.fn() },
      file2: { restore: vi.fn(), close: vi.fn() },
    };

    render(
      <MinimizedDocDock
        items={[
          {
            key: 'cloud-docs',
            kind: 'cloud_doc',
            title: 'Spec.docx',
            fullLabel: 'Spec.docx',
            onRestore: handlers.cloud.restore,
            onClose: handlers.cloud.close,
          },
          {
            key: 'file-a',
            kind: 'file',
            title: longName,
            fullLabel: `/repo/docs/${longName}`,
            onRestore: handlers.file1.restore,
            onClose: handlers.file1.close,
          },
          {
            key: 'file-b',
            kind: 'file',
            title: 'notes.ts',
            fullLabel: '/repo/src/notes.ts',
            onRestore: handlers.file2.restore,
            onClose: handlers.file2.close,
          },
        ]}
      />,
    );

    const dock = screen.getByTestId('minimized-doc-dock');
    const items = dock.querySelectorAll('.minimized-doc-dock-item');
    expect(items).toHaveLength(3);
    expect(items[0].classList.contains('is-cloud_doc')).toBe(true);
    expect(items[1].classList.contains('is-file')).toBe(true);
    expect(items[2].classList.contains('is-file')).toBe(true);

    const longRestore = screen.getByTestId('minimized-doc-dock-restore-file-a');
    expect(longRestore.getAttribute('title')).toBe(`/repo/docs/${longName}`);

    fireEvent.click(screen.getByTestId('minimized-doc-dock-close-file-a'));
    expect(handlers.file1.close).toHaveBeenCalledTimes(1);
    expect(handlers.cloud.close).not.toHaveBeenCalled();
    expect(handlers.file2.close).not.toHaveBeenCalled();
    expect(handlers.file1.restore).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('minimized-doc-dock-restore-file-b'));
    expect(handlers.file2.restore).toHaveBeenCalledTimes(1);
    expect(handlers.cloud.restore).not.toHaveBeenCalled();
  });
});
