import { describe, expect, it } from 'vitest';
import {
  MEMORY_MCP_CAPS,
  MEMORY_MCP_FORBIDDEN_ARG_NAMES,
  MEMORY_MCP_TOOL_CONTRACTS,
  MEMORY_MCP_TOOL_NAME_LIST,
  MEMORY_MCP_TOOL_NAMES,
  VOICE_HOTWORDS_MCP_TOOL_CONTRACTS,
  SUPERVISION_INTEGRATION_PREFLIGHT_REQUIRED_FIELDS,
  SUPERVISION_INTEGRATION_FINALIZATION_RECORD_ONLY_FIELDS,
  SUPERVISION_INTEGRATION_FINALIZATION_REQUIRED_FIELDS,
  buildMcpDisabledResult,
  pickAllowedMcpArgs,
  stripForbiddenMcpArgs,
} from '../../shared/memory-mcp-contracts.js';
import { PREFERENCE_MAX_BYTES } from '../../shared/preference-ingest.js';
import { formatCloudDocQuoteBadge } from '../../web/src/cloud-docs-reference.js';

function collectDescriptions(schema: { description?: string; properties?: Readonly<Record<string, unknown>> }): string[] {
  const descriptions: string[] = [];
  if (schema.description) descriptions.push(schema.description);
  for (const value of Object.values(schema.properties ?? {})) {
    descriptions.push(...collectDescriptions(value as { description?: string; properties?: Readonly<Record<string, unknown>> }));
  }
  return descriptions;
}

// Assertions that pinned illustrative PHRASING (example sentences, restated
// synonyms) were removed: they forced the descriptions to stay long without
// protecting behaviour. Every assertion that pins an operational fact -- FIFO
// semantics, candidateCount/truncated, list_machines avoidance, timeouts --
// is kept, so the contract is shorter but not weaker.
describe('memory MCP shared contracts', () => {
  it('publishes a strict structured integration-finalization branch without removing legacy assignment finish', () => {
    const finish = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_FINISH].inputSchema;
    // The caller's revision authority is mandatory: a delayed/retried
    // predecessor finish must be refusable, never inferred as current.
    expect(finish).toMatchObject({ additionalProperties: false, required: ['assignmentId', 'revision'] });
    const finalization = MEMORY_MCP_TOOL_CONTRACTS[
      MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE
    ].inputSchema;
    expect(finalization).toMatchObject({
      additionalProperties: false,
      required: [...SUPERVISION_INTEGRATION_FINALIZATION_REQUIRED_FIELDS],
    });
    expect(finalization.properties?.verdict?.enum).toEqual(['PASS']);
    expect(finalization.properties?.ciResult?.enum).toEqual([
      'success', 'ci_not_configured', 'ci_unavailable', 'pending', 'failure',
    ]);
    expect(finalization.properties?.ciResult?.description).toContain(
      'including failure is descriptive and non-blocking',
    );
    expect(MEMORY_MCP_TOOL_CONTRACTS[
      MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_FINALIZE
    ].description).toContain('PASS plus exact Git/push evidence is the finalization authority');
    expect(finalization.required).not.toContain('ciResult');
    expect(finalization.required).not.toContain('externalRunId');
    expect(finalization.required).not.toContain('externalHeadSha');
    expect(finalization.properties?.pushResult?.enum).toEqual(['pushed', 'already_present']);
    expect(finalization.required).not.toContain('preflightToken');
    expect(finalization.properties?.preflightToken?.description).toContain(
      'exact verified already_present backfill may omit it',
    );
    for (const field of SUPERVISION_INTEGRATION_FINALIZATION_RECORD_ONLY_FIELDS) {
      expect(finalization.required).not.toContain(field);
      expect(finalization.properties).toHaveProperty(field);
      expect(finalization.properties?.[field]?.type).toBeUndefined();
    }

    const start = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SUPERVISION_TASK_START].inputSchema;
    expect(start.properties?.scopeFiles?.type).toBeUndefined();
    const sendTask = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE]
      .inputSchema.properties?.task as { properties?: Record<string, { type?: string }> } | undefined;
    expect(sendTask?.properties?.ownedFiles?.type).toBeUndefined();
  });

  it('exposes the registered MCP tool names including the execution-clone destroy + machine tools', () => {
    expect(MEMORY_MCP_TOOL_NAME_LIST).toEqual([
      'search_memory',
      'list_memory_summaries',
      'get_memory_sources',
      'archive_memory',
      'restore_memory',
      'delete_memory',
      'update_memory',
      'memory_feedback',
      'save_observation',
      'save_preference',
      'memory_injection_get',
      'memory_injection_set',
      'session_identity_get',
      'session_identity_set',
      'session_identity_clear',
      'session_identity_refresh',
      'verification_machine_list',
      'verification_machine_set',
      'verification_machine_remove',
      'verification_machine_verify',
      'peer_audit_reply',
      'delegation_reply',
      'send_list_targets',
      'pair_list',
      'pair_get',
      'pair_history',
      'pair_decision_record',
      'pair_decision_history',
      'pair_create',
      'pair_dispatch',
      'pair_close',
      'pair_pause',
      'pair_resume',
      'pair_reassign',
      'pair_next_round',
      'pair_verdict',
      'pair_set_max_concurrency',
      'pair_get_max_concurrency',
      'pair_workspace_gc',
      'session_history',
      'session_runtime_identity_get',
      'session_restart',
      'session_close',
      'session_model',
      'session_rename',
      'session_pin',
      'session_create',
      'send_message',
      'send_im_message',
      'pair_task_get',
      'pair_task_update',
      'pair_task_check',
      'pair_resource_claim',
      'callback_update',
      'send_stop',
      'destroy_execution_clone',
      'cron_create_self',
      'cron_update_self',
      'cron_cancel_self',
      'cron_create',
      'cron_list',
      'cron_update',
      'cron_delete',
      'cron_pause_self',
      'cron_resume_self',
      'cron_pause',
      'cron_resume',
      // Machine remote-exec surface — FULL-only (controlled-node-remote-exec 10.12).
      'list_machines',
      'exec_remote',
      'exec_remote_list',
      'exec_remote_stop',
      'send_file_to_machine',
      'fetch_file_from_machine',
      'computer_use_docs',
      'computer_use_call',
      'ui_tree_blocklist_get',
      'ui_tree_blocklist_set',
      'cloud_docs',
      'port_forward_open',
      'port_forward_list',
      'port_forward_close',
      'rename_machine',
      'set_machine_remark',
      'list_machine_groups',
      'add_machine_to_group',
      'remove_machine_from_group',
      'ask_user',
      'collab_list_targets',
      'collab_list_tasks',
      'collab_get_task',
      'collab_send',
      'collab_session_history',
      'quick_collab_list',
      'quick_collab_add',
      'quick_collab_remove',
      'quick_collab_send',
      'quick_collab_vote',
      'advisory_council_manage',
    ]);
    expect(VOICE_HOTWORDS_MCP_TOOL_CONTRACTS.voice_hotwords_get.inputSchema.properties?.scope?.enum).toEqual([
      'all', 'project', 'user',
    ]);
    expect(VOICE_HOTWORDS_MCP_TOOL_CONTRACTS.voice_hotwords_set.inputSchema.properties).toHaveProperty('raw');
    expect(VOICE_HOTWORDS_MCP_TOOL_CONTRACTS.voice_hotwords_set.inputSchema.properties).toHaveProperty('entries');
    expect(Object.keys(MEMORY_MCP_TOOL_CONTRACTS).filter((name) => MEMORY_MCP_TOOL_NAME_LIST.includes(name as never)))
      .toEqual([...MEMORY_MCP_TOOL_NAME_LIST]);
  });

  it('publishes structured pair lifecycle schemas with assignment and replay fields', () => {
    const create = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE].inputSchema;
    const dispatch = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_DISPATCH].inputSchema;
    const close = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE].inputSchema;
    const reassign = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_REASSIGN].inputSchema;
    const nextRound = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_NEXT_ROUND].inputSchema;
    const verdict = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_VERDICT].inputSchema;
    expect(create.required).toEqual(['title', 'brief']);
    expect(create.properties?.title).toMatchObject({ type: 'string', minLength: 1 });
    expect(Object.keys(create.properties ?? {})).toEqual(expect.arrayContaining([
      'taskId', 'title', 'brief', 'executor', 'auditor', 'executorModel', 'auditorModel', 'createExecutor', 'createAuditor', 'executionPool', 'idempotencyKey',
    ]));
    expect(dispatch.required).toEqual(['taskId']);
    expect(Object.keys(dispatch.properties ?? {})).toEqual(expect.arrayContaining(['taskId', 'idempotencyKey']));
    expect(close.required).toEqual(['taskId', 'action']);
    expect(Object.keys(reassign.properties ?? {})).toEqual(expect.arrayContaining(['executor', 'auditor', 'executorModel', 'auditorModel', 'idempotencyKey']));
    expect(nextRound.required).toEqual(['taskId']);
    expect(Object.keys(verdict.properties ?? {})).toEqual(expect.arrayContaining(['verdict', 'blocking', 'p0', 'p1', 'p2', 'p3', 'p4', 'idempotencyKey']));
  });

  it('keeps search as a text-query contract and send files as path references', () => {
    const search = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY].inputSchema.properties ?? {};
    expect(Object.keys(search)).toEqual(['query', 'limit', 'sources', 'includeKnowledge']);
    expect(search).not.toHaveProperty('embedding');
    expect(search).not.toHaveProperty('vector');

    const summaries = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.LIST_MEMORY_SUMMARIES].inputSchema.properties ?? {};
    expect(Object.keys(summaries)).toEqual(['projectionClass', 'limit']);
    expect(summaries).not.toHaveProperty('query');

    const archive = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.ARCHIVE_MEMORY].inputSchema.properties ?? {};
    const update = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.UPDATE_MEMORY].inputSchema.properties ?? {};
    const feedback = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.MEMORY_FEEDBACK].inputSchema.properties ?? {};
    expect(Object.keys(archive)).toEqual(['projectionId', 'ref']);
    expect(Object.keys(update)).toEqual(['projectionId', 'observationId', 'ref', 'text']);
    expect(Object.keys(feedback)).toEqual(['projectionId', 'ref', 'feedback', 'reason']);
    expect(archive).not.toHaveProperty('projectId');
    expect(update).not.toHaveProperty('namespace');
    expect(feedback).not.toHaveProperty('userId');

    const send = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE];
    const sendAlias = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEND_IM_MESSAGE];
    expect(sendAlias.inputSchema).toEqual(send.inputSchema);
    expect(sendAlias.statusSchema).toEqual(send.statusSchema);
    const files = send.inputSchema.properties?.files as { description?: string } | undefined;
    const deliveryMode = send.inputSchema.properties?.deliveryMode as { enum?: string[]; description?: string } | undefined;
    expect(files?.description).toMatch(/path references/i);
    expect(files?.description).toMatch(/not read or transferred/i);
    expect(deliveryMode?.enum).toEqual(['append', 'queue']);
    expect(deliveryMode?.description).toContain('never inserts into the active turn');
  });

  it('advertises the active-user shell 3600 second max timeout and 1800 second default without widening GUI methods', () => {
    const call = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL];
    const timeout = call.inputSchema.properties?.timeoutMs as { minimum?: number; maximum?: number; description?: string } | undefined;
    expect(timeout).toMatchObject({ minimum: 1_000, maximum: 3_600_000 });
    expect(timeout?.description).toContain('GUI/browser');
    expect(timeout?.description).toContain('120000');
    expect(timeout?.description).toContain('default 30000');
    expect(timeout?.description).toContain('shell_session1');
    expect(timeout?.description).toContain('3600000');
    expect(timeout?.description).toContain('default 1800000');
  });

  it('directs shell and executable intent to exec_remote instead of GUI OCU', () => {
    const exec = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.EXEC_REMOTE].description;
    const ocu = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL].description;
    expect(exec).toContain('ipmitool.exe');
    expect(exec).toContain('MUST use exec_remote');
    expect(exec).toContain('NEVER repeat or summarize its text');
    expect(exec).toContain('record only the task dispatch and bounded outcome facts');
    expect(ocu).toContain('Do not use GUI OCU for a shell/CLI/executable request');
    expect(ocu).toContain('does not mean the machine is unauthorized or uncontrollable');
    expect(ocu).toContain('accessibility_tree');
    expect(ocu).toContain('get_app_state');
    expect(ocu).toContain('browser_snapshot');
    expect(ocu).toContain('computer_use_docs');
    expect(ocu).toContain('browser_batch');
    expect(ocu).toContain('action_batch');
    expect(ocu).toContain('returnSnapshotAfter:true');
    expect(ocu).toContain('about:blank');
    expect(ocu).toContain('returnStateAfter:"app_state"');
    expect(ocu).toContain('machines=[...]');
    const ocuArgsDesc = (MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_CALL].inputSchema.properties?.arguments as { description?: string } | undefined)?.description;
    expect(ocuArgsDesc).toContain('element_index');
    expect(ocuArgsDesc).toContain('from_x');
    expect(ocuArgsDesc).toContain('to_x');
    expect(ocuArgsDesc).toContain('browser_batch');
    expect(ocuArgsDesc).toContain('browser_fill');
    expect(ocuArgsDesc).toContain('browser_click');
    expect(ocuArgsDesc).toContain('returnSnapshotAfter:true');
    expect(ocuArgsDesc).toContain('action_batch');
    expect(ocuArgsDesc).toContain('type_text');
    expect(ocuArgsDesc).toContain('returnStateAfter:"app_state"');
    const docsDesc = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.COMPUTER_USE_DOCS].description;
    expect(docsDesc).toContain('overview');
    expect(docsDesc).toContain('safety');
  });

  it('documents scoped send target discovery and self-target rejection', () => {
    const sendList = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEND_LIST_TARGETS];
    const sendMessage = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEND_MESSAGE];
    const delegationReply = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.DELEGATION_REPLY];

    expect(sendList.description).toContain('current caller session');
    expect(sendList.description).toContain('stopped sessions are excluded');
    expect(sendList.description).toContain('if this returns no items');
    expect(sendMessage.description).toContain('exact send_list_targets target');
    expect(sendMessage.description).toContain('Callers and labels are invalid targets');
    expect(sendMessage.description).toContain('append by default');
    expect(sendMessage.description).toContain('durable FIFO fallback');
    expect(sendMessage.description).toContain('queue is opt-in FIFO only');
    expect(sendMessage.description).toContain('Returns status');
    expect(delegationReply.description).toContain('append-only');
    expect(delegationReply.inputSchema.properties).not.toHaveProperty('replyCapability');
    const peerAuditReply = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PEER_AUDIT_REPLY];
    expect(peerAuditReply.inputSchema.required).toEqual([
      'taskId',
      'assignmentId',
      'attemptId',
      'revision',
      'receiptKind',
      'findings',
      'validations',
    ]);

    const sendListQuery = sendList.inputSchema.properties?.query as { description?: string } | undefined;
    const sendMessageText = sendMessage.inputSchema.properties?.message as { description?: string } | undefined;
    const sendMessageReply = sendMessage.inputSchema.properties?.reply as { description?: string } | undefined;
    const sendMessageAudit = sendMessage.inputSchema.properties?.audit as {
      description?: string;
      properties?: Record<string, { enum?: string[] }>;
      required?: string[];
    } | undefined;
    const sendMessageBroadcast = sendMessage.inputSchema.properties?.broadcast as { description?: string } | undefined;
    expect(sendListQuery?.description).toContain('cc');
    expect(sendMessageAudit?.description).toContain('automatic-supervision');
    expect(sendMessageAudit?.properties?.kind?.enum).toEqual(['supervision_audit']);
    expect(sendMessageAudit?.required).toEqual(['kind', 'attemptId', 'auditedSessionName']);
  });

  it('provides operational tool and parameter descriptions without secret/doc leakage', () => {
    const secretOrDocLeakPattern = /IMCODES_(?!CRON_|TS_SDK\b)|server token|api key|docs\/mcp|namespace json/i;
    for (const name of MEMORY_MCP_TOOL_NAME_LIST) {
      const contract = MEMORY_MCP_TOOL_CONTRACTS[name];
      expect(contract.description.trim()).not.toEqual('');
      expect(contract.description).not.toMatch(/\b(tool|does stuff|see docs|external documentation)\b/i);
      for (const [property, schema] of Object.entries(contract.inputSchema.properties ?? {})) {
        expect(property).not.toEqual('');
        expect((schema as { description?: string }).description?.trim()).not.toEqual('');
      }
      const allDescriptions = [contract.description, ...collectDescriptions(contract.inputSchema)].join('\n');
      expect(allDescriptions).not.toMatch(secretOrDocLeakPattern);
    }
    expect('$IMCODES_TS_SDK').not.toMatch(secretOrDocLeakPattern);
    expect('$IMCODES_TS_SDK_TOKEN').toMatch(secretOrDocLeakPattern);
    expect('$IMCODES_API_KEY').toMatch(secretOrDocLeakPattern);
  });

  it('tells the model an ambiguous ref is bounded and that empty sources is not "no memory"', () => {
    // This description is what the model actually reads — registerMemoryMcpTools
    // publishes it verbatim. It previously promised "every match" while the
    // implementation expanded at most four, so a caller could stop looking with
    // the answer sitting in an omitted record; and an ambiguous reply carries an
    // empty `sources`, which reads as "no memory" unless the text says otherwise.
    const getSources = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES];

    expect(getSources.description).toContain('up to four');
    expect(getSources.description).toContain('candidateCount');
    expect(getSources.description).toContain('truncated');
    expect(getSources.description).toMatch(/not.*no memory/i);
  });

  it('documents source expansion without assuming host-exposed tool names', () => {
    const search = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SEARCH_MEMORY];
    const getSources = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.GET_MEMORY_SOURCES];
    const projectionId = getSources.inputSchema.properties?.projectionId as { description?: string } | undefined;
    const observationId = getSources.inputSchema.properties?.observationId as { description?: string } | undefined;
    const ref = getSources.inputSchema.properties?.ref as { description?: string } | undefined;

    expect(search.description).toContain('use those fields for source expansion');
    expect(search.description).not.toContain('call get_memory_sources');
    expect(search.description).toContain('sourceLookup');
    expect(search.description).toMatch(/typed sourceLookup/i);
    expect(getSources.description).toContain('observation id');
    expect(getSources.description).toContain('compact ref');
    expect(projectionId?.description).toContain('memory-search result');
    expect(observationId?.description).toContain('memory-search result');
    expect(ref?.description).toContain('startup memory');
  });

  it('pins locked caps and disabled response shape', () => {
    expect(MEMORY_MCP_CAPS).toMatchObject({
      OBSERVATION_CONTENT_MAX_BYTES: 16 * 1024,
      OBSERVATION_TAGS_MAX_COUNT: 8,
      OBSERVATION_TAG_MAX_CHARS: 64,
      PREFERENCE_MAX_BYTES,
      SEND_MESSAGE_IDEMPOTENCY_WINDOW_MS: 5_000,
      SEND_MESSAGE_MAX_BYTES: 64 * 1024,
      SEND_FILES_MAX_COUNT: 32,
      SEND_FILE_PATH_MAX_CHARS: 512,
      CRON_MIN_INTERVAL_MINUTES: 5,
      CRON_AGENT_SHORT_INTERVAL_THRESHOLD_MINUTES: 20,
      CRON_SHORT_INTERVAL_REASON_MAX_CHARS: 500,
      CRON_EXPIRES_AT_MAX_DAYS: 90,
      CRON_LIST_MAX_LIMIT: 100,
      LIST_MEMORY_SUMMARIES_DEFAULT_LIMIT: 20,
      LIST_MEMORY_SUMMARIES_MAX_LIMIT: 100,
    });
    expect(buildMcpDisabledResult('mem.feature.quick_search', { items: [] })).toEqual({
      status: 'disabled',
      reason: 'feature_disabled',
      disabledFlag: 'mem.feature.quick_search',
      recoverable: true,
      items: [],
    });
  });

  it('does not include forbidden authority fields in schemas and strips them at runtime', () => {
    for (const contract of Object.values(MEMORY_MCP_TOOL_CONTRACTS)) {
      for (const forbidden of MEMORY_MCP_FORBIDDEN_ARG_NAMES) {
        expect(contract.inputSchema.properties ?? {}).not.toHaveProperty(forbidden);
      }
    }

    const stripped = stripForbiddenMcpArgs({
      content: 'persist me',
      userId: 'mallory',
      namespace: { scope: 'org_shared' },
      fingerprint: 'forged',
      sourceSessionName: 'deck_sub_forged',
      sourceProjectName: 'other',
      sourceServerId: 'srv-forged',
      token: 'secret',
    });
    expect(stripped).toEqual({ content: 'persist me' });
    expect(pickAllowedMcpArgs({ content: 'ok', extra: true, state: 'active' }, ['content'])).toEqual({ content: 'ok' });
  });

  it('keeps cron shared schemas aligned with the registered top-level MCP inputs', () => {
    const cronCreateSelf = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF].inputSchema;
    expect(Object.keys(cronCreateSelf.properties ?? {})).toEqual([
      'cronExpr',
      'shortIntervalReason',
      'message',
      'name',
      'timezone',
      'expiresAt',
      'completionPolicy',
      'onlyWhenIdle',
      'preCheck',
    ]);
    expect(cronCreateSelf.required).toEqual(['cronExpr', 'message']);
    expect(cronCreateSelf.properties ?? {}).not.toHaveProperty('sessionName');

    const cronUpdateSelf = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF].inputSchema;
    expect(Object.keys(cronUpdateSelf.properties ?? {})).toEqual([
      'id',
      'cronExpr',
      'shortIntervalReason',
      'message',
      'name',
      'timezone',
      'expiresAt',
      'completionPolicy',
      'onlyWhenIdle',
      'force',
      'preCheck',
    ]);
    expect(cronUpdateSelf.required).toEqual(['id']);
    expect(cronUpdateSelf.properties ?? {}).not.toHaveProperty('sessionName');

    const cronCancelSelf = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF].inputSchema;
    expect(Object.keys(cronCancelSelf.properties ?? {})).toEqual(['id', 'name', 'all', 'force']);
    expect(cronCancelSelf.properties ?? {}).not.toHaveProperty('sessionName');

    const cronCreate = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE].inputSchema;
    expect(Object.keys(cronCreate.properties ?? {})).toEqual([
      'name',
      'cronExpr',
      'shortIntervalReason',
      'projectName',
      'targetRole',
      'targetSessionName',
      'action',
      'timezone',
      'expiresAt',
      'completionPolicy',
    ]);
    expect(cronCreate.required).toEqual(['name', 'cronExpr', 'action']);
    expect(cronCreate.properties ?? {}).not.toHaveProperty('schedule');

    const cronList = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_LIST].inputSchema;
    expect(Object.keys(cronList.properties ?? {})).toEqual([
      'projectName',
      'limit',
    ]);
    expect(cronList.properties ?? {}).not.toHaveProperty('cursor');

    const cronUpdate = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE].inputSchema;
    expect(Object.keys(cronUpdate.properties ?? {})).toEqual([
      'id',
      'name',
      'cronExpr',
      'shortIntervalReason',
      'projectName',
      'targetRole',
      'targetSessionName',
      'action',
      'timezone',
      'expiresAt',
      'completionPolicy',
      'force',
    ]);
    expect(cronUpdate.required).toEqual(['id']);
    expect(cronUpdate.properties ?? {}).not.toHaveProperty('schedule');

    const cronDelete = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_DELETE].inputSchema;
    expect(Object.keys(cronDelete.properties ?? {})).toEqual(['id', 'force']);
    expect(cronDelete.required).toEqual(['id']);
  });

  it('documents cron scheduling limits and structured send source-target resolution', () => {
    const cronCreateSelf = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE_SELF];
    const cronUpdateSelf = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE_SELF];
    const cronCancelSelf = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CANCEL_SELF];
    const cronCreate = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_CREATE];
    const cronUpdate = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CRON_UPDATE];
    const createProps = cronCreate.inputSchema.properties ?? {};
    const updateProps = cronUpdate.inputSchema.properties ?? {};

    expect(cronCreateSelf.description).toContain('Preferred self-wakeup');
    expect(cronCreateSelf.description).toContain('current session');
    expect(cronCreateSelf.description).toContain('Identity is automatic');
    expect(cronCreateSelf.description).toContain('shortIntervalReason');
    expect(cronUpdateSelf.description).toContain('self-wakeup');
    expect(cronCancelSelf.description).toContain('force=true');
    expect(cronCancelSelf.description).toContain('until_complete');
    expect((cronCancelSelf.inputSchema.properties?.force as { description?: string }).description).toContain('Required');
    expect(cronCreate.description).toContain('cron_create_self');
    expect(cronCreate.description).toContain('5 minutes');
    expect((createProps.cronExpr as { description?: string }).description).toContain('5 minutes');
    expect((createProps.targetSessionName as { description?: string }).description).toContain('source session');
    expect((createProps.targetSessionName as { type?: unknown }).type).toEqual(['string', 'null']);
    expect((createProps.action as { description?: string }).description).toContain('type: "send"');
    expect((createProps.timezone as { description?: string }).description).toContain('cron timezone');
    expect((createProps.expiresAt as { description?: string }).description).toContain('offset-ISO');
    expect((createProps.expiresAt as { description?: string }).description).toContain('future sends only');
    expect(cronUpdate.description).toContain('5 minutes');
    expect((updateProps.targetSessionName as { type?: unknown }).type).toEqual(['string', 'null']);
    expect((updateProps.action as { description?: string }).description).toContain('send action');
    expect((updateProps.expiresAt as { description?: string }).description).toContain('future sends only');
  });

  it('documents the canonical CloudDoc chat citation format matching formatCloudDocQuoteBadge across turns and renames', () => {
    const cloudDocs = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.CLOUD_DOCS];
    const canonicalPattern = formatCloudDocQuoteBadge({ kind: 'cloud_doc', name: '<name>', docId: '<docId>' });
    expect(canonicalPattern).toBe('[CloudDoc: <name> | id=<docId>]');
    expect(cloudDocs.description).toContain(canonicalPattern);
    expect(cloudDocs.description).toContain('id=<docId>');
    expect(cloudDocs.description).toMatch(/every turn|turn 1|turn 2/i);
    expect(cloudDocs.description).toMatch(/rename|edit/i);
    expect(cloudDocs.description).toMatch(/every mention/i);
    expect(cloudDocs.description).toContain('bare filename');
  });

  // ── memory-source-server-routing change ─────────────────────────────
  //
  // `serverId` must stay in MEMORY_MCP_FORBIDDEN_ARG_NAMES so callers
  // cannot forge routing by claiming a different daemon. The daemon's
  // get_memory_sources orchestrator resolves originServerId from cache
  // or the cloud projection-owner endpoint, never from tool input.

  it('keeps serverId in the forbidden args list (cross-server routing safety)', () => {
    expect(MEMORY_MCP_FORBIDDEN_ARG_NAMES).toContain('serverId');
  });

  it('strips serverId from get_memory_sources input via pickAllowedMcpArgs', () => {
    const stripped = pickAllowedMcpArgs(
      { ref: 'proj:abc123', serverId: 'attacker-srv', userId: 'mallory' },
      ['projectionId', 'observationId', 'kind', 'ref'],
    );
    expect(stripped).toEqual({ ref: 'proj:abc123' });
    expect(stripped).not.toHaveProperty('serverId');
  });

  it('also strips serverId via the broader stripForbiddenMcpArgs helper', () => {
    const stripped = stripForbiddenMcpArgs({
      projectionId: 'p1',
      serverId: 'attacker-srv',
      sourceServerId: 'attacker-2',
    });
    expect(stripped).toEqual({ projectionId: 'p1' });
  });

  it('attaches full machine timeout options only for long-running machine tools and fallbackCall targets', async () => {
    const {
      LONG_RUNNING_MACHINE_MCP_CALL_TIMEOUT_MS,
      mcpClientCallOptions,
    } = await import('../../shared/mcp-tool-discovery.js');
    expect(LONG_RUNNING_MACHINE_MCP_CALL_TIMEOUT_MS).toBe(3_675_000);
    expect(mcpClientCallOptions('send_message')).toBeUndefined();
    expect(mcpClientCallOptions('exec_remote')).toEqual({ timeout: 3_675_000 });
    expect(mcpClientCallOptions('computer_use_call')).toEqual({ timeout: 3_675_000 });
    expect(mcpClientCallOptions('mcp_tool_search', undefined, { fallbackCall: { name: 'computer_use_call', arguments: {} } })).toEqual({ timeout: 3_675_000 });
    expect(mcpClientCallOptions('mcp_tool_search', undefined, { query: 'ocu' })).toBeUndefined();
  });
});
    const preflight = MEMORY_MCP_TOOL_CONTRACTS[
      MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT
    ].inputSchema;
    expect(preflight).toMatchObject({
      additionalProperties: false,
      required: [...SUPERVISION_INTEGRATION_PREFLIGHT_REQUIRED_FIELDS],
    });
    expect(preflight.properties).not.toHaveProperty('commitSha');
    expect(preflight.properties).not.toHaveProperty('pushResult');
    expect(MEMORY_MCP_TOOL_CONTRACTS[
      MEMORY_MCP_TOOL_NAMES.SUPERVISION_INTEGRATION_PREFLIGHT
    ].description).toContain('before Git side effects');
