import { describe, expect, it } from 'vitest';
import {
  CodexResponsesWireState,
  adaptInboundResponsesJson,
  adaptOutboundResponsesRequest,
  createInboundSseTranslator,
  parseToolSearchArguments,
} from '../../src/daemon/codex-responses-wire-adapter.js';

describe('codex-responses-wire-adapter', () => {
  it('passes through requests without tool_search, tool_search_call, tool_search_output, or cached chains unchanged', () => {
    const req = {
      model: 'gpt-5',
      tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }],
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    };
    const res = adaptOutboundResponsesRequest(req, new CodexResponsesWireState());
    expect(res.modified).toBe(false);
    expect(res.body).toBe(req);
    expect(res.adapterContext).toBeNull();
  });

  it('translates Turn 1 tool_search into standard function while preserving built-in tools and avoiding name collisions', () => {
    const req = {
      model: 'qwen4-35b',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } },
        { type: 'function', name: 'imcodes_tool_search', parameters: { type: 'object', properties: {} } },
        { type: 'custom', name: 'apply_patch', format: { type: 'grammar', syntax: 'lark', definition: 'x' } },
        {
          type: 'tool_search',
          execution: 'client',
          description: 'Search deferred tools',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' }, limit: { type: 'number' } },
            required: ['query'],
            additionalProperties: false,
          },
        },
        { type: 'web_search', external_web_access: true },
      ],
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    };

    const res = adaptOutboundResponsesRequest(req);
    expect(res.modified).toBe(true);
    expect(res.adapterContext?.adapterToolName).toBe('imcodes_tool_search_adapter');
    const out = res.body as { tools: Array<Record<string, unknown>> };
    expect(out.tools.some((t) => t.type === 'tool_search')).toBe(false);
    expect(out.tools.find((t) => t.name === 'exec_command')).toBeTruthy();
    expect(out.tools.find((t) => t.name === 'apply_patch')).toBeTruthy();
    expect(out.tools.find((t) => t.type === 'web_search')).toBeTruthy();
    expect(out.tools.find((t) => t.name === 'imcodes_tool_search_adapter')).toEqual({
      type: 'function',
      name: 'imcodes_tool_search_adapter',
      description: 'Search deferred tools',
      strict: false,
      parameters: req.tools[3].parameters,
    });
  });

  it('hoists both namespace-wrapped and flat discovered tools into top-level req.tools[], strips defer_loading, deduplicates, and rewrites Turn 2+ input', () => {
    const req = {
      model: 'qwen4-35b',
      tools: [
        { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } },
        { type: 'tool_search', execution: 'client', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run remote' }] },
        {
          type: 'tool_search_call',
          id: 'ts_1',
          call_id: 'call_ts_1',
          status: 'completed',
          execution: 'client',
          arguments: { query: 'exec_remote', limit: 5 },
        },
        {
          type: 'tool_search_output',
          id: 'tso_1',
          call_id: 'call_ts_1',
          status: 'completed',
          execution: 'client',
          tools: [
            {
              type: 'namespace',
              name: 'mcp__imcodes-memory',
              description: 'Tools in mcp__imcodes-memory',
              tools: [
                {
                  type: 'function',
                  name: 'exec_remote',
                  description: 'Run remote command',
                  strict: false,
                  defer_loading: true,
                  parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
                },
              ],
            },
            {
              type: 'function',
              name: 'flat_discovered_tool',
              description: 'Flat tool v1',
              defer_loading: true,
              parameters: { type: 'object', properties: {} },
            },
          ],
        },
        // Second search updates flat_discovered_tool (dedup: latest wins)
        {
          type: 'tool_search_call',
          id: 'ts_2',
          call_id: 'call_ts_2',
          status: 'completed',
          execution: 'client',
          arguments: { query: 'flat' },
        },
        {
          type: 'tool_search_output',
          id: 'tso_2',
          call_id: 'call_ts_2',
          status: 'completed',
          execution: 'client',
          tools: [
            {
              type: 'function',
              name: 'flat_discovered_tool',
              description: 'Flat tool v2',
              defer_loading: true,
              parameters: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        },
        // Turn 3 prior namespaced call in history
        {
          type: 'function_call',
          id: 'fc_prev',
          call_id: 'call_fc_prev',
          namespace: 'mcp__imcodes-memory',
          name: 'exec_remote',
          arguments: '{"cmd":"uptime"}',
        },
      ],
    };

    const res = adaptOutboundResponsesRequest(req);
    expect(res.modified).toBe(true);
    const body = res.body as { tools: Array<Record<string, unknown>>; input: Array<Record<string, unknown>> };

    expect(body.tools.map((t) => t.name)).toEqual([
      'exec_command',
      'imcodes_tool_search',
      'mcp__imcodes-memory__exec_remote',
      'flat_discovered_tool',
    ]);
    const hoistedNs = body.tools.find((t) => t.name === 'mcp__imcodes-memory__exec_remote')!;
    expect(hoistedNs).not.toHaveProperty('defer_loading');
    const hoistedFlat = body.tools.find((t) => t.name === 'flat_discovered_tool')!;
    expect(hoistedFlat.description).toBe('Flat tool v2');
    expect(hoistedFlat).not.toHaveProperty('defer_loading');

    expect(body.input[1]).toEqual({
      type: 'function_call',
      id: 'ts_1',
      status: 'completed',
      call_id: 'call_ts_1',
      name: 'imcodes_tool_search',
      arguments: '{"query":"exec_remote","limit":5}',
    });
    expect(body.input[2]).toEqual({
      type: 'function_call_output',
      id: 'tso_1',
      call_id: 'call_ts_1',
      output: JSON.stringify({
        status: 'completed',
        enabled_tools: ['mcp__imcodes-memory__exec_remote', 'flat_discovered_tool'],
      }),
    });
    expect(body.input[5]).toEqual({
      type: 'function_call',
      id: 'fc_prev',
      call_id: 'call_fc_prev',
      name: 'mcp__imcodes-memory__exec_remote',
      arguments: '{"cmd":"uptime"}',
    });
    expect(res.adapterContext?.namespacedToolsByWireName.get('mcp__imcodes-memory__exec_remote')).toEqual({
      namespace: 'mcp__imcodes-memory',
      name: 'exec_remote',
    });
  });

  it('streams SSE events across arbitrary 1-byte and multi-byte UTF-8 splits, handles parallel tool calls, and translates adapter + namespaced calls', () => {
    const wireState = new CodexResponsesWireState();
    const outReq = adaptOutboundResponsesRequest({
      tools: [{ type: 'tool_search', execution: 'client' }],
      input: [
        {
          type: 'tool_search_output',
          call_id: 'call_0',
          tools: [
            {
              type: 'namespace',
              name: 'mcp__mock',
              tools: [{ type: 'function', name: 'exec_remote', parameters: { type: 'object', properties: {} } }],
            },
          ],
        },
      ],
    }, wireState);
    const translator = createInboundSseTranslator(outReq.adapterContext!, wireState);

    const ssePayload = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_stream_1","status":"in_progress","output":[]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好🚀"}\r\n\r\n',
      // Adapter call streamed with delta chunks
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_ts","type":"function_call","status":"in_progress","call_id":"call_ts","name":"imcodes_tool_search","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_ts","output_index":0,"delta":"{\\"query\\":"}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_ts","output_index":0,"delta":"\\"中文\\"}"}\n\n',
      'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_ts","output_index":0,"name":"imcodes_tool_search","arguments":"{\\"query\\":\\"中文\\"}"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc_ts","type":"function_call","status":"completed","call_id":"call_ts","name":"imcodes_tool_search","arguments":"{\\"query\\":\\"中文\\"}"}}\n\n',
      // Parallel hoisted namespaced tool call
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_ns","type":"function_call","status":"in_progress","call_id":"call_ns","name":"mcp__mock__exec_remote","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_ns","output_index":1,"delta":"{\\"cmd\\":\\"ls\\"}"}\n\n',
      'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_ns","output_index":1,"name":"mcp__mock__exec_remote","arguments":"{\\"cmd\\":\\"ls\\"}"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_ns","type":"function_call","status":"completed","call_id":"call_ns","name":"mcp__mock__exec_remote","arguments":"{\\"cmd\\":\\"ls\\"}"}}\n\n',
      // Terminal response
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_stream_1","status":"completed","output":[{"id":"fc_ts","type":"function_call","status":"completed","call_id":"call_ts","name":"imcodes_tool_search","arguments":"{\\"query\\":\\"中文\\"}"},{"id":"fc_ns","type":"function_call","status":"completed","call_id":"call_ns","name":"mcp__mock__exec_remote","arguments":"{\\"cmd\\":\\"ls\\"}"}]}}\n\n',
    ].join('');

    const rawBytes = Buffer.from(ssePayload, 'utf8');
    const emitted: string[] = [];
    // Push 1 byte at a time to stress-test UTF-8 & SSE line boundary splitting!
    for (let i = 0; i < rawBytes.length; i += 1) {
      emitted.push(...translator.push(rawBytes.subarray(i, i + 1)));
    }
    emitted.push(...translator.flush());

    const joined = emitted.join('');
    expect(joined).toContain('你好🚀');
    expect(joined).not.toContain('"imcodes_tool_search"');
    expect(joined).not.toContain('"mcp__mock__exec_remote"');

    const parsedEvents = emitted
      .map((frame) => {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
        return dataLine ? JSON.parse(dataLine.slice(5).trim()) : null;
      })
      .filter(Boolean);

    const tsDone = parsedEvents.find((e) => e.type === 'response.output_item.done' && e.item?.type === 'tool_search_call');
    expect(tsDone.item).toEqual({
      id: 'fc_ts',
      type: 'tool_search_call',
      status: 'completed',
      call_id: 'call_ts',
      execution: 'client',
      arguments: { query: '中文' },
    });

    const nsDone = parsedEvents.find((e) => e.type === 'response.output_item.done' && e.item?.type === 'function_call');
    expect(nsDone.item).toMatchObject({
      id: 'fc_ns',
      type: 'function_call',
      namespace: 'mcp__mock',
      name: 'exec_remote',
    });

    const completed = parsedEvents.find((e) => e.type === 'response.completed');
    expect(completed.response.output).toHaveLength(2);
    expect(completed.response.output[0].type).toBe('tool_search_call');
    expect(completed.response.output[1]).toMatchObject({
      type: 'function_call',
      namespace: 'mcp__mock',
      name: 'exec_remote',
    });

    // Verify previous_response_id chain was cached for subsequent turns without replay!
    const followUp = adaptOutboundResponsesRequest({
      previous_response_id: 'resp_stream_1',
      tools: [{ type: 'tool_search', execution: 'client' }],
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] }],
    }, wireState);
    expect(followUp.modified).toBe(true);
    expect((followUp.body as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toContain(
      'mcp__mock__exec_remote',
    );
  });

  it('handles non-streaming JSON responses and malformed tool_search arguments safely', () => {
    const outReq = adaptOutboundResponsesRequest({
      tools: [{ type: 'tool_search', execution: 'client' }],
      input: [
        {
          type: 'tool_search_output',
          call_id: 'call_0',
          tools: [
            {
              type: 'namespace',
              name: 'mcp__mock',
              tools: [{ type: 'function', name: 'list_machines', parameters: { type: 'object', properties: {} } }],
            },
          ],
        },
      ],
    });
    const wireState = new CodexResponsesWireState(2);
    const jsonRes = adaptInboundResponsesJson(
      {
        id: 'resp_json_1',
        output: [
          {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            status: 'completed',
            name: 'imcodes_tool_search',
            arguments: '{malformed json',
          },
          {
            id: 'fc_2',
            type: 'function_call',
            call_id: 'call_2',
            status: 'completed',
            name: 'mcp__mock__list_machines',
            arguments: '{}',
          },
        ],
      },
      outReq.adapterContext!,
      wireState,
    ) as { output: Array<Record<string, unknown>> };

    expect(jsonRes.output[0]).toEqual({
      id: 'fc_1',
      type: 'tool_search_call',
      status: 'completed',
      call_id: 'call_1',
      execution: 'client',
      arguments: { query: '{malformed json' },
    });
    expect(jsonRes.output[1]).toMatchObject({
      type: 'function_call',
      namespace: 'mcp__mock',
      name: 'list_machines',
    });

    // LRU bound eviction check (capacity 2)
    adaptInboundResponsesJson({ id: 'resp_json_2', output: [] }, outReq.adapterContext!, wireState);
    adaptInboundResponsesJson({ id: 'resp_json_3', output: [] }, outReq.adapterContext!, wireState);
    expect(wireState.getChain('resp_json_1')).toBeUndefined();
    expect(wireState.getChain('resp_json_2')).toBeDefined();
    expect(wireState.getChain('resp_json_3')).toBeDefined();

    expect(parseToolSearchArguments({ query: 'ok' })).toEqual({ query: 'ok' });
    expect(parseToolSearchArguments('')).toEqual({});
  });

  it('passes through non-search requests losslessly even when input contains namespaced function_call', () => {
    const req = {
      model: 'gpt-5',
      tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }],
      input: [
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', namespace: 'mcp__demo', name: 'ping', arguments: '{}' },
      ],
    };
    const res = adaptOutboundResponsesRequest(req, new CodexResponsesWireState());
    expect(res.modified).toBe(false);
    expect(res.body).toBe(req);
    expect(res.adapterContext).toBeNull();
  });

  it('disambiguates colliding namespaced, flat, and static built-in tools in both discovery orders and across previous_response_id chains', () => {
    const runCollisionCheck = (discoverNamespacedFirst: boolean) => {
      const nsEntry = {
        type: 'namespace',
        name: 'mcp__demo',
        tools: [{ type: 'function', name: 'ping', description: 'ns ping', parameters: { type: 'object', properties: { n: { type: 'number' } } } }],
      };
      const flatEntry = {
        type: 'function',
        name: 'mcp__demo__ping',
        description: 'flat colliding ping',
        parameters: { type: 'object', properties: { f: { type: 'string' } } },
      };
      const builtInFlatDup = {
        type: 'function',
        name: 'exec_command',
        description: 'discovered colliding built-in',
        parameters: { type: 'object', properties: { d: { type: 'boolean' } } },
      };

      const req = {
        tools: [
          { type: 'function', name: 'exec_command', description: 'built-in exec', parameters: { type: 'object', properties: {} } },
          { type: 'tool_search', execution: 'client' },
        ],
        input: [
          {
            type: 'tool_search_output',
            call_id: 'call_1',
            tools: discoverNamespacedFirst ? [nsEntry, flatEntry, builtInFlatDup] : [flatEntry, nsEntry, builtInFlatDup],
          },
          {
            type: 'function_call',
            call_id: 'call_ns_hist',
            namespace: 'mcp__demo',
            name: 'ping',
            arguments: '{"n":1}',
          },
        ],
      };

      const res = adaptOutboundResponsesRequest(req);
      expect(res.modified).toBe(true);
      const body = res.body as { tools: Array<Record<string, unknown>>; input: Array<Record<string, unknown>> };

      // Static built-in exec_command must never be overwritten.
      const builtInTool = body.tools.find((t) => t.name === 'exec_command');
      expect(builtInTool?.description).toBe('built-in exec');

      const flatTool = body.tools.find((t) => t.name === 'mcp__demo__ping');
      expect(flatTool?.description).toBe('flat colliding ping');

      const nsWireName = res.adapterContext!.wireNameByNamespacedKey.get('mcp__demo\0ping')!;
      expect(nsWireName).not.toBe('mcp__demo__ping');
      const nsTool = body.tools.find((t) => t.name === nsWireName);
      expect(nsTool?.description).toBe('ns ping');

      const dupBuiltInWireName = res.adapterContext!.wireNameByIdentityKey.get('flat:exec_command')!;
      expect(dupBuiltInWireName).not.toBe('exec_command');
      expect(body.tools.find((t) => t.name === dupBuiltInWireName)?.description).toBe('discovered colliding built-in');

      // Historical call + enabled_tools use the exact assigned wire names.
      const tso = JSON.parse(String((body.input[0] as { output: string }).output));
      expect(new Set(tso.enabled_tools)).toEqual(new Set([nsWireName, 'mcp__demo__ping', dupBuiltInWireName]));
      expect(body.input[1]).toMatchObject({ type: 'function_call', name: nsWireName });
      expect('namespace' in body.input[1]).toBe(false);

      // Inbound response restores flat without namespace, namespaced with namespace, and colliding flat back to exec_command.
      const jsonBack = adaptInboundResponsesJson({
        id: 'resp_col_1',
        output: [
          { type: 'function_call', call_id: 'c1', name: 'mcp__demo__ping', arguments: '{"f":"ok"}' },
          { type: 'function_call', call_id: 'c2', name: nsWireName, arguments: '{"n":2}' },
          { type: 'function_call', call_id: 'c3', name: dupBuiltInWireName, arguments: '{"d":true}' },
        ],
      }, res.adapterContext!) as { output: Array<Record<string, unknown>> };
      expect(jsonBack.output[0]).toEqual({ type: 'function_call', call_id: 'c1', name: 'mcp__demo__ping', arguments: '{"f":"ok"}' });
      expect(jsonBack.output[1]).toEqual({ type: 'function_call', call_id: 'c2', namespace: 'mcp__demo', name: 'ping', arguments: '{"n":2}' });
      expect(jsonBack.output[2]).toEqual({ type: 'function_call', call_id: 'c3', name: 'exec_command', arguments: '{"d":true}' });
    };

    runCollisionCheck(true);
    runCollisionCheck(false);

    // Cross-turn previous_response_id collision: Turn 1 pins ns:mcp__demo\0ping -> mcp__demo__ping,
    // Turn 2 discovers flat mcp__demo__ping -> disambiguated wire name -> inbound restores flat name without namespace!
    const wireState = new CodexResponsesWireState();
    const turn1 = adaptOutboundResponsesRequest({
      tools: [{ type: 'tool_search', execution: 'client' }],
      input: [{
        type: 'tool_search_output',
        call_id: 'call_t1',
        tools: [{
          type: 'namespace',
          name: 'mcp__demo',
          tools: [{ type: 'function', name: 'ping', description: 'ns', parameters: { type: 'object', properties: {} } }],
        }],
      }],
    }, wireState);
    adaptInboundResponsesJson({ id: 'resp_chain_a', output: [] }, turn1.adapterContext!, wireState);

    const turn2 = adaptOutboundResponsesRequest({
      previous_response_id: 'resp_chain_a',
      tools: [{ type: 'tool_search', execution: 'client' }],
      input: [{
        type: 'tool_search_output',
        call_id: 'call_t2',
        tools: [{ type: 'function', name: 'mcp__demo__ping', description: 'flat later', parameters: { type: 'object', properties: {} } }],
      }],
    }, wireState);
    const flatLaterWire = turn2.adapterContext!.wireNameByIdentityKey.get('flat:mcp__demo__ping')!;
    expect(flatLaterWire).not.toBe('mcp__demo__ping');
    const backTurn2 = adaptInboundResponsesJson({
      id: 'resp_chain_b',
      output: [
        { type: 'function_call', call_id: 'ca', name: 'mcp__demo__ping', arguments: '{}' },
        { type: 'function_call', call_id: 'cb', name: flatLaterWire, arguments: '{}' },
      ],
    }, turn2.adapterContext!, wireState) as { output: Array<Record<string, unknown>> };
    expect(backTurn2.output[0]).toMatchObject({ namespace: 'mcp__demo', name: 'ping' });
    expect(backTurn2.output[1]).toEqual({ type: 'function_call', call_id: 'cb', name: 'mcp__demo__ping', arguments: '{}' });
  });

  it('never synthesizes completed tool_search_call on response.incomplete, response.failed, or partial-delta EOF, while finalizing terminal-only response.completed', () => {
    const outReq = adaptOutboundResponsesRequest({ tools: [{ type: 'tool_search', execution: 'client' }], input: [] });
    const parseSse = (frames: string[]) => frames
      .map((f) => {
        const data = f.split('\n').find((l) => l.startsWith('data:'));
        return data ? JSON.parse(data.slice(5).trim()) : null;
      })
      .filter(Boolean);

    // 1) response.incomplete with partial delta
    const tIncomplete = createInboundSseTranslator(outReq.adapterContext!);
    const incompleteFrames = [
      ...tIncomplete.push(Buffer.from(
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_inc","type":"function_call","status":"in_progress","call_id":"c_inc","name":"imcodes_tool_search","arguments":""}}\n\n'
        + 'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_inc","output_index":0,"delta":"{\\"query\\":\\"exec"}\n\n'
        + 'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"resp_inc","status":"incomplete","output":[{"id":"fc_inc","type":"function_call","call_id":"c_inc","name":"imcodes_tool_search","arguments":"{\\"query\\":\\"exec"}]}}\n\n',
        'utf8',
      )),
      ...tIncomplete.flush(),
    ];
    const incEvents = parseSse(incompleteFrames);
    expect(incEvents.some((e) => e.item?.status === 'completed')).toBe(false);
    const incDone = incEvents.find((e) => e.type === 'response.output_item.done');
    expect(incDone.item).toMatchObject({ type: 'tool_search_call', status: 'incomplete', arguments: {} });
    const incResp = incEvents.find((e) => e.type === 'response.incomplete');
    expect(incResp.response.output[0]).toMatchObject({ type: 'tool_search_call', status: 'incomplete', arguments: {} });

    // 2) Early EOF with partial deltas (no done/completed frame)
    const tEof = createInboundSseTranslator(outReq.adapterContext!);
    const eofFrames = [
      ...tEof.push(Buffer.from(
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_eof","type":"function_call","status":"in_progress","call_id":"c_eof","name":"imcodes_tool_search","arguments":""}}\n\n'
        + 'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_eof","output_index":0,"delta":"{\\"query\\":\\"half"}\n\n',
        'utf8',
      )),
      ...tEof.flush(),
    ];
    const eofEvents = parseSse(eofFrames);
    expect(eofEvents.some((e) => e.item?.status === 'completed')).toBe(false);
    const eofDone = eofEvents.find((e) => e.type === 'response.output_item.done');
    expect(eofDone.item).toMatchObject({ type: 'tool_search_call', status: 'incomplete', arguments: {} });

    // 3) response.failed preserves failed status and does not pollute wireState cache
    const wireState = new CodexResponsesWireState();
    const tFail = createInboundSseTranslator(outReq.adapterContext!, wireState);
    const failFrames = [
      ...tFail.push(Buffer.from(
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_fail","type":"function_call","status":"in_progress","call_id":"c_fail","name":"imcodes_tool_search","arguments":""}}\n\n'
        + 'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_fail","status":"failed","output":[{"id":"fc_fail","type":"function_call","status":"failed","call_id":"c_fail","name":"imcodes_tool_search","arguments":""}]}}\n\n',
        'utf8',
      )),
      ...tFail.flush(),
    ];
    const failEvents = parseSse(failFrames);
    expect(failEvents.some((e) => e.item?.status === 'completed')).toBe(false);
    expect(wireState.getChain('resp_fail')).toBeUndefined();

    // 4) Terminal response.completed-only payload (no prior output_item.done) uses matched output item
    const tTermOnly = createInboundSseTranslator(outReq.adapterContext!);
    const termOnlyFrames = [
      ...tTermOnly.push(Buffer.from(
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_term","type":"function_call","status":"in_progress","call_id":"c_term","name":"imcodes_tool_search","arguments":""}}\n\n'
        + 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_term","status":"completed","output":[{"id":"fc_term","type":"function_call","status":"completed","call_id":"c_term","name":"imcodes_tool_search","arguments":"{\\"query\\":\\"terminal_only\\"}"}]}}\n\n',
        'utf8',
      )),
      ...tTermOnly.flush(),
    ];
    const termEvents = parseSse(termOnlyFrames);
    const termDone = termEvents.find((e) => e.type === 'response.output_item.done');
    expect(termDone.item).toMatchObject({
      type: 'tool_search_call',
      status: 'completed',
      arguments: { query: 'terminal_only' },
    });
  });
});
