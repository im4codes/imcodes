/**
 * @vitest-environment jsdom
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

vi.mock('../src/components/TerminalView.js', () => ({
  TerminalView: () => null,
}));

let helpers: typeof import('../src/app.js');

beforeAll(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  helpers = await import('../src/app.js');
}, 30_000);

describe('app shell pure helpers', () => {
  it('detects text-entry focus targets including nested editor controls', () => {
    const input = document.createElement('input');
    const button = document.createElement('button');
    const editor = document.createElement('div');
    editor.className = 'cm-editor';
    const editorChild = document.createElement('span');
    editor.appendChild(editorChild);

    expect(helpers.isTextEntryElement(input)).toBe(true);
    expect(helpers.isTextEntryElement(button)).toBe(false);
    expect(helpers.isTextEntryElement(editorChild)).toBe(true);
    expect(helpers.isTextEntryElement(null)).toBe(false);
  });

  it('builds readable toast labels for main and sub sessions', () => {
    expect(helpers.buildSessionToastLabel('deck_alpha_brain', {
      project: 'Alpha',
      agentType: 'codex-sdk',
    })).toBe('Alpha(codex-sdk)');

    expect(helpers.buildSessionToastLabel('deck_sub_worker_1', {
      label: 'Reviewer',
      parentLabel: 'Alpha',
      agentType: 'qwen',
    })).toBe('Reviewer(qwen)@Alpha');

    expect(helpers.buildSessionToastLabel('deck_sub_worker_2', {
      parentLabel: 'Alpha',
      agentType: 'codex-sdk',
    })).toBe('Alpha');
  });

  it('derives stable file preview initial paths', () => {
    expect(helpers.getFilePreviewInitialPath({ path: '/repo/src/app.tsx', rootPath: '/repo' })).toBe('/repo/src');
    expect(helpers.getFilePreviewInitialPath({ path: 'README.md', rootPath: '/repo' })).toBe('/repo');
    expect(helpers.getFilePreviewInitialPath({ path: '/repo/src/app.tsx' })).toBe('/repo/src');
    expect(helpers.getFilePreviewInitialPath({ path: 'C:\\repo\\src\\app.tsx' })).toBe('C:\\repo\\src');
    expect(helpers.getFilePreviewInitialPath({ path: 'README.md' })).toBe('~');
  });

  it('updates daemon version only for the matching server', () => {
    const servers = [
      { id: 'srv-1', name: 'One', daemonVersion: 'old' },
      { id: 'srv-2', name: 'Two', daemonVersion: null },
    ];

    expect(helpers.updateServerDaemonVersion(servers, 'srv-2', '2026.5.11')).toEqual([
      { id: 'srv-1', name: 'One', daemonVersion: 'old' },
      { id: 'srv-2', name: 'Two', daemonVersion: '2026.5.11' },
    ]);
    expect(helpers.updateServerDaemonVersion(servers, 'srv-1', 'old')).toBe(servers);
    expect(helpers.updateServerDaemonVersion(servers, 'missing', 'x')).toBe(servers);
    expect(helpers.updateServerDaemonVersion(servers, 'srv-1', null)).toBe(servers);
  });

  it('never leaks raw JSON error strings from formatSharedAccessError', async () => {
    const { ApiError } = await import('../src/api.js');
    const t = (key: string) => ({
      'share.sharedWithMe.openFailed': 'Failed to open collaborative workspace. Please try again.',
      'share.sharedWithMe.openTimeout': 'Opening collaborative workspace timed out. Please try again.',
      'share.reason.share-revoked': 'This collaboration access was revoked.',
    }[key] ?? key);

    expect(helpers.formatSharedAccessError(new ApiError(400, JSON.stringify({ error: 'invalid_body' })), t))
      .toBe('Failed to open collaborative workspace. Please try again.');
    expect(helpers.formatSharedAccessError(new ApiError(500, JSON.stringify({ error: 'unexpected_error' })), t))
      .toBe('Failed to open collaborative workspace. Please try again.');
    expect(helpers.formatSharedAccessError(new ApiError(401, 'session_expired'), t))
      .toBe('Failed to open collaborative workspace. Please try again.');
    expect(helpers.formatSharedAccessError(new ApiError(403, JSON.stringify({ reason: 'share-revoked' })), t))
      .toBe('This collaboration access was revoked.');
    expect(helpers.formatSharedAccessError(new ApiError(400, JSON.stringify({ message: 'Workspace unavailable' })), t))
      .toBe('Workspace unavailable');
    expect(helpers.formatSharedAccessError(new ApiError(502, 'Gateway timeout'), t))
      .toBe('Gateway timeout');
  });
});
