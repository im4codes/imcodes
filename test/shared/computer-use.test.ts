import { describe, expect, it } from 'vitest';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import { TIMELINE_HISTORY_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import {
  COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS,
  COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS,
  COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS,
  COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES,
  COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS,
  COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS,
  COMPUTER_USE_BATCH_STEP_RETRIES_MAX,
  COMPUTER_USE_BATCH_STEP_RETRIES_MIN,
  COMPUTER_USE_BROWSER_WAIT_DEFAULT_MS,
  COMPUTER_USE_BROWSER_WAIT_MAX_MS,
  COMPUTER_USE_DOC_TOPICS,
  COMPUTER_USE_MAX_IMAGE_BASE64_BYTES,
  COMPUTER_USE_READ_ONLY_TOOLS,
  COMPUTER_USE_TOOLS,
  COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL,
  COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS,
  COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS,
  COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS,
  COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS,
  computerUseBatchMinRetryStepMarginMs,
  computerUseDocs,
  extractLeadingBatchErrorCode,
  isCdpTimeoutBatchError,
  isHardNonRetryableBatchError,
  isReadOnlyComputerUseTool,
  isSafeDefaultRetryableBatchError,
  parseComputerUseBatchRetries,
  parseComputerUseRetryDelaySpec,
  parseComputerUseScreenRegion,
  parseComputerUseStepDelaySpec,
  resolveComputerUseBatchExplicitRetries,
  resolveComputerUseBatchRetryDelayRange,
  resolveComputerUseBatchStepDelayRange,
  resolveComputerUseBatchStepMaxRetries,
  sampleComputerUseStepDelayMs,
  validateComputerUseArguments,
  validateComputerUseFrame,
  validateComputerUseResultFrame,
} from '../../shared/computer-use.js';
import { KVM_OCU_TOOLS } from '../../shared/kvm.js';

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
    expect(computerUseDocs('browser')).toContain('about:blank');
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

  it('registers action_batch and browser_batch as GUI_INPUT (never read-only) and enforces OCU 2.0 boundaries', async () => {
    const {
      COMPUTER_USE_ACTION_BATCH_MAX_STEPS,
      COMPUTER_USE_BROWSER_BATCH_MAX_STEPS,
      COMPUTER_USE_DEFAULT_MODEL_EFFORT,
      COMPUTER_USE_RECOMMENDED_SUBSCRIPTION_LOW_MODELS,
      isReadOnlyComputerUseTool,
      validateComputerUseFrame,
    } = await import('../../shared/computer-use.js');
    const { DAEMON_COMMAND_TYPES } = await import('../../shared/daemon-command-types.js');
    const { MACHINE_ACTION, machineActionForComputerUseTool } = await import('../../shared/machine-access-policy.js');

    expect(COMPUTER_USE_TOOLS).toEqual(expect.arrayContaining(['action_batch', 'browser_batch']));
    expect(isReadOnlyComputerUseTool('action_batch')).toBe(false);
    expect(isReadOnlyComputerUseTool('browser_batch')).toBe(false);
    expect(machineActionForComputerUseTool('action_batch')).toBe(MACHINE_ACTION.GUI_INPUT);
    expect(machineActionForComputerUseTool('browser_batch')).toBe(MACHINE_ACTION.GUI_INPUT);
    expect(COMPUTER_USE_DEFAULT_MODEL_EFFORT).toBe('low');
    expect(COMPUTER_USE_RECOMMENDED_SUBSCRIPTION_LOW_MODELS).toEqual({
      'agy-sdk': 'gemini-4-hydrogen-low',
      'claude-code-sdk': 'haiku',
      'codex-sdk': 'terra',
    });

    expect(validateComputerUseFrame({
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: 'corr_ocu2_ab_valid',
      tool: 'action_batch',
      arguments: {
        app: 'Notes',
        expectedApp: 'Notes',
        stopOnWindowChange: true,
        returnStateAfter: 'app_state',
        steps: [
          { tool: 'click', arguments: { x: 10, y: 10 } },
          { tool: 'sleep', arguments: { ms: 25 } },
          { tool: 'type_text', arguments: { text: 'hello' } },
        ],
      },
    })).toMatchObject({ ok: true });

    // Counterexamples: shell_session1, nested batch, >max steps, invalid sleep, invalid returnStateAfter
    for (const badFrame of [
      {
        tool: 'action_batch',
        arguments: { steps: [{ tool: 'shell_session1', arguments: { command: 'rm -rf /' } }] },
      },
      {
        tool: 'action_batch',
        arguments: { steps: [{ tool: 'action_batch', arguments: { steps: [] } }] },
      },
      {
        tool: 'action_batch',
        arguments: { steps: [{ tool: 'browser_batch', arguments: { steps: [] } }] },
      },
      {
        tool: 'action_batch',
        arguments: { steps: Array.from({ length: COMPUTER_USE_ACTION_BATCH_MAX_STEPS + 1 }, () => ({ tool: 'press_key', arguments: { key: 'Tab' } })) },
      },
      {
        tool: 'action_batch',
        arguments: { steps: [{ tool: 'sleep', arguments: { ms: 5 } }] },
      },
      {
        tool: 'action_batch',
        arguments: { steps: [{ tool: 'sleep', arguments: { ms: 2001 } }] },
      },
      {
        tool: 'click',
        arguments: { x: 1, y: 1, returnStateAfter: 'bogus' },
      },
      {
        tool: 'browser_click',
        arguments: { selector: '#go', returnStateAfter: 'app_state' },
      },
      {
        tool: 'browser_batch',
        arguments: { steps: [{ tool: 'browser_wait_for', arguments: { timeoutMs: 200 } }] },
      },
      {
        tool: 'browser_batch',
        arguments: { steps: [{ tool: 'browser_wait_for', arguments: { selector: '#x', timeoutMs: 50 } }] },
      },
      {
        tool: 'browser_batch',
        arguments: { steps: Array.from({ length: COMPUTER_USE_BROWSER_BATCH_MAX_STEPS + 1 }, () => ({ tool: 'browser_press', arguments: { key: 'Tab' } })) },
      },
      {
        tool: 'browser_click',
        arguments: { selector: '#go', returnSnapshotAfter: 'yes' },
      },
    ]) {
      expect(validateComputerUseFrame({
        type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
        correlationId: 'corr_ocu2_invalid_01',
        ...badFrame,
      })).toMatchObject({ ok: false });
    }
  });

  it('documents OCU 2.0 deterministic batching, early stop, returnStateAfter/returnSnapshotAfter, and subscription low tier', () => {
    const overview = computerUseDocs('overview');
    const workflow = computerUseDocs('workflow');
    const tools = computerUseDocs('tools');
    const browser = computerUseDocs('browser');
    const safety = computerUseDocs('safety');

    expect(overview).toContain('gemini-4-hydrogen-low');
    expect(overview).toContain('haiku');
    expect(overview).toContain('terra');
    expect(overview).toMatch(/low reasoning effort/i);
    expect(overview).toMatch(/zero per-usage Realtime\/Live/i);

    expect(workflow).toContain('action_batch');
    expect(workflow).toContain('browser_batch');
    expect(workflow).toMatch(/NEVER blindly batch coordinates/i);

    expect(tools).toContain('action_batch');
    expect(tools).toContain('returnStateAfter');
    expect(tools).toContain('stopOnWindowChange');

    expect(browser).toContain('browser_batch');
    expect(browser).toContain('browser_wait_for');
    expect(browser).toContain('returnSnapshotAfter');

    expect(safety).toContain('GUI_INPUT');
    expect(safety).toContain('shell_session1');
    expect(safety).toContain('stopOnWindowChange');
    expect(safety).toContain('unlock_screen');
    expect(tools).toContain('unlock_screen');

    // Authorized remote-machine autonomous popup handling & proactive unlock_screen guidance
    expect(workflow).toContain('already-authorized remote machine');
    expect(workflow).toContain('unlock_screen ({})');
    expect(workflow).toContain('routine clickable in-scope app/browser/OS permission and confirmation dialogs');
    expect(workflow).toContain('never ask for or pass plaintext passwords');
    expect(workflow).toContain('winsta0\\Winlogon');
    expect(workflow).toContain('CAPTCHA/anti-bot gate');

    expect(tools).toContain('proactively invoke this with arguments {}');
    expect(tools).toContain('already-authorized Windows or macOS controlled node');
    expect(tools).toContain('host_auto_unlock_disabled');
    expect(tools).toContain('target_auto_unlock_not_configured');
    expect(tools).toContain('host_auto_unlock_revoked');
    expect(tools).toContain('target_auto_unlock_revoked');
    expect(tools).toContain('unsupported_platform');
    expect(tools).toContain('never ask for or pass plaintext passwords');

    expect(safety).toContain('On an already-authorized remote machine');
    expect(safety).toContain('routine clickable in-scope app/browser/OS permission and confirmation dialogs');
    expect(safety).toContain('CAPTCHA/anti-bot gates');
    expect(safety).toContain('Invoke it proactively when an already-authorized Windows/macOS controlled node is locked');
    expect(safety).toContain('Allow MCP auto-unlock');
    expect(safety).toContain('autoUnlockConfigured=true');
    expect(safety).toContain('Plaintext unlock passwords are never accepted or transmitted');
  });

  it('registers unlock_screen as non-read-only GUI_INPUT, rejects non-empty args, and parses unlock results', async () => {
    const {
      COMPUTER_USE_UNLOCK_SCREEN_TOOL,
      isReadOnlyComputerUseTool,
      parseUnlockScreenResult,
      validateComputerUseFrame,
    } = await import('../../shared/computer-use.js');
    const { DAEMON_COMMAND_TYPES } = await import('../../shared/daemon-command-types.js');
    const { MACHINE_ACTION, machineActionForComputerUseTool } = await import('../../shared/machine-access-policy.js');

    expect(COMPUTER_USE_TOOLS).toContain(COMPUTER_USE_UNLOCK_SCREEN_TOOL);
    expect(isReadOnlyComputerUseTool(COMPUTER_USE_UNLOCK_SCREEN_TOOL)).toBe(false);
    expect(machineActionForComputerUseTool(COMPUTER_USE_UNLOCK_SCREEN_TOOL)).toBe(MACHINE_ACTION.GUI_INPUT);

    expect(validateComputerUseFrame({
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: 'corr_unlock_ok',
      tool: 'unlock_screen',
      arguments: {},
    })).toMatchObject({ ok: true });

    expect(validateComputerUseFrame({
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: 'corr_unlock_bad',
      tool: 'unlock_screen',
      arguments: { password: 'leak' },
    })).toMatchObject({ ok: false, error: 'invalid_unlock_arguments' });

    expect(parseUnlockScreenResult({
      correlationId: 'corr_unlock_1',
      ok: true,
      tool: 'unlock_screen',
      content: [
        { type: 'text', text: 'not-json' },
        { type: 'text', text: JSON.stringify({ ok: true, unlocked: true, alreadyUnlocked: false }) },
      ],
      durationMs: 120,
    })).toEqual({ ok: true, unlocked: true, alreadyUnlocked: false });

    expect(parseUnlockScreenResult({
      correlationId: 'corr_unlock_2',
      ok: true,
      tool: 'unlock_screen',
      content: [{ type: 'text', text: JSON.stringify({ ok: true, unlocked: false, alreadyUnlocked: true }) }],
      durationMs: 4,
    })).toEqual({ ok: true, unlocked: false, alreadyUnlocked: true });

    expect(parseUnlockScreenResult({
      correlationId: 'corr_unlock_fail',
      ok: false,
      tool: 'unlock_screen',
      content: [{ type: 'text', text: JSON.stringify({ ok: true, unlocked: true, alreadyUnlocked: false }) }],
      error: 'unlock_rate_limited',
      durationMs: 2,
    })).toBeNull();
  });

  it('includes all AIKVM OCU tools in request/result contracts and runs without Buffer global', () => {
    expect(COMPUTER_USE_TOOLS).toEqual(expect.arrayContaining([...KVM_OCU_TOOLS]));
    expect(isReadOnlyComputerUseTool('screenshot')).toBe(true);
    expect(isReadOnlyComputerUseTool('kvm_msd')).toBe(false);
    expect(isReadOnlyComputerUseTool('kvm_atx')).toBe(false);

    const savedBuffer = globalThis.Buffer;
    // @ts-expect-error testing browser compat without Node Buffer
    delete globalThis.Buffer;
    try {
      for (const tool of KVM_OCU_TOOLS) {
        const args = tool === 'kvm_msd'
          ? { action: 'mount', image: 'ubuntu.iso', mode: 'cdrom' }
          : tool === 'kvm_atx'
            ? { action: 'power' }
            : tool === 'type'
              ? { text: '中文测试' }
              : {};
        expect(validateComputerUseFrame({
          type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
          correlationId: 'corr_kvm_tool_1234',
          tool,
          arguments: args,
        }), `request:${tool}`).toMatchObject({ ok: true });

        expect(validateComputerUseResultFrame({
          type: DAEMON_MSG.COMPUTER_USE_RESULT,
          correlationId: 'corr_kvm_tool_1234',
          ok: true,
          tool,
          content: tool === 'screenshot'
            ? [{ type: 'image', data: 'ZmFrZQ==', mimeType: 'image/jpeg' }]
            : [{ type: 'text', text: `${tool} completed` }],
          durationMs: 12,
        }), `result:${tool}`).toMatchObject({ ok: true });
      }
      expect(validateComputerUseFrame({
        type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
        correlationId: 'corr_kvm_bad_msd',
        tool: 'kvm_msd',
        arguments: { action: 'upload_url', url: 'file:///etc/passwd' },
      })).toMatchObject({ ok: false, error: 'invalid_msd_url' });

      expect(validateComputerUseResultFrame({
        type: DAEMON_MSG.COMPUTER_USE_RESULT,
        correlationId: 'corr_kvm_big_shot',
        ok: true,
        tool: 'screenshot',
        content: [{ type: 'image', data: 'A'.repeat(COMPUTER_USE_MAX_IMAGE_BASE64_BYTES + 4), mimeType: 'image/jpeg' }],
        durationMs: 12,
      })).toMatchObject({ ok: false, error: 'invalid_content' });
    } finally {
      globalThis.Buffer = savedBuffer;
    }
  });

  it('exports multi-machine batch constants and validates ComputerUseRecipeV1 + dual-channel options', async () => {
    const {
      COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY,
      COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY,
      COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS,
      COMPUTER_USE_OBSERVATION_MODES,
      COMPUTER_USE_RECIPE_EARLY_STOP_POLICIES,
      COMPUTER_USE_RECIPE_VERSION,
      validateComputerUseArguments,
      validateComputerUseRecipe,
    } = await import('../../shared/computer-use.js');

    expect(COMPUTER_USE_MULTI_MACHINE_MAX_TARGETS).toBe(16);
    expect(COMPUTER_USE_MULTI_MACHINE_DEFAULT_CONCURRENCY).toBe(4);
    expect(COMPUTER_USE_MULTI_MACHINE_MAX_CONCURRENCY).toBe(8);
    expect(COMPUTER_USE_RECIPE_VERSION).toBe(1);
    expect(COMPUTER_USE_RECIPE_EARLY_STOP_POLICIES).toEqual(['report', 'ai_heal']);
    expect(COMPUTER_USE_OBSERVATION_MODES).toEqual(['elements', 'image', 'both']);

    expect(validateComputerUseRecipe({
      version: 1,
      name: 'mac-win-settings-inspect',
      tool: 'action_batch',
      targetOs: 'macos',
      observationMode: 'both',
      onEarlyStop: 'ai_heal',
      description: 'Inspect AX/UIA elements with fallback screenshot on early stop',
      arguments: {
        app: 'Finder',
        returnStateAfter: 'snapshot',
        imageFormat: 'jpeg',
        imageQuality: 70,
        imageMaxWidth: 1280,
        maxNodes: 150,
        maxDepth: 20,
        steps: [{ tool: 'click', arguments: { x: 10, y: 20 } }],
      },
    })).toMatchObject({ ok: true, value: { version: 1, tool: 'action_batch', observationMode: 'both', onEarlyStop: 'ai_heal' } });

    expect(validateComputerUseRecipe({
      version: 1,
      name: 'browser-login-check',
      tool: 'browser_batch',
      targetOs: 'any',
      observationMode: 'elements',
      onEarlyStop: 'report',
      arguments: {
        returnSnapshotAfter: true,
        includeImage: true,
        imageFormat: 'webp',
        imageQuality: 60,
        imageMaxWidth: 1024,
        steps: [{ tool: 'browser_wait_for', arguments: { selector: '#ok', timeoutMs: 1000 } }],
      },
    })).toMatchObject({ ok: true });

    for (const badRecipe of [
      null,
      { version: 2, name: 'x', tool: 'action_batch', onEarlyStop: 'report', arguments: { steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] } },
      { version: 1, name: '', tool: 'action_batch', onEarlyStop: 'report', arguments: { steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] } },
      { version: 1, name: 'bad-tool', tool: 'click', onEarlyStop: 'report', arguments: { x: 1, y: 1 } },
      { version: 1, name: 'bad-shell', tool: 'action_batch', onEarlyStop: 'ai_heal', arguments: { steps: [{ tool: 'shell_session1', arguments: { command: 'id' } }] } },
      { version: 1, name: 'bad-obs', tool: 'action_batch', observationMode: 'video', onEarlyStop: 'ai_heal', arguments: { steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] } },
      { version: 1, name: 'bad-policy', tool: 'action_batch', onEarlyStop: 'ignore', arguments: { steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] } },
      { version: 1, name: 'bad-img', tool: 'action_batch', onEarlyStop: 'report', arguments: { imageFormat: 'bmp', steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] } },
      { version: 1, name: 'extra', extra: true, tool: 'action_batch', onEarlyStop: 'report', arguments: { steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }] } },
    ]) {
      expect(validateComputerUseRecipe(badRecipe)).toMatchObject({ ok: false });
    }

    expect(validateComputerUseArguments('action_batch', {
      steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
      imageQuality: 0,
    })).toMatchObject({ ok: false, error: 'invalid_imageQuality' });
    expect(validateComputerUseArguments('browser_batch', {
      steps: [{ tool: 'browser_press', arguments: { key: 'Tab' } }],
      imageMaxWidth: 200,
    })).toMatchObject({ ok: false, error: 'invalid_imageMaxWidth' });
    expect(validateComputerUseArguments('get_app_state', { maxNodes: 500, maxDepth: 1 })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('get_app_state', { maxNodes: 501, maxDepth: 80 })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('get_app_state', { maxNodes: 1500, maxDepth: 80 })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('get_app_state', { maxNodes: 1501 })).toMatchObject({ ok: false, error: 'invalid_maxNodes' });
    expect(validateComputerUseArguments('get_app_state', { maxDepth: 81 })).toMatchObject({ ok: false, error: 'invalid_maxDepth' });
    expect(validateComputerUseArguments('get_app_state', { maxDepth: 0 })).toMatchObject({ ok: false, error: 'invalid_maxDepth' });

    const overview = computerUseDocs('overview');
    const workflow = computerUseDocs('workflow');
    const tools = computerUseDocs('tools');
    expect(overview).toContain('machines=');
    expect(overview).toContain('AXUIElement');
    expect(overview).toContain('ComputerUseRecipeV1');
    expect(tools).toContain('maxConcurrency');
    expect(tools).toContain('continueOnError');

    for (const field of ['element_index', 'from_x', 'from_y', 'to_x', 'to_y', 'returnStateAfter', 'returnSnapshotAfter']) {
      expect(tools).toContain(field);
    }
    expect(tools).toContain('{ app, element_index }');
    expect(tools).toContain('{ app, element_index, value }');
    expect(tools).toContain('machines: ["<nodeId1>", "<nodeId2>"]');
    expect(tools).toContain('browser_wait_for');
    expect(workflow).toContain('list_apps({}) -> accessibility_tree({ app })');
    expect(workflow).toContain('machines: ["<nodeId1>", "<nodeId2>"]');
    expect(workflow).toContain('browser_wait_for');
  });

  it('validates and resolves stepDelayMs and steps[].delayBeforeMs consistently for action_batch and browser_batch', () => {
    expect(COMPUTER_USE_BATCH_STEP_DELAY_MIN_MS).toBe(0);
    expect(COMPUTER_USE_BATCH_STEP_DELAY_MAX_MS).toBe(10_000);

    expect(parseComputerUseStepDelaySpec(0)).toEqual({ minMs: 0, maxMs: 0 });
    expect(parseComputerUseStepDelaySpec(120)).toEqual({ minMs: 120, maxMs: 120 });
    expect(parseComputerUseStepDelaySpec(10_000)).toEqual({ minMs: 10_000, maxMs: 10_000 });
    expect(parseComputerUseStepDelaySpec([0, 0])).toEqual({ minMs: 0, maxMs: 0 });
    expect(parseComputerUseStepDelaySpec([80, 250])).toEqual({ minMs: 80, maxMs: 250 });
    expect(parseComputerUseStepDelaySpec([10_000, 10_000])).toEqual({ minMs: 10_000, maxMs: 10_000 });

    for (const bad of [
      null,
      '100',
      true,
      -1,
      10_001,
      12.5,
      Number.NaN,
      [],
      [100],
      [100, 200, 300],
      [250, 80],
      [-1, 50],
      [0, 10_001],
      [10.5, 20],
    ]) {
      expect(parseComputerUseStepDelaySpec(bad)).toBeNull();
    }

    // Precedence: delayBeforeMs overrides stepDelayMs (even 0 or step 0 or around sleep);
    // step 0 ignores top-level stepDelayMs; sleep and post-sleep skip automatic top-level stepDelayMs.
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 0,
      stepTool: 'click',
      topLevelStepDelayMs: 150,
    })).toBeNull();
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 0,
      stepTool: 'click',
      stepDelayBeforeMs: [30, 60],
      topLevelStepDelayMs: 150,
    })).toEqual({ minMs: 30, maxMs: 60 });
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 1,
      stepTool: 'click',
      prevStepTool: 'click',
      stepDelayBeforeMs: 0,
      topLevelStepDelayMs: 200,
    })).toEqual({ minMs: 0, maxMs: 0 });
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 1,
      stepTool: 'sleep',
      prevStepTool: 'click',
      topLevelStepDelayMs: 200,
    })).toBeNull();
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 2,
      stepTool: 'click',
      prevStepTool: 'sleep',
      topLevelStepDelayMs: 200,
    })).toBeNull();
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 2,
      stepTool: 'click',
      prevStepTool: 'sleep',
      stepDelayBeforeMs: 40,
      topLevelStepDelayMs: 200,
    })).toEqual({ minMs: 40, maxMs: 40 });
    expect(resolveComputerUseBatchStepDelayRange({
      stepIndex: 1,
      stepTool: 'click',
      prevStepTool: 'click',
      topLevelStepDelayMs: [50, 120],
    })).toEqual({ minMs: 50, maxMs: 120 });

    expect(sampleComputerUseStepDelayMs(null)).toBe(0);
    expect(sampleComputerUseStepDelayMs({ minMs: 0, maxMs: 0 })).toBe(0);
    expect(sampleComputerUseStepDelayMs({ minMs: 75, maxMs: 75 })).toBe(75);
    expect(sampleComputerUseStepDelayMs({ minMs: 100, maxMs: 110 }, () => 0)).toBe(100);
    expect(sampleComputerUseStepDelayMs({ minMs: 100, maxMs: 110 }, () => 0.999999)).toBe(110);

    expect(validateComputerUseArguments('action_batch', {
      stepDelayMs: [50, 150],
      steps: [
        { tool: 'click', arguments: { x: 1, y: 1 }, delayBeforeMs: 25 },
        { tool: 'click', arguments: { x: 2, y: 2 }, delayBeforeMs: 0 },
      ],
    })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('browser_batch', {
      stepDelayMs: 100,
      steps: [
        { tool: 'browser_click', arguments: { selector: '#a' }, delayBeforeMs: [10, 40] },
        { tool: 'browser_press', arguments: { key: 'Tab' } },
      ],
    })).toMatchObject({ ok: true });

    expect(validateComputerUseArguments('action_batch', {
      stepDelayMs: -5,
      steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
    })).toMatchObject({ ok: false, error: 'invalid_stepDelayMs' });
    expect(validateComputerUseArguments('action_batch', {
      steps: [
        { tool: 'click', arguments: { x: 1, y: 1 } },
        { tool: 'click', arguments: { x: 2, y: 2 }, delayBeforeMs: [300, 100] },
      ],
    })).toMatchObject({ ok: false, error: 'invalid_delayBeforeMs:1' });
    expect(validateComputerUseArguments('browser_batch', {
      stepDelayMs: 10_001,
      steps: [{ tool: 'browser_press', arguments: { key: 'Tab' } }],
    })).toMatchObject({ ok: false, error: 'invalid_stepDelayMs' });
    expect(validateComputerUseArguments('browser_batch', {
      steps: [{ tool: 'browser_press', arguments: { key: 'Tab' }, delayBeforeMs: 'fast' }],
    })).toMatchObject({ ok: false, error: 'invalid_delayBeforeMs:0' });

    expect(computerUseDocs('tools')).toContain('stepDelayMs');
    expect(computerUseDocs('tools')).toContain('delayBeforeMs');
    expect(computerUseDocs('workflow')).toContain('stepDelayMs');
    expect(computerUseDocs('browser')).toContain('stepDelayMs');
    expect(computerUseDocs('browser')).toContain('delayBeforeMs');
  });

  it('raises browser wait default to 5000ms and validates/classifies safe retries identically for action_batch and browser_batch', () => {
    expect(COMPUTER_USE_BROWSER_WAIT_MAX_MS).toBe(10_000);
    expect(COMPUTER_USE_BATCH_STEP_RETRIES_MIN).toBe(0);
    expect(COMPUTER_USE_BATCH_STEP_RETRIES_MAX).toBe(3);
    expect(COMPUTER_USE_BATCH_SAFE_DEFAULT_RETRIES).toBe(1);
    expect(COMPUTER_USE_BATCH_RETRY_DELAY_MIN_MS).toBe(0);
    expect(COMPUTER_USE_BATCH_RETRY_DELAY_MAX_MS).toBe(5_000);
    expect(COMPUTER_USE_BATCH_RETRY_DELAY_DEFAULT_MS).toBe(500);

    // Retry count & delay parsing
    expect(parseComputerUseBatchRetries(0)).toBe(0);
    expect(parseComputerUseBatchRetries(3)).toBe(3);
    for (const bad of [-1, 4, 1.5, '1', null, true, Number.NaN]) {
      expect(parseComputerUseBatchRetries(bad)).toBeNull();
    }
    expect(parseComputerUseRetryDelaySpec(0)).toEqual({ minMs: 0, maxMs: 0 });
    expect(parseComputerUseRetryDelaySpec(5_000)).toEqual({ minMs: 5_000, maxMs: 5_000 });
    expect(parseComputerUseRetryDelaySpec([100, 400])).toEqual({ minMs: 100, maxMs: 400 });
    for (const bad of [-1, 5_001, 12.5, '500', [], [100], [400, 100], [0, 5_001], [1, 2, 3]]) {
      expect(parseComputerUseRetryDelaySpec(bad)).toBeNull();
    }
    expect(resolveComputerUseBatchRetryDelayRange(undefined)).toEqual({ minMs: 500, maxMs: 500 });
    expect(resolveComputerUseBatchRetryDelayRange([10, 50])).toEqual({ minMs: 10, maxMs: 50 });

    // Precedence: explicit step retries (including 0) overrides top-level stepRetries
    expect(resolveComputerUseBatchExplicitRetries({})).toBeNull();
    expect(resolveComputerUseBatchExplicitRetries({ topLevelStepRetries: 2 })).toBe(2);
    expect(resolveComputerUseBatchExplicitRetries({ stepRetries: 0, topLevelStepRetries: 2 })).toBe(0);

    // Validation on action_batch and browser_batch
    expect(validateComputerUseArguments('action_batch', {
      stepRetries: 2,
      retryDelayMs: [50, 200],
      steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: 0 }],
    })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('browser_batch', {
      stepRetries: 1,
      retryDelayMs: 250,
      steps: [{ tool: 'browser_wait_for', arguments: { selector: '#ok' }, retries: 3 }],
    })).toMatchObject({ ok: true });

    expect(validateComputerUseArguments('action_batch', {
      stepRetries: 4,
      steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
    })).toMatchObject({ ok: false, error: 'invalid_stepRetries' });
    expect(validateComputerUseArguments('action_batch', {
      retryDelayMs: 5_001,
      steps: [{ tool: 'click', arguments: { x: 1, y: 1 } }],
    })).toMatchObject({ ok: false, error: 'invalid_retryDelayMs' });
    expect(validateComputerUseArguments('action_batch', {
      steps: [{ tool: 'click', arguments: { x: 1, y: 1 }, retries: -1 }],
    })).toMatchObject({ ok: false, error: 'invalid_step_retries:0' });
    expect(validateComputerUseArguments('browser_batch', {
      stepRetries: -1,
      steps: [{ tool: 'browser_click', arguments: { selector: '#a' } }],
    })).toMatchObject({ ok: false, error: 'invalid_stepRetries' });
    expect(validateComputerUseArguments('browser_batch', {
      retryDelayMs: [300, 100],
      steps: [{ tool: 'browser_click', arguments: { selector: '#a' } }],
    })).toMatchObject({ ok: false, error: 'invalid_retryDelayMs' });
    expect(validateComputerUseArguments('browser_batch', {
      steps: [
        { tool: 'browser_click', arguments: { selector: '#a' } },
        { tool: 'browser_wait_for', arguments: { selector: '#b' }, retries: 1.5 },
      ],
    })).toMatchObject({ ok: false, error: 'invalid_step_retries:1' });

    // Safe-retry classification (fail-closed, leading structured error code only)
    expect(extractLeadingBatchErrorCode('invalid_selector: #timeout[')).toBe('invalid_selector');
    expect(extractLeadingBatchErrorCode('Error: element_not_found: #foreground_dialog')).toBe('element_not_found');
    expect(extractLeadingBatchErrorCode('auth_failed: KVM HID print authentication failed')).toBe('auth_failed');
    expect(extractLeadingBatchErrorCode('page_exception: Error: element_not_found: fake')).toBe('page_exception');
    expect(isCdpTimeoutBatchError('browser_cdp_timeout:Runtime.evaluate')).toBe(true);
    expect(isCdpTimeoutBatchError('invalid_selector: #timeout[')).toBe(false);
    expect(isCdpTimeoutBatchError('page_exception: request timeout')).toBe(false);
    expect(computerUseBatchMinRetryStepMarginMs('drag', { duration_ms: 500 })).toBe(2_500);
    expect(computerUseBatchMinRetryStepMarginMs('click', {})).toBe(100);

    expect(isSafeDefaultRetryableBatchError('browser_wait_for', 'wait_timeout:#ready')).toBe(true);
    expect(isSafeDefaultRetryableBatchError('browser_click', 'element_not_found: #btn')).toBe(true);
    expect(isSafeDefaultRetryableBatchError('browser_click', 'Error: element_not_found: #foreground_dialog')).toBe(true);
    expect(isSafeDefaultRetryableBatchError('browser_click', 'page_exception: Error: element_not_found: #fake')).toBe(false);
    expect(isSafeDefaultRetryableBatchError('click', 'element_not_found: target missing')).toBe(true);
    expect(isSafeDefaultRetryableBatchError('click', 'No app state is available', 'no_app_state')).toBe(true);
    expect(isSafeDefaultRetryableBatchError('browser_click', 'wait_timeout:#btn')).toBe(false);
    expect(isSafeDefaultRetryableBatchError('click', 'click_failed')).toBe(false);
    expect(isSafeDefaultRetryableBatchError('type_text', 'timeout')).toBe(false);
    expect(isSafeDefaultRetryableBatchError('browser_evaluate', 'element_not_found: x')).toBe(false);
    expect(isSafeDefaultRetryableBatchError('browser_navigate', 'element_not_found: x')).toBe(false);
    expect(isSafeDefaultRetryableBatchError('sleep', 'wait_timeout:x')).toBe(false);

    // Safe defaults & explicit overrides
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'browser_wait_for', explicitRetries: null, error: 'wait_timeout:#x' })).toBe(1);
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'browser_wait_for', explicitRetries: 0, error: 'wait_timeout:#x' })).toBe(0);
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'click', explicitRetries: null, error: 'No app state is available', errorCode: 'no_app_state' })).toBe(1);
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'click', explicitRetries: 0, error: 'No app state is available', errorCode: 'no_app_state' })).toBe(0);
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'click', explicitRetries: null, error: 'click_failed' })).toBe(0);
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'click', explicitRetries: 2, error: 'click_failed' })).toBe(2);
    expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'sleep', explicitRetries: 3, error: 'transient' })).toBe(0);

    // Hard non-retryable exclusions even when caller passes retries=3
    for (const err of [
      'aborted',
      'authority_revoked',
      'auth_failed: KVM HID print authentication failed',
      TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED,
      'browser_timeout',
      'invalid_selector: [bad',
      'invalid_selector: #timeout[',
      'window_changed:app:expected=Notes,actual=Finder',
      'unexpected_app:expected=Notes,actual=Finder',
      'foreground_identity_unavailable:missing_app',
      'foreground_context_unavailable',
      'stopOnWindowChange',
      'kvm_unavailable: offline',
      'browser_cdp_not_connected',
      'url_required',
      'key_required',
    ]) {
      expect(isHardNonRetryableBatchError(err)).toBe(true);
      expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'click', explicitRetries: 3, error: err })).toBe(0);
      expect(resolveComputerUseBatchStepMaxRetries({ stepTool: 'browser_wait_for', explicitRetries: 3, error: err })).toBe(0);
    }

    // Docs parity
    expect(computerUseDocs('browser')).toContain('default 5000 ms');
    expect(computerUseDocs('browser')).toContain('stepRetries');
    expect(computerUseDocs('browser')).toContain('retryDelayMs');
    expect(computerUseDocs('tools')).toContain('stepRetries');
    expect(computerUseDocs('tools')).toContain('retryDelayMs');
    expect(computerUseDocs('workflow')).toContain('stepRetries');
    expect(computerUseDocs('workflow')).toContain('retryDelayMs');
  });

  it('defines read-only wait_for_screen_change contract, bounds, and kvm docs topic', () => {
    expect(COMPUTER_USE_TOOLS).toContain(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL);
    expect(COMPUTER_USE_READ_ONLY_TOOLS).toContain(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL);
    expect(isReadOnlyComputerUseTool(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL)).toBe(true);
    expect(COMPUTER_USE_DOC_TOPICS).toContain('kvm');

    const kvmDoc = computerUseDocs('kvm');
    expect(kvmDoc).toContain('kvm_msd');
    expect(kvmDoc).toContain('kvm_atx');
    expect(kvmDoc).toContain('wait_for_screen_change');
    expect(kvmDoc).toContain('UEFI');
    expect(kvmDoc).toContain('F2');
    expect(kvmDoc).toContain('Del');
    expect(kvmDoc).toContain('F12');
    expect(kvmDoc).toContain('unmount');

    expect(computerUseDocs('tools')).toContain('wait_for_screen_change');
    expect(computerUseDocs('workflow')).toContain('wait_for_screen_change');

    // Valid arguments
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, {})).toMatchObject({ ok: true });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, {
      timeoutMs: COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MIN_MS,
      pollIntervalMs: COMPUTER_USE_WAIT_SCREEN_POLL_MIN_MS,
      threshold: 0,
      includeImage: false,
      region: { x: 0, y: 0, width: 100, height: 80 },
    })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, {
      timeoutMs: COMPUTER_USE_WAIT_SCREEN_TIMEOUT_MAX_MS,
      pollIntervalMs: COMPUTER_USE_WAIT_SCREEN_POLL_MAX_MS,
      changeThreshold: 1,
      includeImage: true,
    })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, {
      threshold: 0.05,
      changeThreshold: 0.05,
    })).toMatchObject({ ok: true });

    // Invalid bounds and region edge cases
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { timeoutMs: 499 }))
      .toMatchObject({ ok: false, error: 'invalid_timeoutMs' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { timeoutMs: 30_001 }))
      .toMatchObject({ ok: false, error: 'invalid_timeoutMs' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { timeoutMs: 500.5 }))
      .toMatchObject({ ok: false, error: 'invalid_timeoutMs' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { pollIntervalMs: 249 }))
      .toMatchObject({ ok: false, error: 'invalid_pollIntervalMs' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { pollIntervalMs: 2_001 }))
      .toMatchObject({ ok: false, error: 'invalid_pollIntervalMs' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { threshold: -0.01 }))
      .toMatchObject({ ok: false, error: 'invalid_threshold' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { changeThreshold: 1.01 }))
      .toMatchObject({ ok: false, error: 'invalid_threshold' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { threshold: Number.NaN }))
      .toMatchObject({ ok: false, error: 'invalid_threshold' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { threshold: 0.1, changeThreshold: 0.2 }))
      .toMatchObject({ ok: false, error: 'conflicting_threshold' });
    expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { includeImage: 'yes' }))
      .toMatchObject({ ok: false, error: 'invalid_includeImage' });

    for (const badRegion of [
      null,
      [],
      { x: -1, y: 0, width: 10, height: 10 },
      { x: 0, y: 0, width: 0, height: 10 },
      { x: 0, y: 0, width: 10, height: -5 },
      { x: 0.5, y: 0, width: 10, height: 10 },
      { x: 0, y: 0, width: 10 },
      { x: 0, y: 0, width: 10, height: 10, extra: 1 },
    ]) {
      expect(parseComputerUseScreenRegion(badRegion)).toBeNull();
      expect(validateComputerUseArguments(COMPUTER_USE_WAIT_FOR_SCREEN_CHANGE_TOOL, { region: badRegion }))
        .toMatchObject({ ok: false, error: 'invalid_region' });
    }
  });

  it('supports 200-step action_batch, rejects 201, validates smooth flag, and tokenizes CJK/emoji text cleanly', async () => {
    const {
      COMPUTER_USE_ACTION_BATCH_MAX_STEPS,
      COMPUTER_USE_MAX_ARGUMENT_BYTES,
      DIRECT_INPUT_PARTIAL_DELIVERY_ERROR,
      chunkUtf16UnitsForMacos,
      parseFastCoordinateClickArgs,
      resolveComputerUseBatchStepMaxRetries,
      tokenizeKeyboardTextSegments,
      validateComputerUseArguments,
      validateComputerUseFrame,
    } = await import('../../shared/computer-use.js');
    const { DAEMON_COMMAND_TYPES } = await import('../../shared/daemon-command-types.js');

    expect(COMPUTER_USE_ACTION_BATCH_MAX_STEPS).toBe(200);
    expect(COMPUTER_USE_MAX_ARGUMENT_BYTES).toBe(256 * 1024);

    expect(validateComputerUseFrame({
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: 'corr_batch_200_ok',
      tool: 'action_batch',
      arguments: {
        steps: Array.from({ length: 200 }, (_, i) => ({
          tool: i % 2 === 0 ? 'click' : 'type_text',
          arguments: i % 2 === 0 ? { x: 10, y: 20 } : { text: '你好' },
        })),
      },
    })).toMatchObject({ ok: true });

    expect(validateComputerUseFrame({
      type: DAEMON_COMMAND_TYPES.COMPUTER_USE,
      correlationId: 'corr_batch_201_err',
      tool: 'action_batch',
      arguments: {
        steps: Array.from({ length: 201 }, () => ({ tool: 'type_text', arguments: { text: 'a' } })),
      },
    })).toMatchObject({ ok: false, error: 'invalid_steps' });

    expect(validateComputerUseArguments('click', { app: 'Notes', x: 1, y: 2, smooth: true })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('click', { app: 'Notes', x: 1, y: 2, smooth: 'yes' })).toMatchObject({ ok: false, error: 'invalid_smooth' });
    expect(validateComputerUseArguments('action_batch', {
      steps: [{ tool: 'click', arguments: { x: 1, y: 2, smooth: 123 } }],
    })).toMatchObject({ ok: false, error: 'invalid_smooth:0' });
    expect(validateComputerUseArguments('action_batch', {
      steps: [
        { tool: 'click', arguments: { app: 'LibreOffice', x: 1, y: 2 } },
        { tool: 'right_click', arguments: { app: 'LibreOffice', x: 1, y: 2 } },
        { tool: 'double_click', arguments: { app: 'LibreOffice', x: 1, y: 2 } },
        { tool: 'triple_click', arguments: { app: 'LibreOffice', x: 1, y: 2 } },
        { tool: 'middle_click', arguments: { app: 'LibreOffice', x: 1, y: 2 } },
        { tool: 'move', arguments: { app: 'LibreOffice', x: 10, y: 20 } },
        { tool: 'mouse_down', arguments: { app: 'LibreOffice', x: 10, y: 20 } },
        { tool: 'mouse_up', arguments: { app: 'LibreOffice', x: 10, y: 20 } },
        { tool: 'scroll', arguments: { app: 'LibreOffice', direction: 'down', amount: 3 } },
        { tool: 'drag', arguments: { app: 'LibreOffice', from_x: 1, from_y: 2, to_x: 3, to_y: 4 } },
        { tool: 'type', arguments: { text: 'a' } },
        { tool: 'type_text', arguments: { text: 'b' } },
        { tool: 'key', arguments: { key: 'Return' } },
        { tool: 'press_key', arguments: { key: 'cmd+s' } },
        { tool: 'hold_key', arguments: { key: 'shift', holdMs: 50 } },
        { tool: 'set_value', arguments: { app: 'LibreOffice', element_index: 1, value: 'ok' } },
        { tool: 'perform_secondary_action', arguments: { app: 'LibreOffice', element_index: 1 } },
        { tool: 'sleep', arguments: { ms: 50 } },
      ],
    })).toMatchObject({ ok: true });
    expect(validateComputerUseArguments('action_batch', {
      steps: [{ tool: 'double_click', arguments: { x: 1, y: 2, smooth: 'bad' } }],
    })).toMatchObject({ ok: false, error: 'invalid_smooth:0' });

    expect(parseFastCoordinateClickArgs('click', { app: 'LibreOffice', x: 10, y: 20, button: 'right', clicks: 2 })).toEqual({
      app: 'LibreOffice',
      x: 10,
      y: 20,
      button: 'right',
      clicks: 2,
      smooth: false,
    });
    expect(parseFastCoordinateClickArgs('click', { app: 'LibreOffice', x: 10, y: 20, smooth: true })).toEqual({
      app: 'LibreOffice',
      x: 10,
      y: 20,
      button: 'left',
      clicks: 1,
      smooth: true,
    });
    expect(parseFastCoordinateClickArgs('click', { app: 'LibreOffice', x: 10, y: 20, element_index: 3 })).toBeNull();
    expect(resolveComputerUseBatchStepMaxRetries({
      stepTool: 'type_text',
      explicitRetries: 2,
      error: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR,
      errorCode: DIRECT_INPUT_PARTIAL_DELIVERY_ERROR,
    })).toBe(0);

    expect(tokenizeKeyboardTextSegments('你好世界\t测试123\r\n第二行🎉\r-flag')).toEqual([
      { kind: 'text', text: '你好世界' },
      { kind: 'tab' },
      { kind: 'text', text: '测试123' },
      { kind: 'return' },
      { kind: 'text', text: '第二行🎉' },
      { kind: 'return' },
      { kind: 'text', text: '-flag' },
    ]);

    const emojiText = 'a'.repeat(19) + '🎉b';
    const chunks = chunkUtf16UnitsForMacos(emojiText, 20);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBe(19);
    expect(chunks[1]!.length).toBe(3);
  });
});
