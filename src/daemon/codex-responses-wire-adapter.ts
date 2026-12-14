import { randomUUID } from 'node:crypto';

export interface NamespacedToolTarget {
  namespace: string;
  name: string;
}

export interface ResponsesAdapterContext {
  adapterToolName: string;
  hoistedTools: Map<string, Record<string, unknown>>;
  namespacedToolsByWireName: Map<string, NamespacedToolTarget>;
  wireNameByNamespacedKey: Map<string, string>;
}

interface CachedChainState {
  hoistedTools: Map<string, Record<string, unknown>>;
  namespacedToolsByWireName: Map<string, NamespacedToolTarget>;
  wireNameByNamespacedKey: Map<string, string>;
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

/**
 * Bounded per-route cache of discovered tools keyed by upstream `response.id`
 * so `previous_response_id` continuations keep hoisted tools and namespace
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

  recordChain(responseId: string | undefined, context: ResponsesAdapterContext | null): void {
    if (!responseId || !context) return;
    if (context.hoistedTools.size === 0 && context.namespacedToolsByWireName.size === 0) return;
    const snapshot: CachedChainState = {
      hoistedTools: new Map(context.hoistedTools),
      namespacedToolsByWireName: new Map(context.namespacedToolsByWireName),
      wireNameByNamespacedKey: new Map(context.wireNameByNamespacedKey),
    };
    this.byResponseId.delete(responseId);
    this.byResponseId.set(responseId, snapshot);
    if (this.byResponseId.size > this.maxEntries) {
      const oldestKey = this.byResponseId.keys().next().value;
      if (oldestKey !== undefined) this.byResponseId.delete(oldestKey);
    }
  }
}

function collectUsedToolNames(
  tools: unknown[],
  hoistedTools: Map<string, Record<string, unknown>>,
): Set<string> {
  const used = new Set<string>();
  for (const tool of tools) {
    if (!isRecord(tool)) continue;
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
  for (const name of hoistedTools.keys()) {
    used.add(name);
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

function allocateWireNameForNamespacedTool(
  namespace: string,
  innerName: string,
  nonNamespacedToolNames: Set<string>,
  namespacedToolsByWireName: Map<string, NamespacedToolTarget>,
  wireNameByNamespacedKey: Map<string, string>,
): string {
  const nsKey = namespacedMapKey(namespace, innerName);
  const existingWireName = wireNameByNamespacedKey.get(nsKey);
  if (existingWireName) return existingWireName;

  const baseCandidate = `${namespace}__${innerName}`;
  const isOccupiedByOther = (candidate: string): boolean => {
    if (nonNamespacedToolNames.has(candidate)) return true;
    const owner = namespacedToolsByWireName.get(candidate);
    return Boolean(owner && (owner.namespace !== namespace || owner.name !== innerName));
  };

  let candidate = baseCandidate;
  let suffix = 2;
  while (isOccupiedByOther(candidate)) {
    candidate = `${baseCandidate}__${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function extractDiscoveredToolsFromEntry(
  entry: unknown,
  nonNamespacedToolNames: Set<string>,
  hoistedTools: Map<string, Record<string, unknown>>,
  namespacedToolsByWireName: Map<string, NamespacedToolTarget>,
  wireNameByNamespacedKey: Map<string, string>,
): string[] {
  if (!isRecord(entry)) return [];

  if (entry.type === 'namespace' && typeof entry.name === 'string' && Array.isArray(entry.tools)) {
    const namespace = entry.name.trim();
    if (!namespace) return [];
    const discoveredNames: string[] = [];
    for (const inner of entry.tools) {
      if (!isRecord(inner) || typeof inner.name !== 'string' || !inner.name.trim()) continue;
      const innerName = inner.name.trim();
      const wireName = allocateWireNameForNamespacedTool(
        namespace,
        innerName,
        nonNamespacedToolNames,
        namespacedToolsByWireName,
        wireNameByNamespacedKey,
      );
      const normalizedFn = buildStandardFunctionTool(inner, wireName);
      hoistedTools.set(wireName, normalizedFn);
      namespacedToolsByWireName.set(wireName, { namespace, name: innerName });
      wireNameByNamespacedKey.set(namespacedMapKey(namespace, innerName), wireName);
      discoveredNames.push(wireName);
    }
    return discoveredNames;
  }

  if (typeof entry.name === 'string' && entry.name.trim()) {
    const toolName = entry.name.trim();
    const normalizedFn = buildStandardFunctionTool(entry, toolName);
    hoistedTools.set(toolName, normalizedFn);
    nonNamespacedToolNames.add(toolName);
    return [toolName];
  }

  return [];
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

/**
 * Translate a Codex `/v1/responses` outbound request into standard OpenAI Responses
 * API schema by replacing `type: "tool_search"` with a standard function tool,
 * hoisting `tool_search_output.tools[]` into top-level `req.tools[]`, and
 * rewriting `tool_search_call` / `tool_search_output` / namespaced `function_call`
 * items in `req.input[]`.
 *
 * Returns `{ modified: false, body, adapterContext: null }` for requests with
 * no `tool_search` surface so non-search requests pass through unchanged.
 */
export function adaptOutboundResponsesRequest(
  body: unknown,
  wireState?: CodexResponsesWireState,
): { modified: boolean; body: unknown; adapterContext: ResponsesAdapterContext | null } {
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
  const hasNamespacedInputCall = rawInput.some(
    (item) => isRecord(item) && item.type === 'function_call' && typeof item.namespace === 'string' && item.namespace.trim().length > 0,
  );

  if (!hasToolSearchTool && !hasToolSearchInput && !hasNamespacedInputCall && !cachedChain) {
    return { modified: false, body, adapterContext: null };
  }

  const hoistedTools = new Map<string, Record<string, unknown>>(cachedChain?.hoistedTools ?? []);
  const namespacedToolsByWireName = new Map<string, NamespacedToolTarget>(cachedChain?.namespacedToolsByWireName ?? []);
  const wireNameByNamespacedKey = new Map<string, string>(cachedChain?.wireNameByNamespacedKey ?? []);

  const nonNamespacedToolNames = new Set<string>();
  for (const t of rawTools) {
    if (!isRecord(t) || t.type === 'tool_search' || t.type === 'namespace') continue;
    if (typeof t.name === 'string' && t.name.trim()) nonNamespacedToolNames.add(t.name.trim());
  }

  // First scan input tool_search_output items so hoisted tool names are known before picking adapter name.
  const discoveredNamesByInputIndex = new Map<number, string[]>();
  for (let i = 0; i < rawInput.length; i += 1) {
    const item = rawInput[i];
    if (!isRecord(item) || item.type !== 'tool_search_output') continue;
    const rawDiscovered = Array.isArray(item.tools) ? item.tools : [];
    const discoveredForItem: string[] = [];
    for (const entry of rawDiscovered) {
      discoveredForItem.push(
        ...extractDiscoveredToolsFromEntry(
          entry,
          nonNamespacedToolNames,
          hoistedTools,
          namespacedToolsByWireName,
          wireNameByNamespacedKey,
        ),
      );
    }
    discoveredNamesByInputIndex.set(i, discoveredForItem);
  }

  const usedNames = collectUsedToolNames(rawTools, hoistedTools);
  const adapterToolName = pickAdapterToolName(usedNames);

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

  // Merge hoisted tools into outTools (deduplicating by name, latest wins, preserving existing non-hoisted tools).
  for (const [wireName, hoistedTool] of hoistedTools.entries()) {
    const existingIdx = outTools.findIndex((t) => isRecord(t) && t.type === 'function' && t.name === wireName);
    if (existingIdx >= 0) {
      outTools[existingIdx] = hoistedTool;
    } else {
      outTools.push(hoistedTool);
    }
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
      const enabledTools = discoveredNamesByInputIndex.get(idx) ?? [];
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
    adapterContext: {
      adapterToolName,
      hoistedTools,
      namespacedToolsByWireName,
      wireNameByNamespacedKey,
    },
  };
}

function translateInboundOutputItem(
  item: unknown,
  context: ResponsesAdapterContext,
): unknown {
  if (!isRecord(item) || item.type !== 'function_call') return item;
  const itemName = typeof item.name === 'string' ? item.name : '';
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
      status: typeof item.status === 'string' ? item.status : 'completed',
      call_id: callId,
      execution: 'client',
      arguments: parseToolSearchArguments(item.arguments),
    };
  }
  const nsTarget = context.namespacedToolsByWireName.get(itemName);
  if (nsTarget) {
    return {
      ...item,
      namespace: nsTarget.namespace,
      name: nsTarget.name,
    };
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
): unknown {
  if (!isRecord(body)) return body;
  if (typeof body.id === 'string' && body.id.trim()) {
    wireState?.recordChain(body.id.trim(), context);
  }
  if (!Array.isArray(body.output)) return body;
  return {
    ...body,
    output: body.output.map((item) => translateInboundOutputItem(item, context)),
  };
}

interface PendingAdapterCall {
  pendingKey: string;
  outputIndex?: number;
  addedItem: Record<string, unknown>;
  addedSequenceNumber?: unknown;
  argBuffer: string;
}

/**
 * Stateful streaming SSE translator that passes non-adapter events through
 * immediately while converting `imcodes_tool_search` `function_call` events
 * to `tool_search_call` events and restoring `namespace` + `name` on hoisted
 * namespaced tool calls.
 */
export function createInboundSseTranslator(
  context: ResponsesAdapterContext,
  wireState?: CodexResponsesWireState,
): {
  push: (chunk: Uint8Array) => string[];
  flush: () => string[];
} {
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  let eventLines: string[] = [];

  const pendingAdapterCalls = new Map<string, PendingAdapterCall>();
  const pendingKeyByOutputIndex = new Map<number, string>();
  const namespacedCallsByItemId = new Map<string, NamespacedToolTarget>();
  const namespacedCallsByOutputIndex = new Map<number, NamespacedToolTarget>();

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

  const resolveNamespacedCall = (
    itemId: unknown,
    outputIndex: unknown,
    name: unknown,
  ): NamespacedToolTarget | undefined => {
    if (typeof itemId === 'string' && itemId && namespacedCallsByItemId.has(itemId)) {
      return namespacedCallsByItemId.get(itemId);
    }
    if (typeof outputIndex === 'number' && namespacedCallsByOutputIndex.has(outputIndex)) {
      return namespacedCallsByOutputIndex.get(outputIndex);
    }
    if (typeof name === 'string' && name) {
      return context.namespacedToolsByWireName.get(name);
    }
    return undefined;
  };

  const emitPendingAdapterCall = (
    pending: PendingAdapterCall,
    doneItem?: Record<string, unknown>,
    doneSequenceNumber?: unknown,
  ): string[] => {
    pendingAdapterCalls.delete(pending.pendingKey);
    if (typeof pending.outputIndex === 'number') {
      pendingKeyByOutputIndex.delete(pending.outputIndex);
    }
    const baseItem = doneItem ?? pending.addedItem;
    const rawArgs = (doneItem && doneItem.arguments !== undefined && doneItem.arguments !== '')
      ? doneItem.arguments
      : pending.argBuffer;
    const parsedArgs = parseToolSearchArguments(rawArgs);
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
        status: 'completed',
        call_id: callId,
        execution: 'client',
        arguments: parsedArgs,
      },
    };
    return [formatSseEvent(addedEvent), formatSseEvent(doneEvent)];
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
          const pendingKey = (typeof item.id === 'string' && item.id)
            ? item.id
            : `idx:${outputIndex ?? pendingAdapterCalls.size}`;
          pendingAdapterCalls.set(pendingKey, {
            pendingKey,
            outputIndex,
            addedItem: item,
            addedSequenceNumber: payload.sequence_number,
            argBuffer: typeof item.arguments === 'string' ? item.arguments : '',
          });
          if (outputIndex !== undefined) pendingKeyByOutputIndex.set(outputIndex, pendingKey);
          return [];
        }

        const nsTarget = context.namespacedToolsByWireName.get(itemName);
        if (nsTarget) {
          if (typeof item.id === 'string' && item.id) namespacedCallsByItemId.set(item.id, nsTarget);
          if (outputIndex !== undefined) namespacedCallsByOutputIndex.set(outputIndex, nsTarget);
          return [formatSseEvent({
            ...payload,
            item: {
              ...item,
              namespace: nsTarget.namespace,
              name: nsTarget.name,
            },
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
          return [];
        }
        const nsTarget = resolveNamespacedCall(payload.item_id, payload.output_index, payload.name);
        if (nsTarget && typeof payload.name === 'string') {
          return [formatSseEvent({
            ...payload,
            name: nsTarget.name,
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
            outputIndex,
            addedItem: item,
            argBuffer: typeof item.arguments === 'string' ? item.arguments : '',
          };
          return emitPendingAdapterCall(fallbackPending, item, payload.sequence_number);
        }
        const nsTarget = resolveNamespacedCall(item.id, outputIndex, itemName);
        if (nsTarget) {
          if (typeof item.id === 'string' && item.id) namespacedCallsByItemId.delete(item.id);
          if (outputIndex !== undefined) namespacedCallsByOutputIndex.delete(outputIndex);
          return [formatSseEvent({
            ...payload,
            item: {
              ...item,
              namespace: nsTarget.namespace,
              name: nsTarget.name,
            },
          })];
        }
        return [rawEvent];
      }

      case 'response.completed':
      case 'response.incomplete':
      case 'response.done': {
        const out: string[] = [];
        for (const pending of [...pendingAdapterCalls.values()]) {
          out.push(...emitPendingAdapterCall(pending));
        }
        const resp = isRecord(payload.response) ? payload.response : undefined;
        if (resp && typeof resp.id === 'string' && resp.id.trim()) {
          wireState?.recordChain(resp.id.trim(), context);
        }
        if (resp && Array.isArray(resp.output)) {
          out.push(formatSseEvent({
            ...payload,
            response: {
              ...resp,
              output: resp.output.map((item) => translateInboundOutputItem(item, context)),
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
        out.push(...emitPendingAdapterCall(pending));
      }
      return out;
    },
  };
}
