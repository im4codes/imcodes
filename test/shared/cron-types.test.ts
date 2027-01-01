import { describe, expect, it } from 'vitest';
import {
  CRON_COMPLETION_POLICY,
  CRON_CONTROL_CONTRACT,
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  CRON_MSG,
  CRON_PRECHECK_DEFAULTS,
  LEGACY_CRON_CONTROL_CONTRACT_V1,
  LEGACY_CRON_CONTROL_CONTRACT_V2,
  buildCronCommandId,
  buildCronRunTimelineProjection,
  buildRegisteredCronSystemContract,
  buildLegacyCronControlBlock,
  evaluateCronPreCheckResult,
  extractCronScheduleId,
  isAllowedExternalCliRestrictedCronAction,
  isCronExprShortInterval,
  normalizeCronExecutionDetail,
  normalizeCronSendActionForInterval,
  readCronRunTimelineProjection,
  registerCronControlAction,
  renderCronPreCheckCommand,
  validateCronScriptPreCheck,
  validateRegisteredCronControlAction,
} from '../../shared/cron-types.js';

describe('normalizeCronExecutionDetail', () => {
  it('recovers the newest snapshot from legacy cumulative streaming history', () => {
    const snapshots = [
      '主人',
      '主人，大头开始',
      '主人，大头开始执行今天',
      '主人，大头开始执行今天的统一追踪。\n先筛',
      '主人，大头开始执行今天的统一追踪。\n先筛一只不重复的新股票。',
    ];

    expect(normalizeCronExecutionDetail(snapshots.join('\n'))).toBe(snapshots.at(-1));
  });

  it('recovers the latest available partial snapshot when the old 4KB cap cut off the final event', () => {
    const snapshots = [
      'The answer',
      'The answer for',
      'The answer for today',
      'The answer for today contains',
      'The answer for today contains the latest partial result',
    ];
    expect(normalizeCronExecutionDetail(snapshots.join('\n'))).toBe(snapshots.at(-1));
  });

  it('does not rewrite ordinary multiline Markdown or short prefix-shaped prose', () => {
    const markdown = '# Result\n\n- first\n- second\n\n```ts\nconst value = 1;\n```';
    const prefixShapedProse = 'Step\nStep one\nStep one complete';
    const longerPrefixExample = 'A longer example\nA longer example one\nA longer example one two\nA longer example one two three';

    expect(normalizeCronExecutionDetail(markdown)).toBe(markdown);
    expect(normalizeCronExecutionDetail(prefixShapedProse)).toBe(prefixShapedProse);
    expect(normalizeCronExecutionDetail(longerPrefixExample)).toBe(longerPrefixExample);
  });
});

describe('cron idle-only schedule default', () => {
  const send = { type: 'send', target: 'w1', message: 'review' } as const;

  it.each([
    ['14:59', 14 * 60_000 + 59_000, true],
    ['15:00', 15 * 60_000, true],
    ['15:01', 15 * 60_000 + 1_000, true],
    ['daily', 86400_000, true],
    ['unknown', null, true],
  ])('defaults omitted onlyWhenIdle at the %s boundary', (_label, intervalMs, expected) => {
    expect(normalizeCronSendActionForInterval(send, intervalMs)).toMatchObject(
      expected ? { onlyWhenIdle: true } : { type: 'send', target: 'w1', message: 'review' },
    );
    if (!expected) expect(normalizeCronSendActionForInterval(send, intervalMs)).not.toHaveProperty('onlyWhenIdle');
  });

  it('also defaults manual commands without rewriting discussion actions', () => {
    expect(normalizeCronSendActionForInterval({ type: 'command', command: 'check' })).toMatchObject({ onlyWhenIdle: true });
    const discussion = { type: 'p2p', topic: 'check', mode: 'discuss' } as const;
    expect(normalizeCronSendActionForInterval(discussion)).toBe(discussion);
  });

  it('never overrides an explicit true or false choice', () => {
    expect(normalizeCronSendActionForInterval({ ...send, onlyWhenIdle: true }, 16 * 60_000)).toMatchObject({ onlyWhenIdle: true });
    expect(normalizeCronSendActionForInterval({ ...send, onlyWhenIdle: false }, 5 * 60_000)).toMatchObject({ onlyWhenIdle: false });
  });

  it('detects short cron schedule expressions', () => {
    expect(isCronExprShortInterval('*/5 * * * *')).toBe(true);
    expect(isCronExprShortInterval('*/10 * * * *')).toBe(true);
    expect(isCronExprShortInterval('*/15 * * * *')).toBe(true);
    expect(isCronExprShortInterval('* * * * *')).toBe(true);
    expect(isCronExprShortInterval('*/20 * * * *')).toBe(false);
    expect(isCronExprShortInterval('*/30 * * * *')).toBe(false);
    expect(isCronExprShortInterval('0 * * * *')).toBe(false);
    expect(isCronExprShortInterval('0 9 * * *')).toBe(false);
    expect(isCronExprShortInterval('')).toBe(false);
    expect(isCronExprShortInterval(undefined)).toBe(false);
  });
});

describe('registered cron control state', () => {
  it('pins the complete v3 execution authority behind the compact reference', () => {
    expect(CRON_CONTROL_CONTRACT).toEqual({
      contractId: 'supervision_cron_control_v3',
      version: 3,
      constraints: {
        authorization: 'user_authorized_scheduled_execution',
        executeTaskBody: 'must_execute_authoritative_task_body_now',
        scope: 'authoritative_task_body_only',
        secrets: 'never_echo_secrets',
        updateSelf: 'allow_parameter_tuning_never_disable_or_cancel_recurring',
        cancelRecurring: 'explicit_user_request_only',
        cancelUntilComplete: 'overall_goal_complete_only',
        silent: 'first_non_empty_SILENT_stops_immediately_no_more_tools',
        network: 'explicit_task_request_only',
        finalResponse: 'exactly_one',
      },
    });
  });

  it('extracts canonical schedule ids from cron command ids', () => {
    expect(buildCronCommandId('job-1', 'exec-2', 3)).toBe('cron:job-1:exec-2:attempt:3');
    expect(buildCronCommandId('job-1', undefined)).toBe('cron:job-1:dispatch');
    expect(extractCronScheduleId('cron:job-1:exec-2:attempt:3')).toBe('job-1');
    expect(extractCronScheduleId('cron:job-1:dispatch')).toBe('job-1');
    expect(extractCronScheduleId('ordinary-msg-1')).toBeUndefined();
  });

  it('migrates exact legacy v2 registrations to v3, accepts v2 in validator for skew, and reads v1/v2/v3 timeline rows', () => {
    const legacyV2 = {
      type: 'command',
      command: 'task',
      selfManaged: true,
      cronControl: { ...LEGACY_CRON_CONTROL_CONTRACT_V2, scheduleId: 'job-2' },
    } as const;
    expect(registerCronControlAction(legacyV2, 'job-2', CRON_COMPLETION_POLICY.RECURRING)).toMatchObject({
      ok: true,
      migrated: true,
      action: {
        cronControl: {
          contractId: 'supervision_cron_control_v3',
          version: 3,
          scheduleId: 'job-2',
        },
      },
    });
    expect(validateRegisteredCronControlAction(legacyV2, 'job-2')).toMatchObject({
      ok: true,
      migrated: false,
      action: { cronControl: { contractId: 'supervision_cron_control_v2', version: 2 } },
    });
    expect(validateRegisteredCronControlAction({
      ...legacyV2,
      cronControl: {
        ...legacyV2.cronControl,
        constraints: { ...legacyV2.cronControl.constraints, cancelRecurring: 'always' },
      },
    }, 'job-2')).toEqual({ ok: false, reason: 'tampered_contract_ref' });

    for (const [id, ver, constraints] of [
      [LEGACY_CRON_CONTROL_CONTRACT_V1.contractId, LEGACY_CRON_CONTROL_CONTRACT_V1.version, LEGACY_CRON_CONTROL_CONTRACT_V1.constraints],
      [LEGACY_CRON_CONTROL_CONTRACT_V2.contractId, LEGACY_CRON_CONTROL_CONTRACT_V2.version, LEGACY_CRON_CONTROL_CONTRACT_V2.constraints],
      [CRON_CONTROL_CONTRACT.contractId, CRON_CONTROL_CONTRACT.version, CRON_CONTROL_CONTRACT.constraints],
    ] as const) {
      const parsed = readCronRunTimelineProjection({
        scheduleId: 'job-2',
        name: 'Daily',
        completionPolicy: CRON_COMPLETION_POLICY.RECURRING,
        taskBody: 'Check',
        contractId: id,
        contractVersion: ver,
        constraints,
        status: 'dispatched',
      });
      expect(parsed?.contractId).toBe(id);
      expect(parsed?.contractVersion).toBe(ver);
    }
    expect(readCronRunTimelineProjection({
      scheduleId: 'job-2',
      name: 'Daily',
      completionPolicy: CRON_COMPLETION_POLICY.RECURRING,
      taskBody: 'Check',
      contractId: 'supervision_cron_control_v99',
      contractVersion: 99,
      constraints: CRON_CONTROL_CONTRACT.constraints,
      status: 'dispatched',
    })).toBeUndefined();
  });

  it('makes execution mandatory without weakening scope, secrets, SILENT, or explicit network authority', () => {
    const action = { type: 'command', command: 'SSH to the named host and call the specified webhook.', selfManaged: true } as const;
    const contract = buildRegisteredCronSystemContract(action, 'job-authorized');
    expect(contract.body).toContain('user-authorized scheduled execution');
    expect(contract.body).toContain('MUST execute authoritative.taskBody now');
    expect(contract.body).toContain('Network, SSH, and webhook actions are allowed only when authoritative.taskBody explicitly requests them');
    expect(contract.body).toContain('never echo secrets');
    expect(contract.body).toContain('first_non_empty_SILENT_stops_immediately_no_more_tools');
    expect(contract.body).toContain('"network":"explicit_task_request_only"');
  });

  it('migrates only the exact legacy v1 registration and rejects tampered legacy state', () => {
    const legacy = {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...LEGACY_CRON_CONTROL_CONTRACT_V1, scheduleId: 'job-1' },
    } as const;
    const result = registerCronControlAction(legacy, 'job-1', CRON_COMPLETION_POLICY.RECURRING);
    expect(result).toMatchObject({ ok: true, migrated: true, action: { cronControl: {
      contractId: CRON_CONTROL_CONTRACT.contractId,
      version: CRON_CONTROL_CONTRACT.version,
    } } });
    expect(registerCronControlAction({
      ...legacy,
      cronControl: { ...legacy.cronControl, constraints: { ...legacy.cronControl.constraints, network: 'always' } },
    }, 'job-1', CRON_COMPLETION_POLICY.RECURRING)).toEqual({ ok: false, reason: 'tampered_contract_ref' });
  });

  it('builds a bounded live/reload cron-run projection with schedule metadata', () => {
    const projection = buildCronRunTimelineProjection({
      type: CRON_MSG.DISPATCH, jobId: 'job-1', executionId: 'run-1', jobName: 'Daily review',
      serverId: 'server-1', projectName: 'project', targetRole: 'brain', cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai', completionPolicy: CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
      previousRunAt: 10, nextRunAt: 20, action: { type: 'command', command: 'Review the build.' },
    });
    expect(projection).toMatchObject({
      scheduleId: 'job-1', name: 'Daily review', executionId: 'run-1', cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai', previousRunAt: 10, nextRunAt: 20, taskBody: 'Review the build.',
      contractId: CRON_CONTROL_CONTRACT.contractId, status: 'dispatched',
    });
  });

  it('migrates a legacy full block once and keeps restart hydration idempotent', () => {
    const scheduleId = 'job-legacy';
    const body = 'Inspect progress';
    const legacy = `${body}\n\n${buildLegacyCronControlBlock(
      scheduleId,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    )}`;
    const first = registerCronControlAction(
      { type: 'command', command: legacy, selfManaged: true },
      scheduleId,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    );
    expect(first).toEqual({
      ok: true,
      migrated: true,
      action: {
        type: 'command', command: body, selfManaged: true,
        cronControl: {
          contractId: CRON_CONTROL_CONTRACT.contractId,
          version: CRON_CONTROL_CONTRACT.version,
          scheduleId,
          constraints: CRON_CONTROL_CONTRACT.constraints,
        },
      },
    });
    if (!first.ok) throw new Error(first.reason);
    expect(registerCronControlAction(
      first.action,
      scheduleId,
      CRON_COMPLETION_POLICY.UNTIL_COMPLETE,
    )).toEqual({ ok: true, action: first.action, migrated: false });
    expect(validateRegisteredCronControlAction(first.action, scheduleId))
      .toEqual({ ok: true, action: first.action, migrated: false });
  });

  it.each([
    ['missing body', { type: 'command', command: ' ', selfManaged: true }, 'missing_authoritative_body'],
    ['missing contract', { type: 'command', command: 'task', selfManaged: true }, 'missing_authoritative_contract'],
    ['unknown version', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...CRON_CONTROL_CONTRACT, scheduleId: 'job-1', version: 9 },
    }, 'unknown_contract_version'],
    ['task mismatch', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...CRON_CONTROL_CONTRACT, scheduleId: 'job-other' },
    }, 'task_id_mismatch'],
    ['tampered ref', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: { ...CRON_CONTROL_CONTRACT, scheduleId: 'job-1', contractId: 'unknown_v9' },
    }, 'tampered_contract_ref'],
    ['tampered body', {
      type: 'command', command: 'task', selfManaged: true,
      cronControl: {
        ...CRON_CONTROL_CONTRACT, scheduleId: 'job-1',
        constraints: { ...CRON_CONTROL_CONTRACT.constraints, network: 'always' },
      },
    }, 'tampered_contract_body'],
  ] as const)('fails closed for %s', (_label, action, reason) => {
    expect(validateRegisteredCronControlAction(action, 'job-1')).toEqual({ ok: false, reason });
  });

  it('does not strip a legacy block whose schedule binding is different', () => {
    expect(registerCronControlAction({
      type: 'command', selfManaged: true,
      command: `task\n\n${buildLegacyCronControlBlock('other-job', CRON_COMPLETION_POLICY.RECURRING)}`,
    }, 'job-1', CRON_COMPLETION_POLICY.RECURRING)).toEqual({
      ok: false,
      reason: 'legacy_contract_mismatch',
    });
  });
});

describe('cron script preCheck validation, evaluation & rendering', () => {
  it('validates timeout bounds (1s..15m, default 60s) and callbackTimeoutMs bounds (1m..24h)', () => {
    expect(CRON_PRECHECK_DEFAULTS.MIN_TIMEOUT_MS).toBe(1_000);
    expect(CRON_PRECHECK_DEFAULTS.TIMEOUT_MS).toBe(60_000);
    expect(CRON_PRECHECK_DEFAULTS.MAX_TIMEOUT_MS).toBe(900_000);
    expect(CRON_PRECHECK_DEFAULTS.CALLBACK_TIMEOUT_MS).toBe(7_200_000);
    expect(CRON_PRECHECK_DEFAULTS.MIN_CALLBACK_TIMEOUT_MS).toBe(60_000);
    expect(CRON_PRECHECK_DEFAULTS.MAX_CALLBACK_TIMEOUT_MS).toBe(86_400_000);
    expect(CRON_PRECHECK_DEFAULTS.MAX_OUTPUT_BYTES).toBe(524_288);

    const minOk = validateCronScriptPreCheck({
      script: 'echo ok',
      timeoutMs: 1_000,
      asyncCallback: true,
      callbackTimeoutMs: 60_000,
      triggerOn: {},
    });
    expect(minOk.ok).toBe(true);

    const maxOk = validateCronScriptPreCheck({
      script: 'echo ok',
      timeoutMs: 900_000,
      asyncCallback: true,
      callbackTimeoutMs: 86_400_000,
      triggerOn: { outputContains: ['ERR'] },
    });
    expect(maxOk.ok).toBe(true);

    expect(validateCronScriptPreCheck({ script: 'echo', timeoutMs: 999, triggerOn: {} }).ok).toBe(false);
    expect(validateCronScriptPreCheck({ script: 'echo', timeoutMs: 900_001, triggerOn: {} }).ok).toBe(false);
    expect(validateCronScriptPreCheck({ script: 'echo', callbackTimeoutMs: 59_999, triggerOn: {} }).ok).toBe(false);
    expect(validateCronScriptPreCheck({ script: 'echo', callbackTimeoutMs: 86_400_001, triggerOn: {} }).ok).toBe(false);
    expect(validateCronScriptPreCheck({ script: 'echo', triggerOn: { outputRegex: '[invalid' } }).ok).toBe(false);
    expect(validateCronScriptPreCheck({
      script: 'echo',
      triggerOn: { nonZeroExit: false, timeout: false, nonEmptyOutput: false },
    }).ok).toBe(false);
  });

  it('rejects external_cli actions carrying preCheck', () => {
    expect(isAllowedExternalCliRestrictedCronAction({ type: 'command', selfManaged: true })).toBe(true);
    expect(isAllowedExternalCliRestrictedCronAction({
      type: 'command',
      selfManaged: true,
      preCheck: { script: 'id', triggerOn: {} },
    })).toBe(false);
  });

  it('evaluates abnormal trigger rules accurately without cross-firing disabled flags', () => {
    const keywordOnly = validateCronScriptPreCheck({
      script: 'check.sh',
      triggerOn: { nonZeroExit: false, timeout: false, outputContains: ['ERR'] },
    });
    if (!keywordOnly.ok) throw new Error(keywordOnly.error);

    expect(evaluateCronPreCheckResult(keywordOnly.value, {
      exitCode: 0, timedOut: false, durationMs: 12, stdout: 'fatal ERR found', stderr: '',
    })).toEqual({ triggered: true, matchedRules: ['outputContains:ERR'] });

    expect(evaluateCronPreCheckResult(keywordOnly.value, {
      exitCode: 1, timedOut: false, durationMs: 12, stdout: 'clean', stderr: '',
    })).toEqual({ triggered: false, matchedRules: [] });

    const codeAndRegex = validateCronScriptPreCheck({
      script: 'check.sh',
      triggerOn: { nonZeroExit: false, timeout: false, exitCodes: [42], nonEmptyOutput: true, outputRegex: 'panic:\\s+\\w+' },
    });
    if (!codeAndRegex.ok) throw new Error(codeAndRegex.error);
    expect(evaluateCronPreCheckResult(codeAndRegex.value, {
      exitCode: 42, timedOut: false, durationMs: 5, stdout: '', stderr: 'panic: oom',
    })).toEqual({
      triggered: true,
      matchedRules: ['exitCode:42', 'nonEmptyOutput', 'outputRegex'],
    });
    expect(CRON_EXECUTION_STATUS_SKIPPED_OK).toBe('skipped_ok');
  });

  it('renders placeholders including {{logFile}} and truncates auto-appended summary safely', () => {
    const hugeOut = 'X'.repeat(10_000);
    const withPlaceholders = renderCronPreCheckCommand(
      'Alert exit={{exitCode}} rules={{matchedRules}} log={{logFile}} out={{stdout}}',
      { exitCode: 2, timedOut: false, durationMs: 88, stdout: hugeOut, stderr: '' },
      ['nonZeroExit'],
      '/tmp/test-precheck.log',
    );
    expect(withPlaceholders).toContain('exit=2');
    expect(withPlaceholders).toContain('rules=nonZeroExit');
    expect(withPlaceholders).toContain('log=/tmp/test-precheck.log');
    expect(withPlaceholders).toContain('...[truncated]');
    expect(withPlaceholders.length).toBeLessThan(4_500);

    const autoAppended = renderCronPreCheckCommand(
      'Investigate health check failure',
      { exitCode: 1, timedOut: false, durationMs: 40, stdout: hugeOut, stderr: 'err line' },
      ['nonZeroExit'],
      '/var/lib/imcodes/cron-precheck-logs/j1/123.log',
    );
    expect(autoAppended).toContain('[preCheck triggered] exit=1 timedOut=false durationMs=40 matched=nonZeroExit');
    expect(autoAppended).toContain('Result file: /var/lib/imcodes/cron-precheck-logs/j1/123.log');
    const appendedBlock = autoAppended.split('\n\n')[1]!;
    expect(appendedBlock.length).toBeLessThanOrEqual(CRON_PRECHECK_DEFAULTS.MAX_SUMMARY_OUTPUT_CHARS);
  });
});
