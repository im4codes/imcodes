import { describe, expect, it } from 'vitest';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { COMPUTER_USE_DOC_TOPICS, COMPUTER_USE_TOOLS, computerUseDocs, validateComputerUseResultFrame } from '../../shared/computer-use.js';

describe('computer use protocol', () => {
  it.each(['image/png', 'image/jpeg', 'image/webp'] as const)('accepts compressed %s image content', (mimeType) => {
    expect(validateComputerUseResultFrame({
      type: DAEMON_MSG.COMPUTER_USE_RESULT,
      correlationId: 'corr-12345678',
      ok: true,
      tool: 'get_app_state',
      content: [{ type: 'image', data: 'ZmFrZQ==', mimeType }],
      durationMs: 1,
    })).toMatchObject({ ok: true });
  });

  it('exposes Browser Use docs only as an on-demand Computer Use doc topic', () => {
    expect(COMPUTER_USE_DOC_TOPICS).toContain('browser');
    expect(COMPUTER_USE_TOOLS).toEqual(expect.arrayContaining([
      'browser_open',
      'browser_snapshot',
      'browser_click',
      'browser_fill',
      'browser_evaluate',
    ]));
    expect(computerUseDocs('browser')).toContain('Chrome DevTools Protocol');
  });

  it('classifies accessibility_tree as read-only and documents the native fallback', async () => {
    const { isReadOnlyComputerUseTool } = await import('../../shared/computer-use.js');
    expect(isReadOnlyComputerUseTool('accessibility_tree')).toBe(true);
    expect(computerUseDocs('tools')).toContain('AX on macOS');
    expect(computerUseDocs('tools')).toContain('UI Automation on Windows');
  });

  it('presents canonical nodeId as primary without prescribing list_machines preflight', () => {
    const overview = computerUseDocs('overview');
    const workflow = computerUseDocs('workflow');
    expect(overview).toContain('pass either form without calling list_machines first');
    expect(workflow).toContain('pass its canonical 10-digit nodeId');
    expect(workflow).toContain('deprecated noncanonical legacy ref_name is compatibility-only');
    expect(workflow).toMatch(/call list_machines only when no exact target is available/i);
    expect(workflow).not.toContain('list_machines to choose');
  });

  it('accepts invalid_tool placeholder error frames from Rust edge while rejecting unknown tool names', () => {
    expect(validateComputerUseResultFrame({
      type: DAEMON_MSG.COMPUTER_USE_RESULT,
      correlationId: 'corr_bad_tool_placeholder',
      ok: false,
      tool: 'list_apps',
      error: 'invalid_tool',
      content: [{ type: 'text', text: 'unsupported tool: drop_table' }],
      durationMs: 0,
    })).toMatchObject({
      ok: true,
      value: {
        ok: false,
        tool: 'list_apps',
        error: 'invalid_tool',
      },
    });

    expect(validateComputerUseResultFrame({
      type: DAEMON_MSG.COMPUTER_USE_RESULT,
      correlationId: 'corr_bad_tool_placeholder',
      ok: false,
      tool: 'drop_table',
      error: 'invalid_tool',
      durationMs: 0,
    })).toMatchObject({ ok: false });
  });
});
