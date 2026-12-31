import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_RUNTIME_STATUSES,
  CHANNEL_TRANSPORTS,
  type ChannelApprovalAction,
  type ChannelInboundEvent,
  type DaemonChannelBotRecord,
} from '../../shared/channel-plugins.js';
import { getDaemonChannelPlugin } from '../../src/daemon/channels/loader.js';
import {
  FEISHU_FRAME_METHOD,
  decodeFeishuFrame,
  encodeFeishuFrame,
  getFeishuHeader,
  type FeishuFrame,
} from '../../src/daemon/channels/plugins/feishu-frame-codec.js';

function makeBot(pluginId: string, config: Record<string, string>, botId = `bot-${pluginId}`): DaemonChannelBotRecord {
  return {
    botId,
    pluginId,
    label: pluginId,
    transport: CHANNEL_TRANSPORTS.LONG_CONN,
    enabled: true,
    defaultServerId: 'srv-1',
    defaultSessionName: 'deck_app_brain',
    allowedChannels: [],
    allowedUsers: [],
    notifyConfig: {},
    config,
    bindings: [],
    configHash: 'hash',
    updatedAt: Date.now(),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

async function startMockHttp(handler: (url: string, body: string, res: ServerResponse) => void) {
  const requests: Array<{ url: string; body: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '/';
      requests.push({ url, body });
      handler(url, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startMockWss() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const { port } = wss.address() as AddressInfo;
  const sockets: WebSocket[] = [];
  wss.on('connection', (sock) => {
    sockets.push(sock);
  });
  return {
    wss,
    url: `ws://127.0.0.1:${port}`,
    sockets,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.terminate();
      wss.close(() => resolve());
    }),
  };
}

describe('Core 4 daemon long_conn plugins (real local ws + http mock servers)', () => {
  it('feishu-frame-codec round-trips pbbp2.Frame with varint, headers, and payload', () => {
    const raw = encodeFeishuFrame({
      seqId: 123456789n,
      logId: 987654321n,
      service: 42,
      method: FEISHU_FRAME_METHOD.DATA,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'msg-1' },
      ],
      payloadEncoding: 'pb',
      payloadType: 'json',
      payload: Buffer.from('{"hello":"world"}', 'utf8'),
    });
    const decoded = decodeFeishuFrame(raw);
    expect(decoded.seqId).toBe(123456789n);
    expect(decoded.logId).toBe(987654321n);
    expect(decoded.service).toBe(42);
    expect(decoded.method).toBe(FEISHU_FRAME_METHOD.DATA);
    expect(getFeishuHeader(decoded, 'type')).toBe('event');
    expect(getFeishuHeader(decoded, 'message_id')).toBe('msg-1');
    expect(decoded.payloadEncoding).toBe('pb');
    expect(decoded.payload?.toString('utf8')).toBe('{"hello":"world"}');
  });

  it('feishu long_conn: endpoint handshake, ping->pong, inbound + ACK(biz_rt), self-ignore, card.action.trigger -> 已拍板, token refresh, reconnect, stop', async () => {
    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.FEISHU);
    expect(plugin).toBeDefined();

    const wsMock = await startMockWss();
    let tokenCalls = 0;
    let sendCalls = 0;
    const httpMock = await startMockHttp((url, _body, res) => {
      if (url.includes('/callback/ws/endpoint')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { URL: wsMock.url, ClientConfig: { PingInterval: 60 } } }));
        return;
      }
      if (url.includes('/tenant_access_token/internal')) {
        tokenCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: `fs_ws_tok_${tokenCalls}`, expire: 7200 }));
        return;
      }
      if (url.includes('/im/v1/messages')) {
        sendCalls += 1;
        if (sendCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 99991663, msg: 'expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_${sendCalls}` } }));
        return;
      }
      res.writeHead(404).end();
    });

    const statuses: string[] = [];
    const inbounds: ChannelInboundEvent[] = [];
    const actions: ChannelApprovalAction[] = [];
    const receivedFrames: FeishuFrame[] = [];

    wsMock.wss.on('connection', (sock) => {
      sock.on('message', (data) => {
        receivedFrames.push(decodeFeishuFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
      });
    });

    try {
      const inst = await plugin!.start(
        makeBot(CHANNEL_BUILTIN_IDS.FEISHU, {
          appId: 'cli_ws',
          appSecret: 'sec_ws_secret',
          apiBaseUrl: httpMock.baseUrl,
        }, 'bot-fs-ws-1'),
        {
          onInbound: async (ev) => { inbounds.push(ev); },
          onApprovalAction: async (act) => { actions.push(act); },
          onStatus: (s) => { statuses.push(s); },
        },
      );

      await waitFor(() => statuses.includes(CHANNEL_RUNTIME_STATUSES.ONLINE) && wsMock.sockets.length === 1);
      const sock = wsMock.sockets[0]!;

      // Server ping -> client pong
      sock.send(encodeFeishuFrame({
        seqId: 1n, logId: 1n, service: 1, method: FEISHU_FRAME_METHOD.CONTROL, headers: [{ key: 'type', value: 'ping' }],
      }));
      await waitFor(() => receivedFrames.some((f) => f.method === FEISHU_FRAME_METHOD.CONTROL && getFeishuHeader(f, 'type') === 'pong'));

      // App/bot self-message is ACKed but ignored by onInbound
      sock.send(encodeFeishuFrame({
        seqId: 2n, logId: 2n, service: 1, method: FEISHU_FRAME_METHOD.DATA, headers: [{ key: 'type', value: 'event' }],
        payload: Buffer.from(JSON.stringify({
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_type: 'app', sender_id: { open_id: 'ou_self' } },
            message: { chat_id: 'oc_1', message_id: 'om_self', message_type: 'text', content: JSON.stringify({ text: 'self' }) },
          },
        })),
      }));

      // User message triggers onInbound + ACK with biz_rt
      sock.send(encodeFeishuFrame({
        seqId: 3n, logId: 3n, service: 1, method: FEISHU_FRAME_METHOD.DATA, headers: [{ key: 'type', value: 'event' }],
        payload: Buffer.from(JSON.stringify({
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_u1' } },
            message: { chat_id: 'oc_1', message_id: 'om_u1', message_type: 'text', content: JSON.stringify({ text: '@_user_1 /help' }) },
          },
        })),
      }));
      await waitFor(() => inbounds.length === 1 && receivedFrames.some((f) => f.seqId === 3n && getFeishuHeader(f, 'biz_rt') !== undefined));
      expect(inbounds[0]).toMatchObject({ pluginId: 'feishu', senderId: 'ou_u1', isCommand: true, command: 'help' });

      // Interactive card click triggers onApprovalAction + neutral receipt ACK (NOT prematurely 已拍板!)
      sock.send(encodeFeishuFrame({
        seqId: 4n, logId: 4n, service: 1, method: FEISHU_FRAME_METHOD.DATA, headers: [{ key: 'type', value: 'card' }],
        payload: Buffer.from(JSON.stringify({
          header: { event_type: 'card.action.trigger' },
          event: {
            operator: { operator_id: { open_id: 'ou_u1' } },
            context: { open_chat_id: 'oc_1', open_message_id: 'om_card' },
            action: { value: { imcodesApprovalToken: 'fs_tok_9', optionIndex: 1 } },
          },
        })),
      }));
      await waitFor(() => actions.length === 1 && receivedFrames.some((f) => f.seqId === 4n));
      expect(actions[0]).toMatchObject({ token: 'fs_tok_9', optionIndex: 1, senderId: 'ou_u1' });
      const cardAck = JSON.parse(receivedFrames.find((f) => f.seqId === 4n)!.payload!.toString('utf8')) as { data: string };
      const cardAckText = Buffer.from(cardAck.data, 'base64').toString('utf8');
      expect(cardAckText).toContain('处理中');
      expect(cardAckText).not.toContain('已拍板');

      // Outbound auto-refreshes token once on 99991663
      const outRes = await inst.sendOutbound({ pluginId: 'feishu', botId: 'bot-fs-ws-1', channelId: 'oc_1', text: 'reply' });
      expect(outRes.ok).toBe(true);
      expect(tokenCalls).toBe(2);

      // Unexpected close triggers reconnect
      sock.close();
      await waitFor(() => wsMock.sockets.length >= 2, 3000);

      await inst.stop();
      expect(statuses.at(-1)).toBe(CHANNEL_RUNTIME_STATUSES.STOPPED);
    } finally {
      await wsMock.close();
      await httpMock.close();
    }
  });

  it('dingtalk long_conn: Stream handshake, SYSTEM/ping echo, bot message + sessionWebhook reply, card callback, self-ignore, reconnect, stop', async () => {
    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.DINGTALK);
    expect(plugin).toBeDefined();

    const wsMock = await startMockWss();
    const receivedFrames: Array<Record<string, unknown>> = [];
    wsMock.wss.on('connection', (sock) => {
      sock.on('message', (data) => receivedFrames.push(JSON.parse(String(data)) as Record<string, unknown>));
    });

    let capturedStreamCard: Record<string, unknown> | null = null;
    let tokCalls = 0;
    let uploadCalls = 0;
    let uploadFailMode: 'once' | 'always' | 'none' = 'once';
    let hookFailChunk2 = false;
    const hookTexts: string[] = [];
    const openApiTexts: string[] = [];
    const httpMock = await startMockHttp((url, body, res) => {
      if (url.includes('/v1.0/gateway/connections/open')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ endpoint: wsMock.url, ticket: 'dt-ticket-1' }));
        return;
      }
      if (url.includes('/v1.0/oauth2/accessToken')) {
        tokCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accessToken: `dt_stream_tok_${tokCalls}`, expireIn: 7200 }));
        return;
      }
      if (url.includes('/v1.0/robot/messageFiles/download')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ downloadUrl: 'https://files.dingtalk.test/stream-doc.pdf' }));
        return;
      }
      if (url.includes('/media/upload')) {
        uploadCalls += 1;
        if (uploadFailMode === 'always' || (uploadFailMode === 'once' && uploadCalls === 1)) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errcode: 40014, errmsg: 'invalid token' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errcode: 0, media_id: 'dt_stream_med' }));
        return;
      }
      if (url.includes('/v1.0/robot/oToMessages/batchSend') || url.includes('/v1.0/robot/groupMessages/send')) {
        const parsed = JSON.parse(body) as { msgKey?: string; msgParam?: string };
        if (parsed.msgKey === 'sampleMarkdown' && parsed.msgParam) {
          openApiTexts.push(String(JSON.parse(parsed.msgParam).text ?? ''));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ processQueryKey: 'dt_msg_ok' }));
        return;
      }
      if (url.includes('/v1.0/card/instances/createAndDeliver')) {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (parsed.cardTemplateId !== 'tpl_stream_123') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'InvalidTemplateId' }));
          return;
        }
        capturedStreamCard = parsed;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ processQueryKey: 'dt_card_ok' }));
        return;
      }
      if (url.includes('/session-hook')) {
        const payload = JSON.parse(body) as { text?: { content?: string }; markdown?: { text?: string } };
        hookTexts.push(payload.text?.content ?? payload.markdown?.text ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (hookFailChunk2 && hookTexts.length === 2) {
          res.end(JSON.stringify({ errcode: 310000, errmsg: 'rate_limit' }));
          return;
        }
        res.end(JSON.stringify({ errcode: 0 }));
        return;
      }
      res.writeHead(404).end();
    });

    const statuses: string[] = [];
    const inbounds: ChannelInboundEvent[] = [];
    const actions: ChannelApprovalAction[] = [];

    try {
      const inst = await plugin!.start(
        makeBot(CHANNEL_BUILTIN_IDS.DINGTALK, {
          clientId: 'dt_cli',
          clientSecret: 'dt_sec',
          cardTemplateId: 'tpl_stream_123',
          apiBaseUrl: httpMock.baseUrl,
        }, 'bot-dt-ws-1'),
        {
          onInbound: async (ev) => { inbounds.push(ev); },
          onApprovalAction: async (act) => { actions.push(act); },
          onStatus: (s) => { statuses.push(s); },
        },
      );

      await waitFor(() => statuses.includes(CHANNEL_RUNTIME_STATUSES.ONLINE) && wsMock.sockets.length === 1);
      const sock = wsMock.sockets[0]!;

      // SYSTEM/ping echo
      sock.send(JSON.stringify({ type: 'SYSTEM', headers: { topic: 'ping', messageId: 'p-1' }, data: '{"opaque":"1"}' }));
      await waitFor(() => receivedFrames.some((f) => (f.headers as { messageId?: string })?.messageId === 'p-1'));

      // Self-message ignored
      sock.send(JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'm-bot' },
        data: JSON.stringify({ senderType: 'bot', conversationId: 'cid1', senderId: 'bot', text: { content: 'ignore' } }),
      }));

      // User message with sessionWebhook
      sock.send(JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'm-1' },
        data: JSON.stringify({
          conversationId: 'cid1',
          senderStaffId: 'u_dt',
          senderNick: 'Alice',
          msgId: 'dt1',
          sessionWebhook: `${httpMock.baseUrl}/session-hook`,
          text: { content: 'hello ding' },
        }),
      }));
      await waitFor(() => inbounds.length === 1);
      expect(inbounds[0]).toMatchObject({ pluginId: 'dingtalk', channelId: 'cid1', senderId: 'u_dt', text: 'hello ding' });

      // Outbound uses cached sessionWebhook
      const sendRes = await inst.sendOutbound({ pluginId: 'dingtalk', botId: 'bot-dt-ws-1', channelId: 'cid1', text: 'pong ding' });
      expect(sendRes.ok).toBe(true);
      expect(httpMock.requests.some((r) => r.url.includes('/session-hook'))).toBe(true);

      // P0 #2: Inbound downloadCode-only attachment message (no text)
      sock.send(JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'm-file' },
        data: JSON.stringify({
          conversationId: 'cid_dm',
          conversationType: '1',
          senderStaffId: 'u_dt',
          msgId: 'dt_f1',
          msgtype: 'file',
          content: { downloadCode: 'dlc_stream', fileName: 'stream-doc.pdf' },
        }),
      }));
      await waitFor(() => inbounds.length === 2);
      expect(inbounds[1]?.attachments).toEqual([{ name: 'stream-doc.pdf', url: 'https://files.dingtalk.test/stream-doc.pdf' }]);

      // P0 #2 (Round 2): Pure attachment upload hits 40014 once -> refreshes token once, rebuilds multipart, succeeds
      const tokBeforeUp = tokCalls;
      const upOnly = await inst.sendOutbound({
        pluginId: 'dingtalk', botId: 'bot-dt-ws-1', channelId: 'cid_dm', text: '',
        attachments: [{ name: 'out.txt', contentBase64: Buffer.from('stream-bytes').toString('base64'), mimeType: 'text/plain' }],
      });
      expect(upOnly.ok).toBe(true);
      expect(uploadCalls).toBe(2);
      expect(tokCalls).toBe(tokBeforeUp + 1);
      expect(httpMock.requests.some((r) => r.url.includes('/v1.0/robot/oToMessages/batchSend'))).toBe(true);

      // Consecutive 40014 stops after 2 attempts
      uploadFailMode = 'always';
      uploadCalls = 0;
      const upFail = await inst.sendOutbound({
        pluginId: 'dingtalk', botId: 'bot-dt-ws-1', channelId: 'cid_dm', text: '',
        attachments: [{ name: 'out2.txt', contentBase64: Buffer.from('stream-bytes').toString('base64'), mimeType: 'text/plain' }],
      });
      expect(upFail).toEqual({ ok: false, error: 'dingtalk_media_upload_failed' });
      expect(uploadCalls).toBe(2);
      uploadFailMode = 'none';

      // P0 #3 (Round 2): 3-chunk sessionWebhook where chunk 2 returns HTTP 200 errcode 310000 -> fallback sends chunk 2 & 3 ONLY
      hookTexts.length = 0;
      openApiTexts.length = 0;
      hookFailChunk2 = true;
      const s1 = 'a'.repeat(3900);
      const s2 = 'b'.repeat(3900);
      const s3 = 'c'.repeat(100);
      const partialRes = await inst.sendOutbound({
        pluginId: 'dingtalk', botId: 'bot-dt-ws-1', channelId: 'cid1', text: `${s1}\n${s2}\n${s3}`,
      });
      expect(partialRes.ok).toBe(true);
      expect(hookTexts).toEqual([s1, s2]);
      expect(openApiTexts).toEqual([s2, s3]);
      hookFailChunk2 = false;

      // P0 #3 + #4: sendApprovalCard emits per-option params; feed captured button back and verify neutral ACK (NOT approved!)
      const cardRes = await inst.sendApprovalCard!({
        token: 'dt_rt_stream', pluginId: 'dingtalk', botId: 'bot-dt-ws-1', channelId: 'cid1',
        question: 'Proceed?', options: ['Yes', 'No'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
      });
      expect(cardRes.ok).toBe(true);
      expect(capturedStreamCard).not.toBeNull();
      const dtBtns = JSON.parse((capturedStreamCard!.cardData as { cardParamMap: { buttons: string } }).cardParamMap.buttons) as Array<{
        params: { imcodesApprovalToken: string; optionIndex: number };
      }>;
      sock.send(JSON.stringify({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/card/instances/callback', messageId: 'c-1' },
        data: JSON.stringify({
          outTrackId: capturedStreamCard!.outTrackId,
          spaceId: 'cid1',
          userId: 'u_dt',
          cardPrivateData: { params: dtBtns[1]!.params },
        }),
      }));
      await waitFor(() => actions.length === 1 && receivedFrames.some((f) => (f.headers as { messageId?: string })?.messageId === 'c-1'));
      expect(actions[0]).toMatchObject({ token: 'dt_rt_stream', optionIndex: 1, senderId: 'u_dt' });
      const dtAckData = String(receivedFrames.find((f) => (f.headers as { messageId?: string })?.messageId === 'c-1')!.data ?? '');
      expect(dtAckData).toContain('pending');
      expect(dtAckData).not.toContain('approved');

      // Reconnect on close
      sock.close();
      await waitFor(() => wsMock.sockets.length >= 2, 3000);

      await inst.stop();
      expect(statuses.at(-1)).toBe(CHANNEL_RUNTIME_STATUSES.STOPPED);
    } finally {
      await wsMock.close();
      await httpMock.close();
    }
  });

  it('slack long_conn: Socket Mode open, hello->ONLINE, events_api/interactive/slash_commands ACK, self-ignore, disconnect reconnect, stop', async () => {
    const plugin = getDaemonChannelPlugin(CHANNEL_BUILTIN_IDS.SLACK);
    expect(plugin).toBeDefined();

    const wsMock = await startMockWss();
    const acks: Array<{ envelope_id?: string }> = [];
    wsMock.wss.on('connection', (sock) => {
      sock.on('message', (data) => acks.push(JSON.parse(String(data)) as { envelope_id?: string }));
      sock.send(JSON.stringify({ type: 'hello' }));
    });

    const httpMock = await startMockHttp((url, _body, res) => {
      if (url.includes('/apps.connections.open')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, url: wsMock.url }));
        return;
      }
      if (url.includes('/chat.postMessage')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ts: '1705.1' }));
        return;
      }
      res.writeHead(404).end();
    });

    const statuses: string[] = [];
    const inbounds: ChannelInboundEvent[] = [];
    const actions: ChannelApprovalAction[] = [];

    try {
      const inst = await plugin!.start(
        makeBot(CHANNEL_BUILTIN_IDS.SLACK, {
          appToken: 'xapp-test-123',
          botToken: 'xoxb-test-456',
          apiBaseUrl: httpMock.baseUrl,
        }, 'bot-sl-ws-1'),
        {
          onInbound: async (ev) => { inbounds.push(ev); },
          onApprovalAction: async (act) => { actions.push(act); },
          onStatus: (s) => { statuses.push(s); },
        },
      );

      await waitFor(() => statuses.includes(CHANNEL_RUNTIME_STATUSES.ONLINE) && wsMock.sockets.length === 1);
      const sock = wsMock.sockets[0]!;

      // Bot self-message ACKed but ignored
      sock.send(JSON.stringify({
        envelope_id: 'env-bot',
        type: 'events_api',
        payload: { event: { type: 'message', bot_id: 'B1', channel: 'C1', user: 'U1', text: 'bot' } },
      }));

      // User event_api
      sock.send(JSON.stringify({
        envelope_id: 'env-1',
        type: 'events_api',
        payload: { event: { type: 'app_mention', channel: 'C1', user: 'U1', ts: '1.1', thread_ts: '1.0', text: '<@UB> run tests' } },
      }));
      await waitFor(() => inbounds.length === 1 && acks.some((a) => a.envelope_id === 'env-1'));
      expect(inbounds[0]).toMatchObject({ pluginId: 'slack', channelId: 'C1', threadId: '1.0', text: 'run tests' });

      // interactive block_actions
      sock.send(JSON.stringify({
        envelope_id: 'env-2',
        type: 'interactive',
        payload: {
          type: 'block_actions',
          channel: { id: 'C1' },
          user: { id: 'U1', username: 'eve' },
          message: { ts: '1.2', thread_ts: '1.0' },
          actions: [{ action_id: 'imcodes_approve:sl_tok_1:0' }],
        },
      }));
      await waitFor(() => actions.length === 1 && acks.some((a) => a.envelope_id === 'env-2'));
      expect(actions[0]).toMatchObject({ token: 'sl_tok_1', optionIndex: 0, senderId: 'U1' });

      // slash_commands
      sock.send(JSON.stringify({
        envelope_id: 'env-3',
        type: 'slash_commands',
        payload: { channel_id: 'C1', user_id: 'U1', command: '/status', text: 'all' },
      }));
      await waitFor(() => inbounds.length === 2 && acks.some((a) => a.envelope_id === 'env-3'));
      expect(inbounds[1]).toMatchObject({ isCommand: true, command: 'status', text: 'all' });

      // sendApprovalCard
      const cardRes = await inst.sendApprovalCard({
        token: 'sl_card_1', pluginId: 'slack', botId: 'bot-sl-ws-1', channelId: 'C1',
        question: 'Merge?', options: ['Merge', 'Wait'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
      });
      expect(cardRes.ok).toBe(true);

      // disconnect frame triggers reconnect
      sock.send(JSON.stringify({ envelope_id: 'env-disc', type: 'disconnect' }));
      await waitFor(() => wsMock.sockets.length >= 2, 3000);

      await inst.stop();
      expect(statuses.at(-1)).toBe(CHANNEL_RUNTIME_STATUSES.STOPPED);
      vi.restoreAllMocks();
    } finally {
      await wsMock.close();
      await httpMock.close();
    }
  });
});
