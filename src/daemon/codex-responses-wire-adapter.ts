import { randomUUID } from 'node:crypto';

export interface NamespacedToolTarget {
  namespace: string;
  name: string;
}

export interface DiscoveredToolTarget {
  namespace?: string;
  name: string;
}

export interface ResponsesAdapterContext {
  adapterToolName: string;
  hoistedTools: Map<string, Record<string, unknown>>;
  namespacedToolsByWireName: Map<string, NamespacedToolTarget>;
  discoveredTargetsByWireName: Map<string, DiscoveredToolTarget>;
  wireNameByNamespacedKey: Map<string, string>;
  wireNameByIdentityKey: Map<string, string>;
  latestRawToolsByIdentityKey?: Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>;
}

interface CachedChainState {
  hoistedTools: Map<string, Record<string, unknown>>;
  namespacedToolsByWireName: Map<string, NamespacedToolTarget>;
  discoveredTargetsByWireName: Map<string, DiscoveredToolTarget>;
  wireNameByNamespacedKey: Map<string, string>;
  wireNameByIdentityKey: Map<string, string>;
  latestRawToolsByIdentityKey: Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>;
}

const DEFAULT_ADAPTER_TOOL_NAME = 'imcodes_tool_search';
const DEFAULT_MAX_CACHED_CHAINS = 256;

const DEFAULT_TOOL_SEARCH_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Search query for deferred tools.' },
    limit: { type: 'number', description: 'Maximum number of tools to return. Defaults to 8.' },
  },
  required: ['query'],
  additionalProperties: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function namespacedMapKey(namespace: string, name: string): string {
  return `${namespace}\0${name}`;
}

function identityKeyForTarget(target: DiscoveredToolTarget): string {
  return target.namespace
    ? `ns:${target.namespace}\0${target.name}`
    : `flat:${target.name}`;
}

/**
 * Bounded per-route cache of discovered tools keyed by upstream `response.id`
 * so `previous_response_id` continuations keep hoisted tools and target
 * mappings even when prior `tool_search_output` items are not replayed.
 */
export class CodexResponsesWireState {
  private readonly maxEntries: number;
  private readonly byResponseId = new Map<string, CachedChainState>();

  constructor(maxEntries = DEFAULT_MAX_CACHED_CHAINS) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  getChain(responseId: string | undefined): CachedChainState | undefined {
    if (!responseId) return undefined;
    const hit = this.byResponseId.get(responseId);
    if (!hit) return undefined;
    // Refresh LRU order.
    this.byResponseId.delete(responseId);
    this.byResponseId.set(responseId, hit);
    return hit;
  }

  recordChain(
    responseId: string | undefined,
    context: ResponsesAdapterContext | null,
    latestRawToolsByIdentityKey?: Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>,
  ): void {
    if (!responseId || !context) return;
    if (context.hoistedTools.size === 0 && context.discoveredTargetsByWireName.size === 0) return;
    const snapshot: CachedChainState = {
      hoistedTools: new Map(context.hoistedTools),
      namespacedToolsByWireName: new Map(context.namespacedToolsByWireName),
      discoveredTargetsByWireName: new Map(context.discoveredTargetsByWireName),
      wireNameByNamespacedKey: new Map(context.wireNameByNamespacedKey),
      wireNameByIdentityKey: new Map(context.wireNameByIdentityKey),
      latestRawToolsByIdentityKey: new Map(
        latestRawToolsByIdentityKey ?? context.latestRawToolsByIdentityKey ?? [],
      ),
    };
    this.byResponseId.delete(responseId);
    this.byResponseId.set(responseId, snapshot);
    if (this.byResponseId.size > this.maxEntries) {
      const oldestKey = this.byResponseId.keys().next().value;
      if (oldestKey !== undefined) this.byResponseId.delete(oldestKey);
    }
  }
}

function collectStaticToolNames(tools: unknown[]): Set<string> {
  const used = new Set<string>();
  for (const tool of tools) {
    if (!isRecord(tool) || tool.type === 'tool_search') continue;
    if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
      if (typeof tool.name === 'string' && tool.name.trim()) used.add(tool.name.trim());
      for (const inner of tool.tools) {
        if (isRecord(inner) && typeof inner.name === 'string' && inner.name.trim()) {
          used.add(inner.name.trim());
        }
      }
      continue;
    }
    if (typeof tool.name === 'string' && tool.name.trim()) {
      used.add(tool.name.trim());
    }
  }
  return used;
}

function pickAdapterToolName(usedNames: Set<string>): string {
  if (!usedNames.has(DEFAULT_ADAPTER_TOOL_NAME)) return DEFAULT_ADAPTER_TOOL_NAME;
  const fallback = `${DEFAULT_ADAPTER_TOOL_NAME}_adapter`;
  if (!usedNames.has(fallback)) return fallback;
  let suffix = 2;
  while (usedNames.has(`${fallback}_${suffix}`)) {
    suffix += 1;
  }
  return `${fallback}_${suffix}`;
}

function buildStandardFunctionTool(
  raw: Record<string, unknown>,
  wireName: string,
): Record<string, unknown> {
  const fn: Record<string, unknown> = {
    type: 'function',
    name: wireName,
  };
  if (typeof raw.description === 'string') fn.description = raw.description;
  if (typeof raw.strict === 'boolean') fn.strict = raw.strict;
  fn.parameters = isRecord(raw.parameters)
    ? raw.parameters
    : { type: 'object', properties: {} };
  return fn;
}

function allocateUniqueWireName(
  desiredBase: string,
  occupiedNames: Set<string>,
): string {
  let candidate = desiredBase;
  let suffix = 2;
  while (occupiedNames.has(candidate)) {
    candidate = `${desiredBase}__${suffix}`;
    suffix += 1;
  }
  occupiedNames.add(candidate);
  return candidate;
}

function collectDiscoveredEntriesFromItem(
  rawDiscovered: unknown[],
): Array<{ target: DiscoveredToolTarget; raw: Record<string, unknown> }> {
  const collected: Array<{ target: DiscoveredToolTarget; raw: Record<string, unknown> }> = [];
  for (const entry of rawDiscovered) {
    if (!isRecord(entry)) continue;
    if (entry.type === 'namespace' && typeof entry.name === 'string' && Array.isArray(entry.tools)) {
      const namespace = entry.name.trim();
      if (!namespace) continue;
      for (const inner of entry.tools) {
        if (!isRecord(inner) || typeof inner.name !== 'string' || !inner.name.trim()) continue;
        collected.push({
          target: { namespace, name: inner.name.trim() },
          raw: inner,
        });
      }
      continue;
    }
    if (typeof entry.name === 'string' && entry.name.trim()) {
      collected.push({
        target: { name: entry.name.trim() },
        raw: entry,
      });
    }
  }
  return collected;
}

/**
 * Safely parse JSON arguments string emitted by upstream `function_call` into
 * the object form Codex expects on `tool_search_call.arguments`.
 */
export function parseToolSearchArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fall back to empty query/object so malformed weak-model output never hangs the stream.
  }
  return { query: trimmed };
}

function parseStrictToolSearchArguments(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Do not fabricate a query string on incomplete/failed partial JSON.
  }
  return {};
}

type OutboundAdapterResult = {
  modified: boolean;
  body: unknown;
  adapterContext: ResponsesAdapterContext | null;
  latestRawToolsByIdentityKey?: Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>;
};

/**
 * Translate a Codex `/v1/responses` outbound request into standard OpenAI Responses
 * API schema by replacing `type: "tool_search"` with a standard function tool,
 * hoisting `tool_search_output.tools[]` into top-level `req.tools[]`, and
 * rewriting `tool_search_call` / `tool_search_output` / namespaced `function_call`
 * items in `req.input[]`.
 *
 * Returns `{ modified: false, body, adapterContext: null }` for requests with
 * no `tool_search` surface or cached chain so non-search requests pass through losslessly.
 */
export function adaptOutboundResponsesRequest(
  body: unknown,
  wireState?: CodexResponsesWireState,
): OutboundAdapterResult {
  if (!isRecord(body)) {
    return { modified: false, body, adapterContext: null };
  }

  const rawTools = Array.isArray(body.tools) ? body.tools : [];
  const rawInput = Array.isArray(body.input) ? body.input : [];
  const previousResponseId = typeof body.previous_response_id === 'string'
    ? body.previous_response_id.trim() || undefined
    : undefined;
  const cachedChain = wireState?.getChain(previousResponseId);

  const hasToolSearchTool = rawTools.some((t) => isRecord(t) && t.type === 'tool_search');
  const hasToolSearchInput = rawInput.some(
    (item) => isRecord(item) && (item.type === 'tool_search_call' || item.type === 'tool_search_output'),
  );

  if (!hasToolSearchTool && !hasToolSearchInput && !cachedChain) {
    return { modified: false, body, adapterContext: null };
  }

  const staticReservedNames = collectStaticToolNames(rawTools);

  // Pass 1: Collect canonical latest definitions from any previous_response_id chain
  // plus all `tool_search_output` items in chronological order. Latest discovery wins
  // for the exact same canonical identity, while distinct identities never overwrite
  // static built-in tools or each other.
  const latestByIdentityKey = new Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>();
  if (cachedChain) {
    for (const [identityKey, cachedEntry] of cachedChain.latestRawToolsByIdentityKey.entries()) {
      latestByIdentityKey.set(identityKey, cachedEntry);
    }
    if (cachedChain.latestRawToolsByIdentityKey.size === 0) {
      // Fallback if chain was constructed without latestRawToolsByIdentityKey.
      for (const [wireName, target] of cachedChain.discoveredTargetsByWireName.entries()) {
        const hoisted = cachedChain.hoistedTools.get(wireName);
        if (hoisted) {
          latestByIdentityKey.set(identityKeyForTarget(target), { target, raw: hoisted });
        }
      }
    }
  }

  const discoveredIdentityKeysByInputIndex = new Map<number, string[]>();
  for (let i = 0; i < rawInput.length; i += 1) {
    const item = rawInput[i];
    if (!isRecord(item) || item.type !== 'tool_search_output') continue;
    const rawDiscovered = Array.isArray(item.tools) ? item.tools : [];
    const collected = collectDiscoveredEntriesFromItem(rawDiscovered);
    const keysForItem: string[] = [];
    for (const entry of collected) {
      const identityKey = identityKeyForTarget(entry.target);
      latestByIdentityKey.set(identityKey, entry);
      if (!keysForItem.includes(identityKey)) {
        keysForItem.push(identityKey);
      }
    }
    discoveredIdentityKeysByInputIndex.set(i, keysForItem);
  }

  // Pass 2: Allocate collision-free wire names:
  // 1) Reserve all static non-search top-level tool names so built-ins are never overwritten.
  // 2) Preserve cached chain wire names when they don't collide with static reserved names.
  // 3) Allocate new flat tools first (so exact flat names win over `${namespace}__${name}` regardless of discovery order).
  // 4) Allocate new namespaced tools last with `__2` / `__3` disambiguation on any collision.
  const occupiedNames = new Set<string>(staticReservedNames);
  const wireNameByIdentityKey = new Map<string, string>();

  if (cachedChain) {
    for (const [identityKey, pinnedWireName] of cachedChain.wireNameByIdentityKey.entries()) {
      if (!latestByIdentityKey.has(identityKey)) continue;
      if (occupiedNames.has(pinnedWireName)) continue;
      occupiedNames.add(pinnedWireName);
      wireNameByIdentityKey.set(identityKey, pinnedWireName);
    }
  }

  const newFlatEntries: Array<[string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }]> = [];
  const newNamespacedEntries: Array<[string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }]> = [];
  for (const [identityKey, entry] of latestByIdentityKey.entries()) {
    if (wireNameByIdentityKey.has(identityKey)) continue;
    if (entry.target.namespace) {
      newNamespacedEntries.push([identityKey, entry]);
    } else {
      newFlatEntries.push([identityKey, entry]);
    }
  }

  for (const [identityKey, entry] of newFlatEntries) {
    const wireName = allocateUniqueWireName(entry.target.name, occupiedNames);
    wireNameByIdentityKey.set(identityKey, wireName);
  }
  for (const [identityKey, entry] of newNamespacedEntries) {
    const desired = `${entry.target.namespace}__${entry.target.name}`;
    const wireName = allocateUniqueWireName(desired, occupiedNames);
    wireNameByIdentityKey.set(identityKey, wireName);
  }

  const hoistedTools = new Map<string, Record<string, unknown>>();
  const namespacedToolsByWireName = new Map<string, NamespacedToolTarget>();
  const discoveredTargetsByWireName = new Map<string, DiscoveredToolTarget>();
  const wireNameByNamespacedKey = new Map<string, string>();

  for (const [identityKey, entry] of latestByIdentityKey.entries()) {
    const wireName = wireNameByIdentityKey.get(identityKey)!;
    hoistedTools.set(wireName, buildStandardFunctionTool(entry.raw, wireName));
    discoveredTargetsByWireName.set(wireName, entry.target);
    if (entry.target.namespace) {
      namespacedToolsByWireName.set(wireName, {
        namespace: entry.target.namespace,
        name: entry.target.name,
      });
      wireNameByNamespacedKey.set(
        namespacedMapKey(entry.target.namespace, entry.target.name),
        wireName,
      );
    }
  }

  const adapterToolName = pickAdapterToolName(occupiedNames);

  // Rewrite top-level req.tools[].
  const outTools: unknown[] = [];
  let emittedAdapterTool = false;
  for (const tool of rawTools) {
    if (isRecord(tool) && tool.type === 'tool_search') {
      if (emittedAdapterTool) continue;
      emittedAdapterTool = true;
      outTools.push({
        type: 'function',
        name: adapterToolName,
        description: typeof tool.description === 'string' && tool.description.trim()
          ? tool.description
          : 'Search deferred tools by query.',
        strict: false,
        parameters: isRecord(tool.parameters) ? tool.parameters : DEFAULT_TOOL_SEARCH_PARAMETERS,
      });
      continue;
    }
    outTools.push(tool);
  }

  // Append hoisted tools without ever overwriting static built-in tools.
  for (const hoistedTool of hoistedTools.values()) {
    outTools.push(hoistedTool);
  }

  // Rewrite req.input[].
  const outInput = rawInput.map((item, idx) => {
    if (!isRecord(item)) return item;
    if (item.type === 'tool_search_call') {
      const callId = typeof item.call_id === 'string' && item.call_id.trim()
        ? item.call_id
        : (typeof item.id === 'string' && item.id.trim() ? item.id : `call_${randomUUID()}`);
      return {
        type: 'function_call',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        ...(typeof item.status === 'string' ? { status: item.status } : {}),
        call_id: callId,
        name: adapterToolName,
        arguments: typeof item.arguments === 'string'
          ? item.arguments
          : JSON.stringify(isRecord(item.arguments) ? item.arguments : {}),
      };
    }
    if (item.type === 'tool_search_output') {
      const identityKeys = discoveredIdentityKeysByInputIndex.get(idx) ?? [];
      const enabledTools = identityKeys
        .map((key) => wireNameByIdentityKey.get(key))
        .filter((name): name is string => typeof name === 'string');
      return {
        type: 'function_call_output',
        ...(typeof item.id === 'string' ? { id: item.id } : {}),
        call_id: item.call_id,
        output: JSON.stringify({
          status: typeof item.status === 'string' ? item.status : 'completed',
          enabled_tools: enabledTools,
        }),
      };
    }
    if (item.type === 'function_call' && typeof item.namespace === 'string' && item.namespace.trim()) {
      const namespace = item.namespace.trim();
      const fnName = typeof item.name === 'string' ? item.name.trim() : '';
      const mappedWireName = fnName
        ? (wireNameByNamespacedKey.get(namespacedMapKey(namespace, fnName)) ?? `${namespace}__${fnName}`)
        : undefined;
      const { namespace: _ns, ...rest } = item;
      return {
        ...rest,
        ...(mappedWireName ? { name: mappedWireName } : {}),
      };
    }
    if (item.type === 'function_call' && typeof item.name === 'string' && item.name.trim()) {
      const fnName = item.name.trim();
      const mappedFlatWireName = wireNameByIdentityKey.get(`flat:${fnName}`);
      if (mappedFlatWireName && mappedFlatWireName !== fnName && !staticReservedNames.has(fnName)) {
        return {
          ...item,
          name: mappedFlatWireName,
        };
      }
    }
    return item;
  });

  const nextBody: Record<string, unknown> = {
    ...body,
    ...(Array.isArray(body.tools) || outTools.length > 0 ? { tools: outTools } : {}),
    ...(Array.isArray(body.input) ? { input: outInput } : {}),
  };

  return {
    modified: true,
    body: nextBody,
    latestRawToolsByIdentityKey: latestByIdentityKey,
    adapterContext: {
      adapterToolName,
      hoistedTools,
      namespacedToolsByWireName,
      discoveredTargetsByWireName,
      wireNameByNamespacedKey,
      wireNameByIdentityKey,
      latestRawToolsByIdentityKey: latestByIdentityKey,
    },
  };
}

function resolveDefaultOutputItemStatus(responseStatus: unknown): string {
  if (typeof responseStatus === 'string') {
    const trimmed = responseStatus.trim();
    if (trimmed === 'incomplete' || trimmed === 'failed' || trimmed === 'cancelled' || trimmed === 'in_progress') {
      return trimmed;
    }
  }
  return 'completed';
}

function translateInboundOutputItem(
  item: unknown,
  context: ResponsesAdapterContext,
  defaultStatus = 'completed',
): unknown {
  if (!isRecord(item) || item.type !== 'function_call') return item;
  const itemName = typeof item.name === 'string' ? item.name : '';
  const itemStatus = typeof item.status === 'string' && item.status.trim()
    ? item.status.trim()
    : defaultStatus;
  if (itemName === context.adapterToolName) {
    const id = typeof item.id === 'string' && item.id.trim()
      ? item.id
      : (typeof item.call_id === 'string' && item.call_id.trim() ? item.call_id : `ts_${randomUUID()}`);
    const callId = typeof item.call_id === 'string' && item.call_id.trim()
      ? item.call_id
      : id;
    return {
      id,
      type: 'tool_search_call',
      status: itemStatus,
      call_id: callId,
      execution: 'client',
      arguments: itemStatus === 'completed'
        ? parseToolSearchArguments(item.arguments)
        : parseStrictToolSearchArguments(item.arguments),
    };
  }
  const target = context.discoveredTargetsByWireName.get(itemName);
  if (target) {
    if (target.namespace) {
      return {
        ...item,
        namespace: target.namespace,
        name: target.name,
      };
    }
    if (target.name !== itemName) {
      return {
        ...item,
        name: target.name,
      };
    }
  }
  return item;
}

/**
 * Translate a non-streaming `/v1/responses` JSON payload returned by upstream
 * back into Codex's `tool_search_call` / namespaced `function_call` representation.
 */
export function adaptInboundResponsesJson(
  body: unknown,
  context: ResponsesAdapterContext,
  wireState?: CodexResponsesWireState,
  latestRawToolsByIdentityKey?: Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>,
): unknown {
  if (!isRecord(body)) return body;
  const defaultStatus = resolveDefaultOutputItemStatus(body.status);
  if (typeof body.id === 'string' && body.id.trim() && body.status !== 'failed') {
    wireState?.recordChain(body.id.trim(), context, latestRawToolsByIdentityKey);
  }
  if (!Array.isArray(body.output)) return body;
  return {
    ...body,
    output: body.output.map((item) => translateInboundOutputItem(item, context, defaultStatus)),
  };
}

interface PendingAdapterCall {
  pendingKey: string;
  itemId?: string;
  callId?: string;
  outputIndex?: number;
  addedItem: Record<string, unknown>;
  addedSequenceNumber?: unknown;
  argBuffer: string;
  argsDone: boolean;
}

/**
 * Stateful streaming SSE translator that passes non-adapter events through
 * immediately while converting `imcodes_tool_search` `function_call` events
 * to `tool_search_call` events and restoring `namespace` + `name` (or disambiguated
 * flat `name`) on hoisted tool calls.
 */
export function createInboundSseTranslator(
  context: ResponsesAdapterContext,
  wireState?: CodexResponsesWireState,
  latestRawToolsByIdentityKey?: Map<string, { target: DiscoveredToolTarget; raw: Record<string, unknown> }>,
): {
  push: (chunk: Uint8Array) => string[];
  flush: () => string[];
} {
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let eventLines: string[] = [];

  const pendingAdapterCalls = new Map<string, PendingAdapterCall>();
  const pendingKeyByOutputIndex = new Map<number, string>();
  const discoveredCallsByItemId = new Map<string, DiscoveredToolTarget>();
  const discoveredCallsByOutputIndex = new Map<number, DiscoveredToolTarget>();

  const formatSseEvent = (payload: Record<string, unknown>): string => {
    const type = typeof payload.type === 'string' ? payload.type : undefined;
    return type
      ? `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`
      : `data: ${JSON.stringify(payload)}\n\n`;
  };

  const resolvePendingAdapterCall = (
    itemId: unknown,
    outputIndex: unknown,
  ): PendingAdapterCall | undefined => {
    if (typeof itemId === 'string' && itemId && pendingAdapterCalls.has(itemId)) {
      return pendingAdapterCalls.get(itemId);
    }
    if (typeof outputIndex === 'number') {
      const mapped = pendingKeyByOutputIndex.get(outputIndex);
      if (mapped) return pendingAdapterCalls.get(mapped);
    }
    return undefined;
  };

  const resolveDiscoveredTarget = (
    itemId: unknown,
    outputIndex: unknown,
    name: unknown,
  ): DiscoveredToolTarget | undefined => {
    if (typeof itemId === 'string' && itemId && discoveredCallsByItemId.has(itemId)) {
      return discoveredCallsByItemId.get(itemId);
    }
    if (typeof outputIndex === 'number' && discoveredCallsByOutputIndex.has(outputIndex)) {
      return discoveredCallsByOutputIndex.get(outputIndex);
    }
    if (typeof name === 'string' && name) {
      return context.discoveredTargetsByWireName.get(name);
    }
    return undefined;
  };

  const matchTerminalOutputItem = (
    pending: PendingAdapterCall,
    outputItems: unknown[],
  ): Record<string, unknown> | undefined => {
    for (let i = 0; i < outputItems.length; i += 1) {
      const entry = outputItems[i];
      if (!isRecord(entry) || entry.type !== 'function_call') continue;
      if (pending.itemId && entry.id === pending.itemId) return entry;
      if (pending.callId && entry.call_id === pending.callId) return entry;
    }
    if (typeof pending.outputIndex === 'number') {
      const byIndex = outputItems[pending.outputIndex];
      if (isRecord(byIndex) && byIndex.type === 'function_call' && byIndex.name === context.adapterToolName) {
        return byIndex;
      }
    }
    return undefined;
  };

  const emitPendingAdapterCall = (
    pending: PendingAdapterCall,
    doneItem?: Record<string, unknown>,
    doneSequenceNumber?: unknown,
    forcedStatus?: string,
  ): string[] => {
    pendingAdapterCalls.delete(pending.pendingKey);
    if (typeof pending.outputIndex === 'number') {
      pendingKeyByOutputIndex.delete(pending.outputIndex);
    }
    const baseItem = doneItem ?? pending.addedItem;
    const rawArgs = (doneItem && doneItem.arguments !== undefined && doneItem.arguments !== '')
      ? doneItem.arguments
      : pending.argBuffer;
    const itemStatus = forcedStatus
      ?? (typeof doneItem?.status === 'string' && doneItem.status.trim()
        ? doneItem.status.trim()
        : 'completed');
    const parsedArgs = itemStatus === 'completed'
      ? parseToolSearchArguments(rawArgs)
      : parseStrictToolSearchArguments(rawArgs);
    const id = typeof baseItem.id === 'string' && baseItem.id.trim()
      ? baseItem.id
      : (typeof baseItem.call_id === 'string' && baseItem.call_id.trim() ? baseItem.call_id : `ts_${randomUUID()}`);
    const callId = typeof baseItem.call_id === 'string' && baseItem.call_id.trim()
      ? baseItem.call_id
      : id;
    const outputIndex = typeof pending.outputIndex === 'number' ? pending.outputIndex : 0;

    const addedEvent: Record<string, unknown> = {
      type: 'response.output_item.added',
      ...(pending.addedSequenceNumber !== undefined ? { sequence_number: pending.addedSequenceNumber } : {}),
      output_index: outputIndex,
      item: {
        id,
        type: 'tool_search_call',
        status: 'in_progress',
        call_id: callId,
        execution: 'client',
        arguments: parsedArgs,
      },
    };
    const doneEvent: Record<string, unknown> = {
      type: 'response.output_item.done',
      ...(doneSequenceNumber !== undefined ? { sequence_number: doneSequenceNumber } : {}),
      output_index: outputIndex,
      item: {
        id,
        type: 'tool_search_call',
        status: itemStatus,
        call_id: callId,
        execution: 'client',
        arguments: parsedArgs,
      },
    };
    return [formatSseEvent(addedEvent), formatSseEvent(doneEvent)];
  };

  const applyDiscoveredTargetToItem = (
    item: Record<string, unknown>,
    target: DiscoveredToolTarget,
  ): Record<string, unknown> => {
    if (target.namespace) {
      return {
        ...item,
        namespace: target.namespace,
        name: target.name,
      };
    }
    return {
      ...item,
      name: target.name,
    };
  };

  const processEventLines = (lines: string[]): string[] => {
    const rawEvent = `${lines.join('\n')}\n\n`;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataLines.length === 0) return [rawEvent];
    const joinedData = dataLines.join('\n');
    if (joinedData === '[DONE]') return [rawEvent];

    let payload: unknown;
    try {
      payload = JSON.parse(joinedData);
    } catch {
      return [rawEvent];
    }
    if (!isRecord(payload) || typeof payload.type !== 'string') {
      return [rawEvent];
    }

    switch (payload.type) {
      case 'response.output_item.added': {
        const item = payload.item;
        if (!isRecord(item) || item.type !== 'function_call') return [rawEvent];
        const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : undefined;
        const itemName = typeof item.name === 'string' ? item.name : '';

        if (itemName === context.adapterToolName) {
          const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
          const callId = typeof item.call_id === 'string' && item.call_id ? item.call_id : undefined;
          const pendingKey = itemId ?? `idx:${outputIndex ?? pendingAdapterCalls.size}`;
          pendingAdapterCalls.set(pendingKey, {
            pendingKey,
            itemId,
            callId,
            outputIndex,
            addedItem: item,
            addedSequenceNumber: payload.sequence_number,
            argBuffer: typeof item.arguments === 'string' ? item.arguments : '',
            argsDone: false,
          });
          if (outputIndex !== undefined) pendingKeyByOutputIndex.set(outputIndex, pendingKey);
          return [];
        }

        const target = context.discoveredTargetsByWireName.get(itemName);
        if (target && (target.namespace || target.name !== itemName)) {
          if (typeof item.id === 'string' && item.id) discoveredCallsByItemId.set(item.id, target);
          if (outputIndex !== undefined) discoveredCallsByOutputIndex.set(outputIndex, target);
          return [formatSseEvent({
            ...payload,
            item: applyDiscoveredTargetToItem(item, target),
          })];
        }
        return [rawEvent];
      }

      case 'response.function_call_arguments.delta': {
        const pending = resolvePendingAdapterCall(payload.item_id, payload.output_index);
        if (pending) {
          if (typeof payload.delta === 'string') pending.argBuffer += payload.delta;
          return [];
        }
        return [rawEvent];
      }

      case 'response.function_call_arguments.done': {
        const pending = resolvePendingAdapterCall(payload.item_id, payload.output_index);
        if (pending) {
          if (typeof payload.arguments === 'string') pending.argBuffer = payload.arguments;
          pending.argsDone = true;
          return [];
        }
        const target = resolveDiscoveredTarget(payload.item_id, payload.output_index, payload.name);
        if (target && typeof payload.name === 'string' && (target.namespace || target.name !== payload.name)) {
          return [formatSseEvent({
            ...payload,
            name: target.name,
          })];
        }
        return [rawEvent];
      }

      case 'response.output_item.done': {
        const item = payload.item;
        if (!isRecord(item) || item.type !== 'function_call') return [rawEvent];
        const outputIndex = typeof payload.output_index === 'number' ? payload.output_index : undefined;
        const pending = resolvePendingAdapterCall(item.id, outputIndex);
        if (pending) {
          return emitPendingAdapterCall(pending, item, payload.sequence_number);
        }
        const itemName = typeof item.name === 'string' ? item.name : '';
        if (itemName === context.adapterToolName) {
          const fallbackPending: PendingAdapterCall = {
            pendingKey: `direct:${outputIndex ?? 0}`,
            itemId: typeof item.id === 'string' ? item.id : undefined,
            callId: typeof item.call_id === 'string' ? item.call_id : undefined,
            outputIndex,
            addedItem: item,
            argBuffer: typeof item.arguments === 'string' ? item.arguments : '',
            argsDone: true,
          };
          return emitPendingAdapterCall(fallbackPending, item, payload.sequence_number);
        }
        const target = resolveDiscoveredTarget(item.id, outputIndex, itemName);
        if (target && (target.namespace || target.name !== itemName)) {
          if (typeof item.id === 'string' && item.id) discoveredCallsByItemId.delete(item.id);
          if (outputIndex !== undefined) discoveredCallsByOutputIndex.delete(outputIndex);
          return [formatSseEvent({
            ...payload,
            item: applyDiscoveredTargetToItem(item, target),
          })];
        }
        return [rawEvent];
      }

      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed':
      case 'response.done': {
        const resp = isRecord(payload.response) ? payload.response : undefined;
        const fallbackOuterStatus = payload.type === 'response.incomplete'
          ? 'incomplete'
          : (payload.type === 'response.failed' ? 'failed' : 'completed');
        const outerStatus = resp && typeof resp.status === 'string' && resp.status.trim()
          ? resp.status.trim()
          : fallbackOuterStatus;
        const outputItems = resp && Array.isArray(resp.output) ? resp.output : [];

        const out: string[] = [];
        for (const pending of [...pendingAdapterCalls.values()]) {
          const matched = matchTerminalOutputItem(pending, outputItems);
          const effectiveStatus = matched && typeof matched.status === 'string' && matched.status.trim()
            ? matched.status.trim()
            : (outerStatus !== 'completed'
              ? outerStatus
              : ((matched || pending.argsDone) ? 'completed' : 'incomplete'));
          out.push(...emitPendingAdapterCall(pending, matched, undefined, effectiveStatus));
        }
        if (resp && typeof resp.id === 'string' && resp.id.trim() && outerStatus !== 'failed') {
          wireState?.recordChain(resp.id.trim(), context, latestRawToolsByIdentityKey);
        }
        if (resp && Array.isArray(resp.output)) {
          out.push(formatSseEvent({
            ...payload,
            response: {
              ...resp,
              output: resp.output.map((item) => translateInboundOutputItem(item, context, outerStatus)),
            },
          }));
          return out;
        }
        out.push(rawEvent);
        return out;
      }

      default:
        return [rawEvent];
    }
  };

  const drainLines = (out: string[]): void => {
    while (true) {
      const nlIdx = lineBuffer.indexOf('\n');
      if (nlIdx < 0) break;
      let line = lineBuffer.slice(0, nlIdx);
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (eventLines.length > 0) {
          out.push(...processEventLines(eventLines));
          eventLines = [];
        }
      } else {
        eventLines.push(line);
      }
    }
  };

  return {
    push(chunk: Uint8Array): string[] {
      const out: string[] = [];
      lineBuffer += decoder.decode(chunk, { stream: true });
      drainLines(out);
      return out;
    },
    flush(): string[] {
      const out: string[] = [];
      lineBuffer += decoder.decode();
      drainLines(out);
      if (lineBuffer.length > 0) {
        let trailing = lineBuffer;
        lineBuffer = '';
        if (trailing.endsWith('\r')) trailing = trailing.slice(0, -1);
        if (trailing !== '') eventLines.push(trailing);
      }
      if (eventLines.length > 0) {
        out.push(...processEventLines(eventLines));
        eventLines = [];
      }
      for (const pending of [...pendingAdapterCalls.values()]) {
        // Early EOF with no output_item.done and no terminal response.* event:
        // never synthesize a completed call from partial deltas.
        out.push(...emitPendingAdapterCall(pending, undefined, undefined, 'incomplete'));
      }
      return out;
    },
  };
}
