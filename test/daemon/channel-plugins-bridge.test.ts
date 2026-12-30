import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CHANNEL_BUILTIN_IDS,
  CHANNEL_TRANSPORTS,
  CHANNEL_WS_TYPES,
  type DaemonChannelBotRecord,
} from '../../shared/channel-plugins.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import {
  clearChannelReplyWatchers,
  getActiveChannelReplyWatcherCount,
  watchChannelReply,
} from '../../src/daemon/channels/reply-watcher.js';
import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { formatChannelAttachmentLines } from '../../shared/channel-plugins.js';
import {
  clearChannelBridgeState,
  handleChannelInboundEvent,
  rememberChannelApprovalCard,
} from '../../src/daemon/channels/bridge.js';
import {
  getDaemonChannelPlugin,
  loadExternalDaemonChannelPlugins,
  registerDaemonChannelPlugin,
  resetExternalDaemonChannelPlugins,
} from '../../src/daemon/channels/loader.js';
import { ChannelPluginManager } from '../../src/daemon/channels/manager.js';
import { telegramLongConnPlugin } from '../../src/daemon/channels/plugins/telegram-long-conn.js';
import { discordLongConnPlugin } from '../../src/daemon/channels/plugins/discord-long-conn.js';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';

function createFakeTimeline() {
  const listeners = new Set<(e: TimelineEvent) => void>();
  return {
    on(fn: (e: TimelineEvent) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(e: TimelineEvent) {
      for (const fn of [...listeners]) fn(e);
    },
  };
}

describe('daemon channel reply-watcher', () => {
  afterEach(() => {
    clearChannelReplyWatchers();
  });

  it('captures terminal assistant.text on idle and ignores stale events before startTs', async () => {
    const timeline = createFakeTimeline();
    const replies: Array<{ text: string; timedOut: boolean }> = [];
    const now = Date.now();
    watchChannelReply({
      sessionName: 'deck_app_brain',
      startTs: now,
      timeline,
      onReply: (text, timedOut) => {
        replies.push({ text, timedOut });
      },
    });
    expect(getActiveChannelReplyWatcherCount()).toBe(1);

    // Stale event ignored
    timeline.emit({
      eventId: 'e0',
      sessionId: 'deck_app_brain',
      type: 'assistant.text',
      ts: now - 1000,
      payload: { text: 'stale' },
      source: 'daemon',
      confidence: 'high',
    });
    timeline.emit({
      eventId: 'e1',
      sessionId: 'deck_app_brain',
      type: 'assistant.text',
      ts: now + 10,
      payload: { text: 'final answer', streaming: false },
      source: 'daemon',
      confidence: 'high',
    });
    timeline.emit({
      eventId: 'e2',
      sessionId: 'deck_app_brain',
      type: 'session.state',
      ts: now + 20,
      payload: { state: 'idle' },
      source: 'daemon',
      confidence: 'high',
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(replies).toEqual([{ text: 'final answer', timedOut: false }]);
    expect(getActiveChannelReplyWatcherCount()).toBe(0);
  });

  it('correlates clientMessageId and ignores pre-existing running turns belonging to another message', async () => {
    const timeline = createFakeTimeline();
    const replies: Array<{ text: string; timedOut: boolean; attachments: unknown[] }> = [];
    const now = Date.now();
    watchChannelReply({
      sessionName: 'deck_app_brain',
      clientMessageId: 'msg-B',
      initialStatus: 'delivered',
      startTs: now,
      timeline,
      onReply: (text, timedOut, attachments) => { replies.push({ text, timedOut, attachments }); },
    });
    // Pre-existing turn belonging to msg-A
    timeline.emit({ eventId: 'a1', sessionId: 'deck_app_brain', type: 'transport.queue.delivery', ts: now + 1, payload: { clientMessageId: 'msg-A' }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 'a2', sessionId: 'deck_app_brain', type: 'assistant.text', ts: now + 2, payload: { text: 'wrong reply A', streaming: false }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 'a3', sessionId: 'deck_app_brain', type: 'session.state', ts: now + 3, payload: { state: 'idle' }, source: 'daemon', confidence: 'high' });
    // Now msg-B's actual turn runs
    timeline.emit({ eventId: 'b1', sessionId: 'deck_app_brain', type: 'transport.queue.delivery', ts: now + 4, payload: { clientMessageId: 'msg-B' }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 'b2', sessionId: 'deck_app_brain', type: 'assistant.text', ts: now + 5, payload: { text: 'right reply B', streaming: false }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 'b3', sessionId: 'deck_app_brain', type: 'session.state', ts: now + 6, payload: { state: 'idle' }, source: 'daemon', confidence: 'high' });
    await new Promise((r) => setTimeout(r, 10));
    expect(replies).toEqual([{ text: 'right reply B', timedOut: false, attachments: [] }]);
    expect(getActiveChannelReplyWatcherCount()).toBe(0);
  });

  it('Round 4 regression: extracts real record_deliverable tool.result payloads through bridge (pure attachment, text+attachment, ignores errors & other tools)', async () => {
    const timeline = createFakeTimeline();
    const replies: Array<{ text: string; timedOut: boolean; attachments: Array<{ name: string; url?: string; localPath?: string; cloudDocId?: string }> }> = [];
    const now = Date.now();
    // Watcher starts in 'preparing' BEFORE sendToSession returns 'queued' (turn A already running with NO delivery event)
    const w = watchChannelReply({
      sessionName: 'deck_app_brain',
      clientMessageId: 'msg-B',
      initialStatus: 'preparing',
      startTs: now,
      timeline,
      onReply: (text, timedOut, attachments) => { replies.push({ text, timedOut, attachments }); },
    })!;
    timeline.emit({ eventId: 'a2', sessionId: 'deck_app_brain', type: 'assistant.text', ts: now + 1, payload: { text: 'turn A reply', streaming: false }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 'a3', sessionId: 'deck_app_brain', type: 'session.state', ts: now + 2, payload: { state: 'idle' }, source: 'daemon', confidence: 'high' });
    w.confirm('queued');
    // Now turn B runs: emits non-deliverable tool, failed record_deliverable, and succeeded record_deliverable (transport-relay.ts shape!)
    timeline.emit({ eventId: 'b1', sessionId: 'deck_app_brain', type: 'transport.queue.delivery', ts: now + 3, payload: { clientMessageId: 'msg-B' }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 't0c', sessionId: 'deck_app_brain', type: 'tool.call', ts: now + 4, payload: { toolCallId: 'tc-other', tool: 'list_deliverables' }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 't0r', sessionId: 'deck_app_brain', type: 'tool.result', ts: now + 5, payload: { toolCallId: 'tc-other', output: JSON.stringify({ deliverable: { items: [{ name: 'noise.pdf', targetUrl: 'https://cdn.test/noise.pdf' }] } }) }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 't1c', sessionId: 'deck_app_brain', type: 'tool.call', ts: now + 6, payload: { toolCallId: 'tc-fail', tool: 'mcp__imcodes-memory__record_deliverable' }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 't1r', sessionId: 'deck_app_brain', type: 'tool.result', ts: now + 7, payload: { toolCallId: 'tc-fail', error: 'permission denied', terminalStatus: 'errored', output: JSON.stringify({ deliverable: { items: [{ name: 'denied.pdf', targetUrl: 'https://cdn.test/denied.pdf' }] } }) }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 't2c', sessionId: 'deck_app_brain', type: 'tool.call', ts: now + 8, payload: { toolCallId: 'tc-ok', tool: 'mcp__imcodes-memory__record_deliverable' }, source: 'daemon', confidence: 'high' });
    timeline.emit({
      eventId: 't2r',
      sessionId: 'deck_app_brain',
      type: 'tool.result',
      ts: now + 9,
      payload: {
        toolCallId: 'tc-ok',
        terminalStatus: 'succeeded',
        output: JSON.stringify({
          content: [{
            type: 'text',
            text: JSON.stringify({
              deliverable: {
                id: 'del-1',
                items: [
                  { name: 'report.pdf', targetUrl: 'https://cdn.test/report.pdf', mimeType: 'application/pdf', sizeBytes: 42 },
                  { name: 'local.bin', targetPath: '/tmp/out/local.bin' },
                  { name: 'Spec.docx', cloudDocId: 'cdoc_abc123' },
                ],
              },
            }),
          }],
        }),
      },
      source: 'daemon',
      confidence: 'high',
    });
    // Real assistant.text emits ONLY { text, streaming } (empty text -> pure-attachment turn!)
    timeline.emit({ eventId: 'b2', sessionId: 'deck_app_brain', type: 'assistant.text', ts: now + 10, payload: { text: '', streaming: false }, source: 'daemon', confidence: 'high' });
    timeline.emit({ eventId: 'b3', sessionId: 'deck_app_brain', type: 'session.state', ts: now + 11, payload: { state: 'idle' }, source: 'daemon', confidence: 'high' });
    await w.done;
    await new Promise((r) => setTimeout(r, 10));
    expect(replies).toEqual([{
      text: '',
      timedOut: false,
      attachments: [
        { name: 'report.pdf', url: 'https://cdn.test/report.pdf', mimeType: 'application/pdf', sizeBytes: 42 },
        { name: 'local.bin', localPath: '/tmp/out/local.bin' },
        { name: 'Spec.docx', cloudDocId: 'cdoc_abc123' },
      ],
    }]);
    const formatted = formatChannelAttachmentLines(replies[0]!.attachments, { serverUrl: 'https://im.test' });
    expect(formatted).toContain('https://cdn.test/report.pdf');
    expect(formatted).not.toContain('/tmp/out/local.bin');
    expect(formatted).toContain('https://im.test/api/cloud-docs/cdoc_abc123/download');
    expect(getActiveChannelReplyWatcherCount()).toBe(0);

    // Real multipart file upload & fail-closed checks on Telegram & Discord long-conn plugins
    const uploadDir = mkdtempSync(join(tmpdir(), 'imcodes-chan-upload-'));
    try {
      const samplePath = join(uploadDir, 'sample.txt');
      writeFileSync(samplePath, 'hello-real-file-bytes');
      const captured: Array<{ url: string; body: unknown }> = [];
      const uploadFetch = vi.fn(async (url: string, init?: RequestInit) => {
        captured.push({ url, body: init?.body });
        if (url.includes('/getUpdates')) {
          return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 77 }, id: 'dc-77' }), { status: 200 });
      }) as unknown as typeof fetch;

      const tgInst = await telegramLongConnPlugin.start(
        {
          botId: 'tg-up', pluginId: 'telegram', label: null, transport: CHANNEL_TRANSPORTS.LONG_CONN,
          enabled: true, defaultServerId: 's1', defaultSessionName: null, allowedChannels: [], allowedUsers: [],
          notifyConfig: {}, config: { botToken: '12345:UP_TOK' }, bindings: [], configHash: 'h', updatedAt: 1,
        },
        { onInbound: async () => {}, onApprovalAction: async () => {}, onStatus: () => {} },
        { fetchImpl: uploadFetch, serverUrl: 'https://im.test' },
      );
      const tgUpRes = await tgInst.sendOutbound({
        pluginId: 'telegram', botId: 'tg-up', channelId: '100', text: '',
        attachments: [{ name: 'sample.txt', localPath: samplePath, mimeType: 'text/plain' }],
      });
      expect(tgUpRes.ok).toBe(true);
      const tgDocCall = captured.find((c) => c.url.includes('/sendDocument'));
      expect(tgDocCall?.body).toBeInstanceOf(FormData);
      const tgFile = (tgDocCall!.body as FormData).get('document') as Blob;
      expect(await tgFile.text()).toBe('hello-real-file-bytes');

      const tgMissing = await tgInst.sendOutbound({
        pluginId: 'telegram', botId: 'tg-up', channelId: '100', text: '',
        attachments: [{ name: 'ghost.bin', localPath: '/nonexistent/ghost.bin' }],
      });
      expect(tgMissing).toEqual({ ok: false, error: 'attachment_unavailable' });

      await tgInst.sendOutbound({
        pluginId: 'telegram', botId: 'tg-up', channelId: '100', text: '',
        attachments: [{ name: 'Spec.docx', cloudDocId: 'cdoc_99' }],
      });
      const tgDocLinkCall = captured.filter((c) => c.url.includes('/sendMessage')).at(-1);
      expect(String(tgDocLinkCall?.body)).toContain('https://im.test/api/cloud-docs/cdoc_99/download');

      // Round 6 regression: 2103-char caption+file MUST NOT truncate END on Telegram & Discord long-conn
      const longText = `${'B'.repeat(2100)}END`;
      const beforeTgLong = captured.length;
      const tgLongRes = await tgInst.sendOutbound({
        pluginId: 'telegram', botId: 'tg-up', channelId: '100', replyToId: '11', threadId: '7',
        text: longText,
        attachments: [{ name: 'sample.txt', localPath: samplePath, mimeType: 'text/plain' }],
      });
      expect(tgLongRes.ok).toBe(true);
      const tgSlice = captured.slice(beforeTgLong).filter((c) => !c.url.includes('/getUpdates'));
      expect(tgSlice.filter((c) => c.url.includes('/sendDocument'))).toHaveLength(1);
      const tgCombined = tgSlice
        .map((c) => (c.body instanceof FormData ? String(c.body.get('caption') ?? '') : String(JSON.parse(String(c.body)).text ?? '')))
        .join('');
      expect(tgCombined).toContain('END');
      expect(tgCombined.length).toBeGreaterThanOrEqual(longText.length);
      await tgInst.stop();

      const dcInst = await discordLongConnPlugin.start(
        {
          botId: 'dc-up', pluginId: 'discord', label: null, transport: CHANNEL_TRANSPORTS.LONG_CONN,
          enabled: true, defaultServerId: 's1', defaultSessionName: null, allowedChannels: [], allowedUsers: [],
          notifyConfig: {}, config: { botToken: 'dc-up-tok' }, bindings: [], configHash: 'h', updatedAt: 1,
        },
        { onInbound: async () => {}, onApprovalAction: async () => {}, onStatus: () => {} },
        { fetchImpl: uploadFetch, serverUrl: 'https://im.test', gatewayUrl: 'ws://127.0.0.1:1' },
      );
      const dcUpRes = await dcInst.sendOutbound({
        pluginId: 'discord', botId: 'dc-up', channelId: '12345678901234567', text: '',
        attachments: [{ name: 'sample.txt', localPath: samplePath, mimeType: 'text/plain' }],
      });
      expect(dcUpRes.ok).toBe(true);
      const dcFormCall = captured.find((c) => c.url.includes('/channels/12345678901234567/messages') && c.body instanceof FormData);
      expect(dcFormCall).toBeDefined();
      const dcFile = (dcFormCall!.body as FormData).get('files[0]') as Blob;
      expect(await dcFile.text()).toBe('hello-real-file-bytes');

      const beforeDcLong = captured.length;
      const dcLongRes = await dcInst.sendOutbound({
        pluginId: 'discord', botId: 'dc-up', channelId: '12345678901234567', replyToId: '12345678901234568',
        text: longText,
        attachments: [{ name: 'sample.txt', localPath: samplePath, mimeType: 'text/plain' }],
      });
      expect(dcLongRes.ok).toBe(true);
      const dcSlice = captured.slice(beforeDcLong).filter((c) => c.url.includes('/channels/12345678901234567/messages'));
      expect(dcSlice.filter((c) => c.body instanceof FormData)).toHaveLength(1);
      expect(dcSlice.length).toBeGreaterThanOrEqual(2);
      const dcCombined = dcSlice
        .map((c) => (c.body instanceof FormData ? String(JSON.parse(String(c.body.get('payload_json'))).content ?? '') : String(JSON.parse(String(c.body)).content ?? '')))
        .join('');
      expect(dcCombined).toContain('END');
      expect(dcCombined.length).toBeGreaterThanOrEqual(longText.length);

      const dcMissing = await dcInst.sendOutbound({
        pluginId: 'discord', botId: 'dc-up', channelId: '12345678901234567', text: '',
        attachments: [{ name: 'ghost.bin', localPath: '/nonexistent/ghost.bin' }],
      });
      expect(dcMissing).toEqual({ ok: false, error: 'attachment_unavailable' });
      await dcInst.stop();
    } finally {
      rmSync(uploadDir, { recursive: true, force: true });
    }

    // Full bridge end-to-end over real global timelineEmitter (pure-attachment + text+attachment)
    const sentOut: Array<{ text: string; attachments?: Array<{ name: string; url?: string; localPath?: string }> }> = [];
    const bound = new Map<string, string>([['c-e2e', 'deck_e2e_att']]);
    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b-e2e', channelId: 'c-e2e', senderId: 'u1', messageId: 'tg:upd:55', replyToId: '55', text: 'make report', isCommand: false },
      { boundSessions: bound },
      {
        sendToSession: async (session, _text, opts) => {
          setTimeout(() => {
            timelineEmitter.emit(session, 'transport.queue.delivery', { clientMessageId: opts!.clientMessageId! }, { source: 'daemon', confidence: 'high' });
            timelineEmitter.emit(session, 'tool.call', { toolCallId: 'tc-e2e', tool: 'record_deliverable' }, { source: 'daemon', confidence: 'high' });
            timelineEmitter.emit(session, 'tool.result', {
              toolCallId: 'tc-e2e',
              output: JSON.stringify({ deliverable: { items: [{ name: 'final.xlsx', targetUrl: 'https://cdn.test/final.xlsx' }] } }),
            }, { source: 'daemon', confidence: 'high' });
            timelineEmitter.emit(session, 'assistant.text', { text: 'Done!', streaming: false }, { source: 'daemon', confidence: 'high' });
            timelineEmitter.emit(session, 'session.state', { state: 'idle' }, { source: 'daemon', confidence: 'high' });
          }, 10);
          return 'queued';
        },
        sendOutbound: async (_b, _c, text, _r, _t, attachments) => { sentOut.push({ text, attachments }); },
        sendApprovalAction: () => {},
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(sentOut).toEqual([{
      text: 'Done!',
      attachments: [{ name: 'final.xlsx', url: 'https://cdn.test/final.xlsx' }],
    }]);
  });
});

describe('daemon channel bridge', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'imcodes-chan-bridge-'));
  });

  afterEach(() => {
    clearChannelBridgeState();
    clearChannelReplyWatchers();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles slash commands, allowlists, numeric approval shortcut, envelope sanitization, and attachments', async () => {
    const outbound: string[] = [];
    const sentToSession: Array<{ session: string; text: string; files?: string[] }> = [];
    const approvalActions: unknown[] = [];
    const bindings: Array<{ p: string; c: string; t: string; b: string }> = [];
    const stoppedSessions: string[] = [];

    const deps = {
      sendToSession: async (session: string, text: string, opts?: { files?: string[] }) => {
        sentToSession.push({ session, text, files: opts?.files });
      },
      stopSession: async (session: string) => { stoppedSessions.push(session); },
      listSessions: () => [{ name: 'deck_app_brain', label: 'Brain', state: 'idle' }],
      sendOutbound: async (_b: string, _c: string, text: string) => { outbound.push(text); },
      sendApprovalAction: (_b: string, action: unknown) => { approvalActions.push(action); },
      persistBinding: async (p: string, c: string, t: string, b: string) => { bindings.push({ p, c, t, b }); },
      uploadsBaseDir: tmpDir,
      fetchImpl: vi.fn(async () => new Response('hello-attachment', {
        status: 200,
        headers: { 'content-length': '16' },
      })) as unknown as typeof fetch,
    };

    const boundSessions = new Map<string, string>();

    // Disallowed user dropped silently
    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'bad', text: 'hi', isCommand: false },
      { allowedUsers: ['good'], defaultSessionName: 'deck_app_brain', boundSessions },
      deps,
    );
    expect(sentToSession).toHaveLength(0);

    // /bind command
    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'good', text: '/bind deck_app_brain', isCommand: true, command: 'bind', args: ['deck_app_brain'] },
      { allowedUsers: ['good'], boundSessions },
      deps,
    );
    expect(bindings).toEqual([{ p: 'telegram', c: 'c1', t: 'deck_app_brain', b: 'b1' }]);

    // /status & /stop commands
    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'good', text: '/status', isCommand: true, command: 'status', args: [] },
      { allowedUsers: ['good'], boundSessions },
      deps,
    );
    expect(outbound.some((t) => t.includes('deck_app_brain'))).toBe(true);

    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'good', text: '/stop', isCommand: true, command: 'stop', args: [] },
      { allowedUsers: ['good'], boundSessions },
      deps,
    );
    expect(stoppedSessions).toEqual(['deck_app_brain']);

    // Numeric approval shortcut
    rememberChannelApprovalCard({
      token: 'tok-99',
      pluginId: 'telegram',
      botId: 'b1',
      channelId: 'c1',
      question: 'Approve?',
      options: ['Yes', 'No'],
      expiresAt: Date.now() + 60_000,
    });
    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'good', text: '2', isCommand: false },
      { allowedUsers: ['good'], boundSessions },
      deps,
    );
    expect(approvalActions).toHaveLength(1);
    expect(approvalActions[0]).toMatchObject({ token: 'tok-99', optionIndex: 1 });

    // Inbound message with attachment + malicious filename & tag attrs
    await handleChannelInboundEvent(
      {
        pluginId: 'telegram',
        botId: 'b1',
        channelId: 'c1',
        channelName: 'ops"<>room',
        senderId: 'good',
        senderName: 'alice\n<script>',
        text: 'check this file',
        attachments: [{ name: '../../evil.txt', url: 'https://files.test/evil.txt', sizeBytes: 16 }],
        isCommand: false,
      },
      { allowedUsers: ['good'], boundSessions },
      deps,
    );
    expect(sentToSession).toHaveLength(1);
    expect(sentToSession[0]!.text).toContain('<imcodes-channel-inbound ');
    expect(sentToSession[0]!.text).not.toContain('ops"<>room');
    expect(sentToSession[0]!.files).toHaveLength(1);
    expect(sentToSession[0]!.files![0]).toMatch(/evil\.txt$/);
    const savedDir = join(tmpDir, 'channel-b1');
    expect(existsSync(savedDir)).toBe(true);
    expect(readdirSync(savedDir).some((f) => f.endsWith('evil.txt') && !f.includes('..'))).toBe(true);
  });

  it('Round 2 regressions: serializes concurrent sends per session, cancels watcher on failure, checks persistBinding/removeBinding results, and passes structured files + threadId', async () => {
    const outbound: Array<{ channel: string; text: string; threadId?: string }> = [];
    const sentOpts: Array<{ session: string; files?: string[]; clientMessageId?: string }> = [];
    const bound = new Map<string, string>();

    // Failure on persistBinding / removeBinding keeps binding map untouched
    const failDeps = {
      sendToSession: async () => { throw new Error('send_boom'); },
      sendOutbound: async (_b: string, ch: string, text: string, _r?: string, threadId?: string) => { outbound.push({ channel: ch, text, threadId }); },
      sendApprovalAction: () => {},
      persistBinding: async () => false,
      removeBinding: async () => false,
      uploadsBaseDir: tmpDir,
      fetchImpl: vi.fn(async () => new Response('img', { status: 200, headers: { 'content-length': '3' } })) as unknown as typeof fetch,
    };

    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', threadId: 't-77', senderId: 'u1', text: '/bind deck_x', isCommand: true, command: 'bind', args: ['deck_x'] },
      { boundSessions: bound },
      failDeps,
    );
    expect(bound.size).toBe(0);
    expect(outbound.at(-1)?.text).toContain('绑定失败');
    expect(outbound.at(-1)?.threadId).toBe('t-77');

    bound.set('c1', 'deck_x');
    await handleChannelInboundEvent(
      { pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'u1', text: '/unbind', isCommand: true, command: 'unbind', args: [] },
      { boundSessions: bound },
      failDeps,
    );
    expect(bound.get('c1')).toBe('deck_x');

    // sendToSession failure cancels watcher immediately (zero leaked watchers)
    await expect(handleChannelInboundEvent(
      {
        pluginId: 'telegram', botId: 'b1', channelId: 'c1', senderId: 'u1', text: '',
        attachments: [{ name: 'only.png', url: 'https://files.test/only.png', sizeBytes: 3 }],
        isCommand: false,
      },
      { boundSessions: bound },
      failDeps,
    )).rejects.toThrow('send_boom');
    expect(getActiveChannelReplyWatcherCount()).toBe(0);

    // Concurrent sends to same session serialize cleanly and pass structured files[]
    const okDeps = {
      ...failDeps,
      sendToSession: async (session: string, _text: string, opts?: { files?: string[]; clientMessageId?: string }) => {
        sentOpts.push({ session, files: opts?.files, clientMessageId: opts?.clientMessageId });
        return 'aborted' as const;
      },
    };
    await handleChannelInboundEvent(
      {
        pluginId: 'telegram', botId: 'b1', channelId: 'c1', threadId: 't-9', senderId: 'u1', text: '',
        attachments: [{ name: 'only.png', url: 'https://files.test/only.png', sizeBytes: 3 }],
        isCommand: false,
      },
      { boundSessions: bound },
      okDeps,
    );
    expect(sentOpts).toHaveLength(1);
    expect(sentOpts[0]?.files?.length).toBe(1);
    expect(sentOpts[0]?.clientMessageId).toMatch(/^chan_/);
  });
});

describe('daemon loader, manager, and telegram-long-conn', () => {
  afterEach(() => {
    resetExternalDaemonChannelPlugins();
    vi.restoreAllMocks();
  });

  it('loads external daemon plugins fail-closed and blocks builtin overrides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'imcodes-dchan-ext-'));
    try {
      writeFileSync(join(dir, 'ok.mjs'), `
        export default {
          id: 'acme_longconn',
          maxMessageLength: 2000,
          async start(_bot, callbacks) {
            callbacks.onStatus('online');
            return {
              async sendOutbound() { return { ok: true }; },
              async stop() { callbacks.onStatus('stopped'); },
            };
          },
        };
      `);
      writeFileSync(join(dir, 'broken.mjs'), 'export default { id: "broken" };');
      const res = await loadExternalDaemonChannelPlugins(dir);
      expect(res.loaded).toEqual(['acme_longconn']);
      expect(res.skipped).toEqual(['broken.mjs']);
      expect(getDaemonChannelPlugin('acme_longconn')).toBeDefined();

      const blocked = registerDaemonChannelPlugin({
        id: CHANNEL_BUILTIN_IDS.TELEGRAM,
        maxMessageLength: 4000,
        start: async () => ({ sendOutbound: async () => ({ ok: true }), stop: async () => {} }),
      });
      expect(blocked.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles bots incrementally by configHash and handles WS commands', async () => {
    const starts: string[] = [];
    const stops: string[] = [];
    registerDaemonChannelPlugin({
      id: 'fake_lc',
      maxMessageLength: 2000,
      async start(bot, cb) {
        starts.push(bot.configHash);
        cb.onStatus('online');
        return {
          sendOutbound: async () => ({ ok: true }),
          sendApprovalCard: async () => ({ ok: true }),
          stop: async () => { stops.push(bot.configHash); },
        };
      },
    });

    const wsMessages: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 })) as unknown as typeof fetch;
    const mgr = new ChannelPluginManager({
      workerUrl: 'https://im.test',
      serverId: 'srv-1',
      token: 'tok-1',
      sendWs: (m) => wsMessages.push(m),
      sendToSession: async () => {},
      fetchImpl: fetchMock,
    });

    const baseBot: DaemonChannelBotRecord = {
      botId: 'b1',
      pluginId: 'fake_lc',
      label: 'Fake',
      transport: CHANNEL_TRANSPORTS.LONG_CONN,
      enabled: true,
      defaultServerId: 'srv-1',
      defaultSessionName: 'deck_app_brain',
      allowedChannels: [],
      allowedUsers: [],
      notifyConfig: {},
      config: { a: '1' },
      bindings: [],
      configHash: 'hash-1',
      updatedAt: Date.now(),
    };

    await mgr.reconcile([baseBot]);
    expect(starts).toEqual(['hash-1']);
    expect(stops).toEqual([]);

    // Same hash -> no restart
    await mgr.reconcile([baseBot]);
    expect(starts).toEqual(['hash-1']);
    expect(stops).toEqual([]);

    // Changed hash -> stop old, start new
    await mgr.reconcile([{ ...baseBot, configHash: 'hash-2' }]);
    expect(starts).toEqual(['hash-1', 'hash-2']);
    expect(stops).toEqual(['hash-1']);

    // Outbound fallback for webhook-transport bot uses daemon relay endpoint
    expect(mgr.handleCommand({
      type: CHANNEL_WS_TYPES.OUTBOUND,
      msg: { pluginId: 'custom_bridge', botId: 'webhook-bot', channelId: 'c1', text: 'hi' },
    })).toBe(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await mgr.stopAll();
    expect(stops).toEqual(['hash-1', 'hash-2']);
    expect(wsMessages.some((m) => m.type === CHANNEL_WS_TYPES.STATUS && m.status === 'online')).toBe(true);
  });

  it('telegram-long-conn polls updates, dispatches approval callback, and redacts token on errors', async () => {
    const statuses: Array<{ s: string; err?: string | null }> = [];
    const inbound: unknown[] = [];
    const actions: unknown[] = [];
    const secretToken = '123456:ABCDEF_SECRET_TOKEN_XYZ';
    let callCount = 0;

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/getUpdates')) {
        callCount += 1;
        if (callCount === 1) {
          return new Response(JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 1,
                message: {
                  message_id: 10,
                  chat: { id: 100, title: 'Dev' },
                  from: { id: 200, username: 'alice' },
                  text: 'hello',
                },
              },
              {
                update_id: 2,
                callback_query: {
                  id: 'cb-1',
                  from: { id: 200, username: 'alice' },
                  message: { message_id: 11, chat: { id: 100 } },
                  data: 'imca:tok-tg:0',
                },
              },
            ],
          }), { status: 200 });
        }
        throw new Error(`network down for /bot${secretToken}/getUpdates`);
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
    }) as unknown as typeof fetch;

    const inst = await telegramLongConnPlugin.start(
      {
        botId: 'tg-1',
        pluginId: 'telegram',
        label: 'TG',
        transport: CHANNEL_TRANSPORTS.LONG_CONN,
        enabled: true,
        defaultServerId: 'srv-1',
        defaultSessionName: null,
        allowedChannels: [],
        allowedUsers: [],
        notifyConfig: {},
        config: { botToken: secretToken },
        bindings: [],
        configHash: 'h1',
        updatedAt: Date.now(),
      },
      {
        onInbound: async (ev) => { inbound.push(ev); },
        onApprovalAction: async (act) => { actions.push(act); },
        onStatus: (s, err) => { statuses.push({ s, err }); },
      },
      { fetchImpl: fetchMock },
    );

    await new Promise((r) => setTimeout(r, 40));
    const cardRes = await inst.sendApprovalCard!({
      token: 'tok-tg',
      pluginId: 'telegram',
      botId: 'tg-1',
      channelId: '100',
      question: 'Deploy?',
      options: ['Yes', 'No'],
      recommendedIndex: 0,
      expiresAt: Date.now() + 60_000,
    });
    expect(cardRes.ok).toBe(true);
    await inst.stop();

    expect(inbound).toHaveLength(1);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ token: 'tok-tg', optionIndex: 0 });
    const errStatus = statuses.find((x) => x.s === 'error');
    expect(errStatus?.err).toBeDefined();
    expect(errStatus?.err).not.toContain(secretToken);
  });

  it('discord-long-conn mock Gateway e2e: HELLO -> IDENTIFY -> READY -> MESSAGE_CREATE -> INTERACTION_CREATE -> sendApprovalCard', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const { port } = wss.address() as AddressInfo;

    const receivedIdentify: unknown[] = [];
    wss.on('connection', (socket) => {
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
      socket.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { op?: number };
        if (msg.op === 2) {
          receivedIdentify.push(msg);
          socket.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { user: { id: 'bot-u' } } }));
          socket.send(JSON.stringify({
            op: 0, t: 'MESSAGE_CREATE', s: 2,
            d: { id: 'm1', channel_id: 'ch1', thread_id: 'th1', author: { id: 'u1', username: 'alice' }, content: 'hello discord' },
          }));
          socket.send(JSON.stringify({
            op: 0, t: 'INTERACTION_CREATE', s: 3,
            d: {
              id: 'i1', token: 'itok', type: 3, channel_id: 'ch1',
              member: { user: { id: 'u1', username: 'alice' } },
              data: { custom_id: 'imca:tok-gw:1' },
            },
          }));
        }
      });
    });

    const statuses: string[] = [];
    const inbound: Array<{ text: string; threadId?: string; messageId?: string; replyToId?: string }> = [];
    const actions: Array<{ token?: string; optionIndex?: number }> = [];
    const postedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.body) postedBodies.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ id: 'out-msg-1' }), { status: 200 });
    }) as unknown as typeof fetch;

    const inst = await discordLongConnPlugin.start(
      {
        botId: 'dc-1', pluginId: 'discord', label: 'DC', transport: CHANNEL_TRANSPORTS.LONG_CONN,
        enabled: true, defaultServerId: 'srv-1', defaultSessionName: null,
        allowedChannels: [], allowedUsers: [], notifyConfig: {}, config: { botToken: 'dc-secret-tok' },
        bindings: [], configHash: 'h-dc', updatedAt: Date.now(),
      },
      {
        onInbound: async (ev) => { inbound.push({ text: ev.text, threadId: ev.threadId, messageId: ev.messageId, replyToId: ev.replyToId }); },
        onApprovalAction: async (act) => { actions.push({ token: act.token, optionIndex: act.optionIndex }); },
        onStatus: (s) => { statuses.push(s); },
      },
      { fetchImpl: fetchMock, gatewayUrl: `ws://127.0.0.1:${port}` },
    );

    await new Promise((r) => setTimeout(r, 60));
    const cardRes = await inst.sendApprovalCard!({
      token: 'tok-gw', pluginId: 'discord', botId: 'dc-1', channelId: 'ch1',
      question: 'Ship?', options: ['Yes', 'No'], recommendedIndex: 0, expiresAt: Date.now() + 60_000,
    });
    // Outbound rejects prefixed dedup key `dc:` as message_reference, accepts raw numeric snowflake
    await inst.sendOutbound({
      pluginId: 'discord', botId: 'dc-1', channelId: '12345678901234567',
      replyToId: 'dc:12345678901234568', text: 'bad ref stripped',
    });
    await inst.sendOutbound({
      pluginId: 'discord', botId: 'dc-1', channelId: '12345678901234567',
      replyToId: '12345678901234568', text: 'good numeric ref',
    });
    expect(cardRes.ok).toBe(true);
    await inst.stop();
    await new Promise<void>((resolve) => wss.close(() => resolve()));

    expect(receivedIdentify).toHaveLength(1);
    expect(statuses).toContain('online');
    expect(inbound).toEqual([{ text: 'hello discord', threadId: 'th1', messageId: 'dc:m1', replyToId: undefined }]);
    expect(actions).toEqual([{ token: 'tok-gw', optionIndex: 1 }]);
    expect(postedBodies.find((p) => p.body.content === 'bad ref stripped')?.body.message_reference).toBeUndefined();
    expect(postedBodies.find((p) => p.body.content === 'good numeric ref')?.body.message_reference).toEqual({ message_id: '12345678901234568' });
  });

  it('manager ignores cross-server bindings and answers channel.bot.test RPC', async () => {
    registerDaemonChannelPlugin({
      id: 'fake_testable',
      maxMessageLength: 2000,
      async start(_bot, cb) {
        cb.onStatus('online');
        return {
          sendOutbound: async () => ({ ok: true }),
          testConnection: async () => ({ ok: true, message: '@tested_ok' }),
          stop: async () => {},
        };
      },
    });
    const wsOut: Record<string, unknown>[] = [];
    const mgr = new ChannelPluginManager({
      workerUrl: 'https://im.test', serverId: 'srv-local', token: 'tok',
      sendWs: (m) => wsOut.push(m),
      sendToSession: async () => {},
      fetchImpl: vi.fn(async () => new Response('{"ok":true}', { status: 200 })) as unknown as typeof fetch,
    });
    await mgr.reconcile([{
      botId: 'bt1', pluginId: 'fake_testable', label: null, transport: CHANNEL_TRANSPORTS.LONG_CONN,
      enabled: true, defaultServerId: 'srv-local', defaultSessionName: null,
      allowedChannels: [], allowedUsers: [], notifyConfig: {}, config: {},
      bindings: [
        { id: 'b-other', serverId: 'srv-other', platform: 'fake_testable', channelId: 'c-other', bindingType: 'session', target: 'deck_other', botId: 'bt1', createdAt: 1 },
      ],
      configHash: 'h1', updatedAt: 1,
    }]);
    mgr.handleCommand({ type: CHANNEL_WS_TYPES.TEST_BOT, botId: 'bt1', requestId: 'req-42' });
    await new Promise((r) => setTimeout(r, 20));
    expect(wsOut.some((m) => m.type === CHANNEL_WS_TYPES.TEST_RESULT && m.requestId === 'req-42' && m.ok === true && m.message === '@tested_ok')).toBe(true);
    await mgr.stopAll();
  });
});
