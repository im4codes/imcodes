/**
 * @vitest-environment node
 *
 * Real Chromium causal test verifying that every inline timeline card inside
 * `.chat-view:not(.chat-view-preview)` scales strictly with `--imcodes-chat-font-size`
 * and inherits `--imcodes-chat-font-family` across Web, `html.native-ios-mac`,
 * `html[data-native-platform="android"]`, and 390px mobile viewports — keeping
 * titles bold without ever exceeding normal `.chat-assistant` / `.chat-user` prose,
 * while preserving `.chat-view-preview` and external panels/dialogs.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildCollabInboundMessageText } from '../../shared/cross-server-collab.js';
import { transformCssFontSizes } from '../src/global-font-css.js';

const TEST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#0b1120;">
  <div id="root"></div>
</body>
</html>`;

function resolveChromiumExecutable(chromiumPkg: typeof import('playwright').chromium): string | null {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  const bundled = chromiumPkg.executablePath();
  if (existsSync(bundled)) return bundled;
  if (process.platform === 'darwin') {
    const systemChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (existsSync(systemChrome)) return systemChrome;
  }
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

describe('Chat inline card typography follows Aa preference in Chromium', () => {
  it('aligns task-pair, collab, ask-question, delegation, cron, quote, and todo cards <= prose size across 10px-20px and iOS/Android hosts', { timeout: 45000 }, async (ctx) => {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as typeof import('playwright');
    const executablePath = resolveChromiumExecutable(chromium);
    if (!executablePath) {
      ctx.skip();
      return;
    }

    const { build } = require('esbuild') as typeof import('esbuild');
    const here = dirname(fileURLToPath(import.meta.url));
    const webDir = resolve(here, '..');
    const sharedDir = resolve(webDir, '../shared');
    const rawCss = readFileSync(resolve(webDir, 'src/styles.css'), 'utf8');
    const css = transformCssFontSizes(rawCss);
    const zhJson = JSON.parse(readFileSync(resolve(webDir, 'src/i18n/locales/zh-CN.json'), 'utf8'));

    const collabCardPath = resolve(webDir, 'src/components/CollabMessageCard.tsx');
    const chatMarkdownPath = resolve(webDir, 'src/components/ChatMarkdown.tsx');
    const taskPairCardPath = resolve(webDir, 'src/components/TaskPairEventChip.tsx');
    const delegationCardPath = resolve(webDir, 'src/components/DelegationProtocolCard.tsx');
    const collabParserPath = resolve(sharedDir, 'cross-server-collab-markers.ts');

    const richMarkdownSample = [
      '# Heading 1',
      '',
      '## Heading 2',
      '',
      '### Heading 3',
      '',
      '**跨机协作正文** 与行内代码 `code_token_here` 测试。',
      '',
      '| 列 A | 列 B |',
      '| --- | --- |',
      '| 值 1 | 值 2 |',
    ].join('\n');

    const inboundText = buildCollabInboundMessageText({
      messageId: 'msg_typo_1',
      correlationId: 'corr_typo_1',
      replyToMessageId: null,
      fromServerId: 'srv_remote_1',
      fromServerName: 'Mini Mac',
      fromSession: 'deck_imcodes_brain',
      fromProject: 'imcodes',
      toServerId: 'srv_local_1',
      toSession: 'deck_imcodes_w1',
      toProject: 'imcodes',
      body: richMarkdownSample,
      createdAt: 1,
      expiresAt: 2,
    });

    const compiled = await build({
      stdin: {
        contents: `
          import { h, render } from 'preact';
          import { CollabMessageCard } from ${JSON.stringify(collabCardPath)};
          import { ChatMarkdown } from ${JSON.stringify(chatMarkdownPath)};
          import { TaskPairEventChip } from ${JSON.stringify(taskPairCardPath)};
          import { DelegationSenderCardView, DelegationReplyInstructionCardView } from ${JSON.stringify(delegationCardPath)};
          import { parseCollabInboundMessage } from ${JSON.stringify(collabParserPath)};

          window.__mountTypographyHarness = (rawCollabText, richMd) => {
            const parsedCollab = parseCollabInboundMessage(rawCollabText);
            const root = document.getElementById('root');
            const taskPairPayload = {
              taskId: 'tsk_typo_demo',
              title: '统一聊天区任务对与协作卡片字号并保持加粗不加大',
              verb: 'REWORK',
              toStatus: 'rework',
              writer: 'deck_sub_audit',
              executor: 'deck_sub_exec',
              executorLabel: 'Exec1',
              executorModel: 'codex-pro',
              auditor: 'deck_sub_audit',
              auditorLabel: 'Audit1',
              auditorModel: 'claude-sonnet',
              reworkCount: 1,
              noticeText: '正文与摘要应严格小于等于普通聊天字号',
              severityCounts: { P0: 1, P1: 0, P2: 0, P3: 0, P4: 0 },
              verdictJudgement: 'P0=1',
              auditDetails: {
                summary: '审核摘要文本',
                findings: [{ severity: 'P0', summary: '字号偏大缺陷', location: 'styles.css' }],
              },
            };

            const renderCards = (testPrefix) => [
              h('div', { class: 'chat-event chat-assistant', 'data-testid': testPrefix + '-prose-assistant' },
                h(ChatMarkdown, { text: richMd }),
              ),
              h('div', { class: 'chat-event chat-user chat-user-origin-user', 'data-testid': testPrefix + '-prose-user' },
                h('div', { class: 'chat-user-message-fold' },
                  h('div', { class: 'chat-user-quote-card' },
                    h('button', { type: 'button', class: 'chat-user-quote-toggle' },
                      h('span', { class: 'chat-user-quote-label' }, '引用'),
                      h('span', { class: 'chat-user-quote-preview' }, '被引用摘要'),
                      h('span', { class: 'chat-user-quote-chevron' }, '▸'),
                    ),
                    h('div', { class: 'chat-user-quote-body' },
                      h('blockquote', { class: 'chat-user-quote-block' }, '被引用原文'),
                    ),
                  ),
                  h('div', { class: 'chat-user-message-fold-content' }, '用户发送的正文'),
                  h('button', { type: 'button', class: 'chat-user-message-fold-toggle' }, '展开'),
                ),
                h('div', { class: 'chat-shared-actor-label' }, 'Owner'),
                h('span', { class: 'chat-bubble-time' }, '23:00'),
              ),
              h(TaskPairEventChip, {
                eventId: testPrefix + '-tp',
                payload: taskPairPayload,
                timestamp: 1700000000000,
                sessions: [],
                mergedEvents: [
                  { eventId: testPrefix + '-tp-1', payload: { ...taskPairPayload, toStatus: 'working', verb: 'STARTED', noticeText: '开始执行' }, ts: 1699999990000 },
                  { eventId: testPrefix + '-tp-2', payload: taskPairPayload, ts: 1700000000000 },
                ],
              }),
              h('div', { class: 'chat-event chat-user chat-user-collab chat-user-origin-agent' },
                h(CollabMessageCard, {
                  message: parsedCollab,
                  eventId: testPrefix + '-collab',
                  ts: 1700000000000,
                  visible: true,
                  onCollabJump: () => {},
                }),
              ),
              h('div', { class: 'chat-event ask-question-timeline-card ask-question-timeline-card-interactive', 'data-testid': testPrefix + '-ask-interactive' },
                h('div', { class: 'ask-question-timeline-list' },
                  h('div', { class: 'ask-question-timeline-item' },
                    h('div', { class: 'ask-header ask-question-timeline-header' }, 'Scope'),
                    h('div', { class: 'ask-question ask-question-timeline-question' }, '确认内联提问字号是否统一？'),
                    h('div', { class: 'ask-options ask-question-timeline-options' },
                      h('label', { class: 'ask-option ask-question-timeline-option' },
                        h('span', { class: 'ask-option-content' },
                          h('span', { class: 'ask-option-label' }, '统一跟随 Aa'),
                          h('span', { class: 'ask-option-desc' }, '辅助说明文本'),
                        ),
                      ),
                    ),
                    h('input', { class: 'ask-custom-input ask-question-timeline-input', value: '自定义输入' }),
                  ),
                ),
                h('div', { class: 'ask-actions ask-question-timeline-actions' },
                  h('button', { type: 'button', class: 'ask-btn-cancel' }, '取消'),
                  h('button', { type: 'button', class: 'ask-btn-submit' }, '确认'),
                ),
              ),
              h('div', { class: 'chat-event ask-question-timeline-card ask-question-timeline-card-compact ask-question-timeline-card-answered', 'data-testid': testPrefix + '-ask-compact' },
                h('div', { class: 'ask-question-compact-body' },
                  h('div', { class: 'ask-question-compact-top' },
                    h('span', { class: 'ask-question-compact-badge' }, '已回答'),
                    h('span', { class: 'ask-header ask-question-compact-header' }, 'Scope'),
                  ),
                  h('div', { class: 'ask-question-compact-question' }, '历史问题标题'),
                  h('div', { class: 'ask-question-compact-answer' }, '历史回答内容'),
                ),
              ),
              h('div', { class: 'chat-event chat-user chat-user-origin-agent' },
                h(DelegationSenderCardView, { card: { kind: 'sender', sessionName: 'deck_sub_a', label: 'SubA', raw: '<imcodes-agent-delegation-sender-v1>' } }),
                h(DelegationReplyInstructionCardView, { card: { kind: 'reply_instruction', replyTool: 'send_im_message', target: 'deck_cd_brain', delegationId: 'del_1', raw: 'raw instruction' } }),
              ),
              h('section', { class: 'chat-event chat-system delegation-reply-card delegation-reply-card--pass', 'data-verdict': 'PASS', 'data-testid': testPrefix + '-delegation-reply' },
                h('div', { class: 'delegation-reply-card-head' },
                  h('div', { class: 'delegation-reply-card-heading' },
                    h('span', { class: 'delegation-reply-card-kicker' }, '子会话回复'),
                    h('strong', null, '默认标题加粗'),
                    h('span', { class: 'delegation-reply-card-objective' }, '目标摘要'),
                  ),
                  h('div', { class: 'delegation-reply-card-meta' },
                    h('span', { class: 'delegation-reply-verdict' }, 'PASS'),
                  ),
                ),
                h('div', { class: 'delegation-reply-task' },
                  h('span', { class: 'delegation-reply-task-ids' }, h('span', null, 'tsk_1')),
                ),
                h('details', { class: 'delegation-reply-card-findings', open: true },
                  h('summary', null, '发现摘要'),
                  h('div', { class: 'delegation-reply-card-body' },
                    h(ChatMarkdown, { text: richMd }),
                  ),
                ),
              ),
              h('section', { class: 'chat-event chat-system peer-audit-result-card', 'data-testid': testPrefix + '-peer-audit' },
                h('strong', null, '互审结果'),
                h('div', { class: 'peer-audit-result-objective' }, '互审目标'),
                h('div', { class: 'peer-audit-result-verdict-row' },
                  h('span', { class: 'peer-audit-result-outcome peer-audit-result-outcome--pass' }, 'PASS'),
                ),
                h('details', { open: true },
                  h('summary', null, '发现预览'),
                  h(ChatMarkdown, { text: richMd }),
                ),
              ),
              h('section', { class: 'chat-cron-run', 'data-testid': testPrefix + '-cron' },
                h('strong', { class: 'chat-cron-run-title' }, '定时任务卡片标题'),
                h('span', { class: 'chat-cron-run-chip is-status' }, '已触发'),
              ),
              h('div', { class: 'agent-todos', 'data-testid': testPrefix + '-todos' },
                h('div', { class: 'agent-todos-title' }, '任务清单'),
                h('div', { class: 'agent-todos-item' }, h('span', { class: 'agent-todos-text' }, '步骤 1')),
              ),
            ];

            render(
              h('div', null,
                h('div', {
                  id: 'main-chat-view',
                  class: 'chat-view',
                  style: {
                    fontSize: '14px',
                    fontFamily: '"ChatCustomFont", monospace',
                    '--imcodes-chat-font-size': '14px',
                    '--imcodes-chat-font-family': '"ChatCustomFont", monospace',
                  },
                }, ...renderCards('main')),
                h('div', {
                  id: 'preview-chat-view',
                  class: 'chat-view chat-view-preview',
                },
                  h('div', { class: 'chat-event chat-user chat-user-collab' },
                    h(CollabMessageCard, {
                      message: parsedCollab,
                      eventId: 'preview-collab',
                      ts: 1700000000000,
                      visible: true,
                    }),
                  ),
                  h(TaskPairEventChip, {
                    eventId: 'preview-tp',
                    payload: taskPairPayload,
                    timestamp: 1700000000000,
                    sessions: [],
                  }),
                ),
                h('aside', { class: 'task-pair-status-panel', id: 'external-panel' },
                  h('div', { class: 'task-pair-decision', id: 'external-decision' }, '外部抽屉决策文本'),
                ),
                h('div', { class: 'ask-dialog', id: 'external-ask-dialog' },
                  h('div', { class: 'ask-question', id: 'external-ask-question' }, '外部弹窗问题'),
                ),
              ),
              root,
            );
          };

          window.__setChatPrefs = (fontSizePx, fontFamily) => {
            const view = document.getElementById('main-chat-view');
            view.style.fontSize = fontSizePx + 'px';
            view.style.fontFamily = fontFamily;
            view.style.setProperty('--imcodes-chat-font-size', fontSizePx + 'px');
            view.style.setProperty('--imcodes-chat-font-family', fontFamily);
          };
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      bundle: true,
      write: false,
      platform: 'browser',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      alias: { '@shared': sharedDir, '@enterprise': resolve(webDir, 'src/enterprise/noop.ts') },
      plugins: [
        {
          name: 'stub-i18n',
          setup(b) {
            b.onResolve({ filter: /^react-i18next$/ }, () => ({ path: 'react-i18next', namespace: 'stub-i18n' }));
            b.onLoad({ filter: /.*/, namespace: 'stub-i18n' }, () => ({
              contents: `
                const zh = ${JSON.stringify(zhJson)};
                function lookup(obj, path) {
                  const parts = path.split('.');
                  let cur = obj;
                  for (const p of parts) {
                    if (!cur || typeof cur !== 'object') return path;
                    cur = cur[p];
                  }
                  return typeof cur === 'string' ? cur : path;
                }
                export function useTranslation() {
                  return {
                    t: (k, opts) => {
                      let res = typeof opts === 'string' ? opts : lookup(zh, k);
                      if (opts && typeof opts === 'object') {
                        for (const [vKey, vVal] of Object.entries(opts)) {
                          res = res.replace(new RegExp('{{' + vKey + '}}', 'g'), String(vVal));
                        }
                      }
                      return res;
                    },
                    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
                  };
                }
              `,
              loader: 'js',
            }));
          },
        },
      ],
    });

    const js = compiled.outputFiles[0]!.text;
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.setContent(TEST_HTML);
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: js });
      await page.evaluate(({ txt, md }) => {
        (window as unknown as { __mountTypographyHarness: (t: string, m: string) => void }).__mountTypographyHarness(txt, md);
      }, { txt: inboundText, md: richMarkdownSample });

      // Expand TaskPairEventChip and CollabMessageCard details so every internal region is rendered and measured
      await page.click('#main-chat-view .task-pair-card-toggle');
      await page.click('#main-chat-view .chat-collab-card-toggle');
      await page.click('#main-chat-view .delegation-protocol-card--reply > summary');
      await page.click('#main-chat-view .delegation-protocol-card-raw > summary');

      const scenarios: Array<{ label: string; hostClass: string; nativeAttr: string | null; viewport: { width: number; height: number }; chatSize: number }> = [
        { label: 'web-desktop-10px', hostClass: '', nativeAttr: null, viewport: { width: 1280, height: 900 }, chatSize: 10 },
        { label: 'web-desktop-11px', hostClass: '', nativeAttr: null, viewport: { width: 1280, height: 900 }, chatSize: 11 },
        { label: 'web-desktop-14px', hostClass: '', nativeAttr: null, viewport: { width: 1280, height: 900 }, chatSize: 14 },
        { label: 'web-desktop-18px', hostClass: '', nativeAttr: null, viewport: { width: 1280, height: 900 }, chatSize: 18 },
        { label: 'web-desktop-20px', hostClass: '', nativeAttr: null, viewport: { width: 1280, height: 900 }, chatSize: 20 },
        { label: 'ios-mac-10px', hostClass: 'native-ios-mac', nativeAttr: 'ios', viewport: { width: 390, height: 844 }, chatSize: 10 },
        { label: 'ios-mac-11px', hostClass: 'native-ios-mac', nativeAttr: 'ios', viewport: { width: 390, height: 844 }, chatSize: 11 },
        { label: 'ios-mac-16px', hostClass: 'native-ios-mac', nativeAttr: 'ios', viewport: { width: 390, height: 844 }, chatSize: 16 },
        { label: 'android-mobile-11px', hostClass: '', nativeAttr: 'android', viewport: { width: 390, height: 844 }, chatSize: 11 },
        { label: 'android-mobile-20px', hostClass: '', nativeAttr: 'android', viewport: { width: 390, height: 844 }, chatSize: 20 },
      ];

      for (const scenario of scenarios) {
        await page.setViewportSize(scenario.viewport);
        const fontFamily = '"TestChatMono", monospace';
        await page.evaluate(({ hostClass, nativeAttr, chatSize, family }) => {
          document.documentElement.className = hostClass;
          if (nativeAttr) document.documentElement.setAttribute('data-native-platform', nativeAttr);
          else document.documentElement.removeAttribute('data-native-platform');
          (window as unknown as { __setChatPrefs: (s: number, f: string) => void }).__setChatPrefs(chatSize, family);
        }, { hostClass: scenario.hostClass, nativeAttr: scenario.nativeAttr, chatSize: scenario.chatSize, family: fontFamily });

        const metrics = await page.evaluate(() => {
          const px = (el: Element | null) => el ? Number.parseFloat(getComputedStyle(el).fontSize) : Number.NaN;
          const fam = (el: Element | null) => el ? getComputedStyle(el).fontFamily : '';
          const weight = (el: Element | null) => el ? Number.parseFloat(getComputedStyle(el).fontWeight) : Number.NaN;
          const root = document.getElementById('main-chat-view')!;

          const proseAssistant = root.querySelector('[data-testid="main-prose-assistant"] .chat-rich-text p');
          const proseH1 = root.querySelector('[data-testid="main-prose-assistant"] h1.chat-heading');
          const proseUser = root.querySelector('[data-testid="main-prose-user"] .chat-user-message-fold-content');

          const tpStrong = root.querySelector('.task-pair-event-card .task-pair-chip-task strong');
          const tpKicker = root.querySelector('.task-pair-event-card .task-pair-card-kicker');
          const tpRework = root.querySelector('.task-pair-event-card .task-pair-card-rework-badge');
          const tpStatus = root.querySelector('.task-pair-event-card .task-pair-chip-status');
          const tpBody = root.querySelector('.task-pair-event-card .task-pair-card-body');
          const tpHistoryActor = root.querySelector('.task-pair-event-card .task-pair-card-history-actor');
          const tpHistoryNote = root.querySelector('.task-pair-event-card .task-pair-card-history-note');
          const tpFinding = root.querySelector('.task-pair-event-card .task-pair-card-finding');
          const tpTime = root.querySelector('.task-pair-event-card .task-pair-card-time');
          const tpSession = root.querySelector('.task-pair-event-card .task-pair-chip-session');
          const tpPayloadPre = root.querySelector('.task-pair-event-card .task-pair-card-payload pre');
          const tpCollapseBtn = root.querySelector('.task-pair-event-card .task-pair-card-collapse-bottom');

          const collabBody = root.querySelector('.chat-collab-card-body');
          const collabRichText = root.querySelector('.chat-collab-card-body .chat-rich-text');
          const collabH1 = root.querySelector('.chat-collab-card-body h1.chat-heading');
          const collabH2 = root.querySelector('.chat-collab-card-body h2.chat-heading');
          const collabH3 = root.querySelector('.chat-collab-card-body h3.chat-heading');
          const collabTable = root.querySelector('.chat-collab-card-body .chat-table');
          const collabTableTh = root.querySelector('.chat-collab-card-body .chat-table th');
          const collabTableTd = root.querySelector('.chat-collab-card-body .chat-table td');
          const collabStrong = root.querySelector('.chat-collab-card-body strong');
          const collabInlineCode = root.querySelector('.chat-collab-card-body .chat-inline-code');
          const collabBadge = root.querySelector('.chat-collab-card-badge');
          const collabJump = root.querySelector('.chat-collab-card-jump');
          const collabToggle = root.querySelector('.chat-collab-card-toggle');
          const collabDetailRow = root.querySelector('.chat-collab-card-detail-row');
          const collabDetailCode = root.querySelector('.chat-collab-card-detail-row code');
          const collabRaw = root.querySelector('.chat-collab-card-raw');

          const askHeader = root.querySelector('[data-testid="main-ask-interactive"] .ask-question-timeline-header');
          const askQuestion = root.querySelector('[data-testid="main-ask-interactive"] .ask-question-timeline-question');
          const askOptionLabel = root.querySelector('[data-testid="main-ask-interactive"] .ask-option-label');
          const askOptionDesc = root.querySelector('[data-testid="main-ask-interactive"] .ask-option-desc');
          const askInput = root.querySelector('[data-testid="main-ask-interactive"] .ask-question-timeline-input');
          const askSubmit = root.querySelector('[data-testid="main-ask-interactive"] .ask-btn-submit');
          const askCompactQ = root.querySelector('[data-testid="main-ask-compact"] .ask-question-compact-question');
          const askCompactA = root.querySelector('[data-testid="main-ask-compact"] .ask-question-compact-answer');
          const askCompactBadge = root.querySelector('[data-testid="main-ask-compact"] .ask-question-compact-badge');

          const delegationReplyStrong = root.querySelector('[data-testid="main-delegation-reply"] .delegation-reply-card-head strong');
          const delegationReplyObj = root.querySelector('[data-testid="main-delegation-reply"] .delegation-reply-card-objective');
          const delegationReplyRich = root.querySelector('[data-testid="main-delegation-reply"] .chat-rich-text');
          const delegationReplyH1 = root.querySelector('[data-testid="main-delegation-reply"] h1.chat-heading');
          const delegationReplyTh = root.querySelector('[data-testid="main-delegation-reply"] .chat-table th');
          const delegationReplyTd = root.querySelector('[data-testid="main-delegation-reply"] .chat-table td');
          const delegationReplySummary = root.querySelector('[data-testid="main-delegation-reply"] .delegation-reply-card-findings > summary');
          const delegationProtoPre = root.querySelector('.delegation-protocol-card-raw pre');
          const peerAuditStrong = root.querySelector('[data-testid="main-peer-audit"] > strong');
          const peerAuditH1 = root.querySelector('[data-testid="main-peer-audit"] h1.chat-heading');
          const peerAuditTh = root.querySelector('[data-testid="main-peer-audit"] .chat-table th');
          const peerAuditTd = root.querySelector('[data-testid="main-peer-audit"] .chat-table td');
          const cronTitle = root.querySelector('[data-testid="main-cron"] .chat-cron-run-title');
          const cronChip = root.querySelector('[data-testid="main-cron"] .chat-cron-run-chip');
          const quoteToggle = root.querySelector('.chat-user-quote-toggle');
          const quoteBlock = root.querySelector('.chat-user-quote-block');
          const foldToggle = root.querySelector('.chat-user-message-fold-toggle');
          const sharedActor = root.querySelector('.chat-shared-actor-label');
          const todoItem = root.querySelector('[data-testid="main-todos"] .agent-todos-item');

          const previewCollabBody = document.querySelector('#preview-chat-view .chat-collab-card-body');
          const previewTpStrong = document.querySelector('#preview-chat-view .task-pair-event-card .task-pair-chip-task strong');
          const externalDecision = document.getElementById('external-decision');
          const externalAskQuestion = document.getElementById('external-ask-question');

          return {
            proseAssistantPx: px(proseAssistant),
            proseH1Px: px(proseH1),
            proseUserPx: px(proseUser),
            tpStrongPx: px(tpStrong),
            tpStrongWeight: weight(tpStrong),
            tpStrongFamily: fam(tpStrong),
            tpSessionFamily: fam(tpSession),
            tpPayloadFamily: fam(tpPayloadPre),
            collabBodyPx: px(collabBody),
            collabRichPx: px(collabRichText),
            collabH1Weight: weight(collabH1),
            collabStrongWeight: weight(collabStrong),
            collabInlineCodePx: px(collabInlineCode),
            collabRawFamily: fam(collabRaw),
            collabDetailCodeFamily: fam(collabDetailCode),
            askQuestionFamily: fam(askQuestion),
            askInputFamily: fam(askInput),
            delegationProtoPreFamily: fam(delegationProtoPre),
            previewCollabBodyPx: px(previewCollabBody),
            previewTpStrongPx: px(previewTpStrong),
            externalDecisionPx: px(externalDecision),
            externalAskQuestionPx: px(externalAskQuestion),
            // Exhaustive list of card element font sizes to verify <= prose size
            cardSizes: {
              tpStrong: px(tpStrong),
              tpKicker: px(tpKicker),
              tpRework: px(tpRework),
              tpStatus: px(tpStatus),
              tpBody: px(tpBody),
              tpHistoryActor: px(tpHistoryActor),
              tpHistoryNote: px(tpHistoryNote),
              tpFinding: px(tpFinding),
              tpTime: px(tpTime),
              tpSession: px(tpSession),
              tpPayloadPre: px(tpPayloadPre),
              tpCollapseBtn: px(tpCollapseBtn),
              collabBody: px(collabBody),
              collabRichText: px(collabRichText),
              collabH1: px(collabH1),
              collabH2: px(collabH2),
              collabH3: px(collabH3),
              collabTable: px(collabTable),
              collabTableTh: px(collabTableTh),
              collabTableTd: px(collabTableTd),
              collabStrong: px(collabStrong),
              collabInlineCode: px(collabInlineCode),
              collabBadge: px(collabBadge),
              collabJump: px(collabJump),
              collabToggle: px(collabToggle),
              collabDetailRow: px(collabDetailRow),
              collabDetailCode: px(collabDetailCode),
              collabRaw: px(collabRaw),
              askHeader: px(askHeader),
              askQuestion: px(askQuestion),
              askOptionLabel: px(askOptionLabel),
              askOptionDesc: px(askOptionDesc),
              askInput: px(askInput),
              askSubmit: px(askSubmit),
              askCompactQ: px(askCompactQ),
              askCompactA: px(askCompactA),
              askCompactBadge: px(askCompactBadge),
              delegationReplyStrong: px(delegationReplyStrong),
              delegationReplyObj: px(delegationReplyObj),
              delegationReplyRich: px(delegationReplyRich),
              delegationReplyH1: px(delegationReplyH1),
              delegationReplyTh: px(delegationReplyTh),
              delegationReplyTd: px(delegationReplyTd),
              delegationReplySummary: px(delegationReplySummary),
              delegationProtoPre: px(delegationProtoPre),
              peerAuditStrong: px(peerAuditStrong),
              peerAuditH1: px(peerAuditH1),
              peerAuditTh: px(peerAuditTh),
              peerAuditTd: px(peerAuditTd),
              cronTitle: px(cronTitle),
              cronChip: px(cronChip),
              quoteToggle: px(quoteToggle),
              quoteBlock: px(quoteBlock),
              foldToggle: px(foldToggle),
              sharedActor: px(sharedActor),
              todoItem: px(todoItem),
            },
          };
        });

        // Ordinary prose matches requested Aa size and preserves Markdown heading hierarchy
        expect(metrics.proseAssistantPx, `${scenario.label} assistant prose`).toBe(scenario.chatSize);
        expect(metrics.proseH1Px, `${scenario.label} ordinary prose h1 preserves 1.3em`).toBeGreaterThan(metrics.proseAssistantPx);
        expect(metrics.proseUserPx, `${scenario.label} user prose`).toBe(scenario.chatSize);

        // Task-pair title and Collab body match ordinary prose exactly, with bold retained on titles/headings
        expect(metrics.tpStrongPx, `${scenario.label} tpStrongPx`).toBe(metrics.proseAssistantPx);
        expect(metrics.tpStrongWeight, `${scenario.label} tpStrongWeight`).toBeGreaterThanOrEqual(600);
        expect(metrics.collabBodyPx, `${scenario.label} collabBodyPx`).toBe(metrics.proseAssistantPx);
        expect(metrics.collabRichPx, `${scenario.label} collabRichPx`).toBe(metrics.proseAssistantPx);
        expect(metrics.collabH1Weight, `${scenario.label} collabH1Weight`).toBeGreaterThanOrEqual(600);
        expect(metrics.collabStrongWeight, `${scenario.label} collabStrongWeight`).toBeGreaterThanOrEqual(600);

        // Every inline card element across every card family is strictly <= prose font-size
        for (const [name, size] of Object.entries(metrics.cardSizes)) {
          expect(Number.isFinite(size), `${scenario.label} ${name} finite`).toBe(true);
          expect(size, `${scenario.label} ${name} <= prose (${metrics.proseAssistantPx}px)`).toBeLessThanOrEqual(metrics.proseAssistantPx);
        }

        // Chat font family propagates uniformly to cards, sessions, inputs, and raw/code sections
        for (const [name, fam] of [
          ['tpStrongFamily', metrics.tpStrongFamily],
          ['tpSessionFamily', metrics.tpSessionFamily],
          ['tpPayloadFamily', metrics.tpPayloadFamily],
          ['collabRawFamily', metrics.collabRawFamily],
          ['collabDetailCodeFamily', metrics.collabDetailCodeFamily],
          ['askQuestionFamily', metrics.askQuestionFamily],
          ['askInputFamily', metrics.askInputFamily],
          ['delegationProtoPreFamily', metrics.delegationProtoPreFamily],
        ] as const) {
          expect(fam, `${scenario.label} ${name}`).toContain('TestChatMono');
        }

        // Boundaries: preview chat cards and external panels/dialogs stay untouched at their base sizes (14px / 13px / 12px / 14px)
        expect(metrics.previewCollabBodyPx, `${scenario.label} preview collab`).toBe(14);
        expect(metrics.previewTpStrongPx, `${scenario.label} preview task-pair strong`).toBe(13);
        expect(metrics.externalDecisionPx, `${scenario.label} external decision panel`).toBe(12);
        expect(metrics.externalAskQuestionPx, `${scenario.label} external ask dialog`).toBe(14);
      }
    } finally {
      await browser.close();
    }
  });
});
