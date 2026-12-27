import { describe, expect, it } from 'vitest';
import { DAEMON_COMMAND_TYPES } from '../../shared/daemon-command-types.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
  EXTERNAL_MCP_MAX_ARGUMENT_BYTES,
  EXTERNAL_MCP_MAX_CATALOG_BYTES,
  EXTERNAL_MCP_MAX_SOURCES_PER_NODE,
  EXTERNAL_MCP_MAX_TOOLS_PER_NODE,
  EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_TARGET_MACHINE_ARG,
  buildHeterogeneousExternalMcpSchema,
  canonicalJsonStringify,
  mergeTargetMachineIntoInputSchema,
  providerSchemaDeclaresTargetMachineArg,
  resolveExternalMcpAccessClass,
  sortTargetMachines,
  validateExternalMcpCatalogFrame,
  validateExternalMcpInvokeFrame,
  validateExternalMcpJsonSchema,
  validateExternalMcpResultFrame,
} from '../../shared/external-mcp.js';
import { REMOTE_MCP_EXTENSION_MAX_IMAGE_BYTES } from '../../shared/mcp-extensions.js';

function makeTool(name: string, accessClass?: 'view' | 'execute') {
  return {
    name,
    description: `Tool ${name} description`,
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string' } },
      additionalProperties: false,
    },
    ...(accessClass ? { accessClass } : {}),
  };
}

describe('shared external-mcp protocol constants & validators', () => {
  it('exposes canonical WS message names', () => {
    expect(DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE).toBe('external_mcp.invoke');
    expect(DAEMON_MSG.EXTERNAL_MCP_CATALOG).toBe('external_mcp.catalog');
    expect(DAEMON_MSG.EXTERNAL_MCP_RESULT).toBe('external_mcp.result');
  });

  it('defaults omitted or unknown accessClass fail-closed to execute', () => {
    expect(resolveExternalMcpAccessClass('view')).toBe(EXTERNAL_MCP_ACCESS_CLASS.VIEW);
    expect(resolveExternalMcpAccessClass('execute')).toBe(EXTERNAL_MCP_ACCESS_CLASS.EXECUTE);
    expect(resolveExternalMcpAccessClass(undefined)).toBe(EXTERNAL_MCP_ACCESS_CLASS.EXECUTE);
    expect(resolveExternalMcpAccessClass('read')).toBe(EXTERNAL_MCP_ACCESS_CLASS.EXECUTE);
    expect(resolveExternalMcpAccessClass(null)).toBe(EXTERNAL_MCP_ACCESS_CLASS.EXECUTE);
  });

  it('validates catalog frames including empty clear frames and enforces all bounds', () => {
    const empty = validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [],
    });
    expect(empty.ok).toBe(true);

    const valid = validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [
        {
          sourceId: 'local_tools',
          group: { id: 'local_tools', summary: 'Local node tools', aliases: ['local', 'Local'] },
          tools: [makeTool('list_items', 'view'), makeTool('run_item')],
        },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      // Alias deduplication is case-insensitive
      expect(valid.value.sources[0]!.group.aliases).toEqual(['local']);
    }

    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: 2,
      sources: [],
    }).ok).toBe(false);

    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: Array.from({ length: EXTERNAL_MCP_MAX_SOURCES_PER_NODE + 1 }, (_, i) => ({
        sourceId: `src_${i}`,
        group: { id: `grp_${i}`, summary: 'Summary' },
        tools: [],
      })),
    }).ok).toBe(false);

    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [{
        sourceId: 'src_a',
        group: { id: 'grp_a', summary: 'Summary' },
        tools: Array.from({ length: EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE + 1 }, (_, i) => makeTool(`tool_${i}`)),
      }],
    }).ok).toBe(false);

    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: Array.from({ length: 3 }, (_, s) => ({
        sourceId: `src_${s}`,
        group: { id: `grp_${s}`, summary: 'Summary' },
        tools: Array.from(
          { length: s < 2 ? EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE : 1 },
          (_, i) => makeTool(`tool_s${s}_${i}`),
        ),
      })),
    }).ok).toBe(false);
    expect(EXTERNAL_MCP_MAX_TOOLS_PER_NODE).toBe(128);

    // Duplicate tool name across different sources on one node is rejected
    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [
        { sourceId: 'src_a', group: { id: 'grp_a', summary: 'A' }, tools: [makeTool('dup_tool')] },
        { sourceId: 'src_b', group: { id: 'grp_b', summary: 'B' }, tools: [makeTool('dup_tool')] },
      ],
    }).ok).toBe(false);

    // Invalid accessClass rejected
    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [{
        sourceId: 'src_a',
        group: { id: 'grp_a', summary: 'A' },
        tools: [{ ...makeTool('bad_access'), accessClass: 'readonly' }],
      }],
    }).ok).toBe(false);

    // Oversized catalog (> 256 KiB) rejected
    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [{
        sourceId: 'src_a',
        group: { id: 'grp_a', summary: 'A' },
        tools: [{
          name: 'huge_schema',
          description: 'Huge',
          inputSchema: {
            type: 'object',
            properties: {
              blob: { type: 'string', description: 'x'.repeat(EXTERNAL_MCP_MAX_CATALOG_BYTES) },
            },
          },
        }],
      }],
    }).ok).toBe(false);
  });

  it('validates invoke frames and enforces argument byte limit and timeout bounds', () => {
    const ok = validateExternalMcpInvokeFrame({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      correlationId: 'corr-123',
      sourceId: 'local_tools',
      toolName: 'list_items',
      arguments: { filter: 'all' },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.timeoutMs).toBe(EXTERNAL_MCP_DEFAULT_TIMEOUT_MS);
    }

    expect(validateExternalMcpInvokeFrame({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      correlationId: 'corr-123',
      sourceId: 'local_tools',
      toolName: 'list_items',
      arguments: { payload: 'a'.repeat(EXTERNAL_MCP_MAX_ARGUMENT_BYTES + 10) },
    }).ok).toBe(false);

    expect(validateExternalMcpInvokeFrame({
      type: DAEMON_COMMAND_TYPES.EXTERNAL_MCP_INVOKE,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      correlationId: 'corr-123',
      sourceId: 'local_tools',
      toolName: 'list_items',
      arguments: {},
      timeoutMs: 500,
    }).ok).toBe(false);
  });

  it('validates result frames including normalized images and rejects SVG/oversized results', () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString('base64');
    const okRes = validateExternalMcpResultFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'corr-1',
      ok: true,
      durationMs: 42,
      result: {
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', data: pngBase64, mimeType: 'image/png' },
        ],
      },
    });
    expect(okRes.ok).toBe(true);

    const errRes = validateExternalMcpResultFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'corr-2',
      ok: false,
      error: 'provider_offline',
    });
    expect(errRes.ok).toBe(true);

    expect(validateExternalMcpResultFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'corr-3',
      ok: true,
      result: {
        content: [{ type: 'image', data: pngBase64, mimeType: 'image/svg+xml' }],
      },
    }).ok).toBe(false);

    const huge = Buffer.alloc(Math.min(REMOTE_MCP_EXTENSION_MAX_IMAGE_BYTES, 4 * 1024 * 1024), 1).toString('base64');
    expect(validateExternalMcpResultFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_RESULT,
      correlationId: 'corr-4',
      ok: true,
      result: {
        content: [{ type: 'image', data: huge, mimeType: 'image/png' }],
      },
    }).ok).toBe(false);
  });

  it('merges targetMachines deterministically and preserves provider-declared machine schema', () => {
    const sorted = sortTargetMachines([
      { serverId: 'srv-2', nodeId: 'node-b', sourceId: 'src-1' },
      { serverId: 'srv-1', nodeId: 'node-a', sourceId: 'src-1' },
    ]);
    expect(sorted.map((t) => t.serverId)).toEqual(['srv-1', 'srv-2']);

    const baseSchema = {
      type: 'object',
      properties: { item: { type: 'string' } },
      additionalProperties: false,
    };
    expect(providerSchemaDeclaresTargetMachineArg(baseSchema)).toBe(false);
    const merged = mergeTargetMachineIntoInputSchema(baseSchema, sorted);
    expect((merged.properties as Record<string, unknown>)[EXTERNAL_MCP_TARGET_MACHINE_ARG]).toBeDefined();
    expect(merged.additionalProperties).toBe(false);
    expect((baseSchema.properties as Record<string, unknown>)[EXTERNAL_MCP_TARGET_MACHINE_ARG]).toBeUndefined();

    const customSchema = {
      type: 'object',
      properties: { machine: { type: 'string', description: 'Provider field' } },
    };
    expect(providerSchemaDeclaresTargetMachineArg(customSchema)).toBe(true);
    expect(mergeTargetMachineIntoInputSchema(customSchema, sorted)).toBe(customSchema);
  });

  it('rejects uncompilable JSON Schemas (invalid nested type, non-array required, bad regex, external $ref) and keeps valid schemas', () => {
    // Counterexamples caught in Round 1 audit
    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [{
        sourceId: 'src_a',
        group: { id: 'grp_a', summary: 'A' },
        tools: [{
          name: 'bad_type_tool',
          description: 'Invalid nested type',
          inputSchema: { type: 'object', properties: { x: { type: 'strng' } } },
        }],
      }],
    }).ok).toBe(false);

    expect(validateExternalMcpCatalogFrame({
      type: DAEMON_MSG.EXTERNAL_MCP_CATALOG,
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sources: [{
        sourceId: 'src_a',
        group: { id: 'grp_a', summary: 'A' },
        tools: [{
          name: 'bad_req_tool',
          description: 'Non-array required',
          inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: 'x' },
        }],
      }],
    }).ok).toBe(false);

    expect(validateExternalMcpJsonSchema({ type: 'object', properties: { s: { type: 'string', pattern: '[unclosed' } } }).ok).toBe(false);
    expect(validateExternalMcpJsonSchema({ type: 'object', properties: { r: { $ref: 'https://evil.example/schema.json' } } }).ok).toBe(false);
    expect(validateExternalMcpJsonSchema({ type: 'object', properties: { r: { $ref: '#/definitions/missing' } } }).ok).toBe(false);
    expect(validateExternalMcpJsonSchema({ type: 'object', properties: { r: { $ref: '#/$defs/missing' } } }).ok).toBe(false);
    expect(validateExternalMcpJsonSchema({ type: 'object', oneOf: [] }).ok).toBe(false);
    expect(validateExternalMcpJsonSchema({ type: 'object', properties: { x: { type: ['string', 'null'] } }, required: ['x'] }).ok).toBe(true);
    expect(validateExternalMcpJsonSchema({
      type: 'object',
      $defs: { item: { type: 'string' } },
      properties: { items: { type: 'array', items: { $ref: '#/$defs/item' } } },
    }).ok).toBe(true);
    expect(validateExternalMcpJsonSchema({
      type: 'object',
      definitions: { value: { type: 'string' } },
      properties: { x: { $ref: '#/definitions/value' } },
    }).ok).toBe(true);
  });

  it('produces key-order-invariant canonical JSON, deterministic heterogeneous oneOf schemas, and rewrites branch-local $ref pointers', () => {
    expect(canonicalJsonStringify({ b: 2, a: { d: 4, c: 3 } }))
      .toBe(canonicalJsonStringify({ a: { c: 3, d: 4 }, b: 2 }));

    const tA = {
      serverId: 'srv-a',
      nodeId: 'node-a',
      sourceId: 'src-1',
      inputSchema: {
        type: 'object',
        definitions: { value: { type: 'string' } },
        properties: { x: { $ref: '#/definitions/value' } },
        required: ['x'],
        additionalProperties: false,
      },
    };
    const tB = {
      serverId: 'srv-b',
      nodeId: 'node-b',
      sourceId: 'src-1',
      inputSchema: {
        type: 'object',
        $defs: { value: { type: 'number' } },
        properties: { x: { $ref: '#/$defs/value' } },
        required: ['x'],
        additionalProperties: false,
      },
    };
    const mergedAB = buildHeterogeneousExternalMcpSchema([tA, tB]);
    const mergedBA = buildHeterogeneousExternalMcpSchema([tB, tA]);
    expect(canonicalJsonStringify(mergedAB)).toBe(canonicalJsonStringify(mergedBA));
    const oneOf = mergedAB.oneOf as Array<{ properties: { x: { $ref: string } } }>;
    expect(oneOf[0]!.properties.x.$ref).toBe('#/oneOf/0/definitions/value');
    expect(oneOf[1]!.properties.x.$ref).toBe('#/oneOf/1/$defs/value');
  });
});
