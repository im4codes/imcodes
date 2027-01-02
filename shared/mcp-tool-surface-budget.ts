/**
 * Dual budget for the published MCP tools/list surface.
 *
 * Two numbers, because they answer different questions:
 *
 * - AUTHORED: the bytes we actually write and control — every tool description,
 *   schema, and enum. This is the number a reviewer can act on, and the one that
 *   must not silently drift upward.
 * - RAW: the literal tools/list payload on the wire, including framing that the
 *   MCP SDK and the JSON Schema dialect inject for us and that `registerTool`
 *   offers no supported way to suppress. It is bounded too, so protocol growth
 *   cannot hide behind the authored figure.
 *
 * The authored projection excludes ONLY the two injected shapes named below.
 * That exactness is the whole point: a projection allowed to drop arbitrary
 * fields would let real authored bytes vanish from the budget, which is exactly
 * the "make the number go down" failure this is meant to prevent. Callers get
 * the removal log back so a test can assert nothing else was ever dropped.
 */

/** Emitted per-schema by zod-to-json-schema; a dialect declaration, not content. */
export const MCP_INJECTED_SCHEMA_DIALECT = 'http://json-schema.org/draft-07/schema#';

/** Injected per-tool by the MCP SDK. `forbidden` is already the protocol default. */
export const MCP_INJECTED_EXECUTION_BLOCK = Object.freeze({ taskSupport: 'forbidden' });

// The integration preflight adds one bounded contract to the synchronized
// control-plane surface. Keep explicit headroom over the measured full catalog
// rather than silently hiding it from STATIC_FULL hosts or trimming unrelated
// safety descriptions merely to make the number go down.
//
// Measured at 42,407 authored bytes across 62 tools after adding the
// pair_task_get/pair_task_update/pair_task_check checklist tools, on top of
// the legacy supervision_task_*/supervision_integration_* retirement (those
// schemas no longer exist on the wire at all, not merely withheld from the
// active list). The ceiling moves deliberately with roughly the same ~700
// bytes of reviewable headroom as before.
// The pair-resource-claim contract brings the measured authored surface to
// 43,126 bytes; retain a small bounded review headroom. send_message's
// `command` parameter (exact-text delivery, see shared/send-command-mode.ts) is
// one 97-character description plus its boolean property: +143 bytes. The
// structured pair_create/pair_dispatch and pair lifecycle contracts add a
// bounded ~4.3 KiB of authored schema; keep that growth explicit rather than
// hiding it from the accounting projection.
// pair_create's createExecutor/createAuditor/executionSelection contract and the "sub-session means an IM.codes sub-session, never a
// provider built-in agent" terminology on pair_create and send_message add about 1 KiB of authored schema (owner request, 2026-10);
// the ceiling moves with it deliberately.
// session_close (exact sub-session soft close, see shared/session-close.ts) adds one ~0.9 KiB contract to the full catalog on top of that
// (measured 49,209 bytes together); the ceilings move by another 1,000 bytes for it, deliberately and reviewably, rather than trimming
// unrelated safety text.
// pair_create's `workspace` parameter and the owner rule "a worktree only when necessary" (see shared/task-pair-workspace.ts) add about
// 1.1 KiB of authored schema to the full catalog (measured 50,064 bytes together; owner request, 2026-10), and the on-demand
// pair_workspace_gc tool another ~0.6 KiB (raw wire payload 57,340 bytes together); neither is part of the bootstrap set, so that
// ceiling does not move.
// The session_identity_set append flag, observationId, and replacesRef lifecycle contracts add ~1 KiB of authored schema;
// the ceilings move deliberately and reviewably to accommodate them. The
// pause/resume Cron controls add 503 measured authored bytes to the full
// catalog, so retain bounded headroom above the resulting 53,503-byte surface.
// Consolidating the 6 partial Cloud Docs MCP tools into the single unified
// Adding `send_im_message` (host-collision-safe alias of `send_message`) adds
// one full `send_message` schema (~4.1 KiB authored / ~6 KiB raw with SDK
// framing on full stdio: 62,614 authored / 70,654 raw bytes measured).
// Adding the 3 on-demand port-forwarding tools (`port_forward_open`,
// `port_forward_list`, `port_forward_close` + group:port-forwarding) adds
// ~5.2 KiB authored / ~5.7 KiB raw on full stdio (76,377 raw bytes measured);
// Adding the 4 on-demand Team P2P discussion tools (`p2p_start`, `p2p_status`,
// `p2p_list`, `p2p_cancel` + group:p2p) adds ~4.0 KiB raw (80,444 raw bytes
// measured across all groups including capabilityService);
// adding the compact eager `ask_user` interactive question tool adds ~0.7 KiB
// (measured 67,559 raw / 57,619 authored bytes across the 99-tool static_full
// bootstrap catalog); keep tight reviewable headroom above the measured surface.
// Adding the 2 on-demand session control tools (`session_rename`,
// `session_create` in group:supervision) on top of the quick-collab @agent
// tools brings the 114-tool static_full catalog to 84,868 raw / 73,132
// authored bytes (87,016 raw on full stdio across all groups); adding
// `ui_tree_blocklist_get` / `ui_tree_blocklist_set` to
// `file-transfer-computer-use` brings the 116-tool static_full catalog to
// 86,260 raw / 74,236 authored bytes (88,408 raw / 76,292 authored on full
// stdio across all groups). Keep bounded reviewable headroom while leaving
// the dynamic bootstrap ceiling unchanged.
// Adding the 4 work-plans tools (`submit_work_plan`, `update_work_plan`,
// `list_work_plans`, `delete_work_plan` + discoverable `group:work-plans`)
// brings the 123-tool static_full catalog to 93,997 raw / 81,329 authored bytes
// (96,145 raw over full stdio across all groups; dynamic bootstrap 33,292 <=
// 34,000 bytes, leaving the bootstrap ceiling unchanged). Keep bounded
// reviewable headroom for the full surface.
// Adding `quick_collab_vote` (Stream 5) + `files` & attachment fields on
// `quick_collab_send` brings the 125-tool static_full catalog to 96,599 bytes
// (98,747 raw over full stdio across all groups; dynamic bootstrap 33,749 <=
// 34,000 bytes, leaving the bootstrap ceiling unchanged).
// Adding `session_pin` plus the `session_identity_set` inheritance-boundary
// parameter descriptions (`identityScope` / `all`) brings full stdio surface
// to 86,179 authored / 99,175 raw bytes (dynamic bootstrap ceiling unchanged
// at 34,000).
// Adding `record_topic` (eager) plus `list_topics` / `delete_topic`
// (`group:recent-topics`) brings the dynamic bootstrap catalog to 34,724 bytes
// and the static_full catalog to 98,795 raw / 85,615 authored bytes; keep tight
// reviewable headroom above those measured figures.
// Adding bounded `externalMcpGroups` summaries to `list_machines.outputSchema`
// (opt-in via `?includeExternalMcp=1`, compact wire schema with full runtime
// bounds enforced in `machineSummaryRuntimeSchema` / `isValidMachineExternalMcpGroups`)
// brings the full stdio surface across all groups to 101,688 raw / 88,416 authored
// bytes (static_full catalog 99,540 raw / 86,356 authored; dynamic bootstrap unchanged
// at 34,797 <= 35,000). Authored and bootstrap ceilings remain unchanged.
// Adding the 4 on-demand personal mobile assistant tools
// (`mobile_assistant_status`, `mobile_location_get`, `mobile_alarm_manage`,
// `mobile_calendar_manage` in `group:mobile-assistant`) adds ~2.96 KiB raw /
// ~2.59 KiB authored to the full surface while leaving the dynamic bootstrap
// ceiling unchanged at 35,000 (measured 34,848 <= 35,000; static_full 102,496
// raw / 88,948 authored; full stdio across all groups within 104,800 raw /
// 91,200 authored).
// Adding lazy `org_units_manage` (`group:org-units`) and `advisory_council_manage`
// (`group:advisory-council`) plus optional council fields on `quick_collab_vote`
// keeps the dynamic bootstrap ceiling unchanged at 35,000 while expanding the full
// static/stdio surface budgets cleanly above measured totals.
// Adding lazy `mobile_sms_read` to `group:mobile-assistant` brings the full stdio
// surface to 109,751 raw / 95,691 authored bytes (static_full 107,603 raw / 93,635
// authored; dynamic bootstrap 34,229 <= 35,000); bump RAW to 110,000 and AUTHORED
// to 96,000 while keeping BOOTSTRAP (35,000) unchanged.
// Adding lazy `mobile_action_trigger` (+ `category` on `mobile_sms_read`) to
// `group:mobile-assistant` brings the full stdio surface to 110,979 raw bytes
// (static_full 108,831 raw / 94,863 authored; dynamic bootstrap 34,116 <= 35,000);
// calibrate RAW to 111,300 and AUTHORED to 97,300 while keeping BOOTSTRAP (35,000)
// unchanged.
// Adding lazy `mini_apps_manage` (`group:mini-apps`, 1,414 raw bytes) brings the
// full stdio surface to 112,596 raw bytes (static_full 110,448 raw / 96,388 authored;
// dynamic bootstrap unchanged at 34,264 <= 35,000); calibrate RAW to 112,800 and
// AUTHORED to 98,700 while keeping BOOTSTRAP (35,000) unchanged.
export const MCP_TOOL_SURFACE_AUTHORED_BUDGET_BYTES = 98_700;
// Raw = authored + the MCP SDK framing across all groups.
export const MCP_TOOL_SURFACE_RAW_BUDGET_BYTES = 112_800;
/**
 * Default model-visible surface: one discovery tool plus the stable minimal
 * delegation, supervision-task, basic-memory/source-expansion, scheduling,
 * runtime-identity, exact-alias, verification-machine, interactive-question
 * (`ask_user`), deliverables, work-reports, and lightweight `record_topic`
 * bootstrap in MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE. All other schemas remain
 * explicit-on-demand.
 */
export const MCP_TOOL_SURFACE_BOOTSTRAP_BUDGET_BYTES = 35_000;

export interface McpSurfaceRemoval {
  /** Dotted path of the containing object, for diagnosis when an assert fails. */
  path: string;
  key: string;
  value: unknown;
}

export interface McpSurfaceProjection {
  authored: unknown;
  removed: McpSurfaceRemoval[];
}

function isInjectedExecutionBlock(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length !== 1 || keys[0] !== 'taskSupport') return false;
  return (value as { taskSupport?: unknown }).taskSupport === MCP_INJECTED_EXECUTION_BLOCK.taskSupport;
}

/**
 * Strip ONLY the two injected shapes, recording every removal.
 *
 * A `$schema` whose value is not the known dialect, or an `execution` block with
 * any other shape, is deliberately KEPT — an unrecognised variant is authored
 * content until proven otherwise.
 */
export function projectAuthoredMcpToolSurface(tools: unknown): McpSurfaceProjection {
  const removed: McpSurfaceRemoval[] = [];
  const walk = (node: unknown, path: string): unknown => {
    if (Array.isArray(node)) return node.map((item, index) => walk(item, `${path}[${index}]`));
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === '$schema' && value === MCP_INJECTED_SCHEMA_DIALECT) {
        removed.push({ path, key, value });
        continue;
      }
      if (key === 'execution' && isInjectedExecutionBlock(value)) {
        removed.push({ path, key, value });
        continue;
      }
      out[key] = walk(value, path ? `${path}.${key}` : key);
    }
    return out;
  };
  return { authored: walk(tools, ''), removed };
}

export function mcpToolSurfaceBytes(value: unknown): number {
  return JSON.stringify(value).length;
}
