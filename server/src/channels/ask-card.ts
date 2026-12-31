import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import {
  CHANNEL_TRANSPORTS,
  CHANNEL_WS_TYPES,
  formatChannelApprovalCardText,
  parseChannelNumericReply,
  type ChannelApprovalAction,
  type ChannelApprovalCard,
  type ChannelRuntimeStatus,
  isChannelRuntimeStatus,
} from '../../../shared/channel-plugins.js';
import { decryptBotConfig } from '../security/crypto.js';
import { WsBridge } from '../ws/bridge.js';
import logger from '../util/logger.js';
import { dispatchAskAnswerCluster, resolveDaemonBotTestResult } from './cluster.js';
import {
  claimApprovalToken,
  createApprovalToken,
  findLatestActiveApprovalToken,
  getChannelBotById,
  listBindingsForBot,
  listBotsForNotification,
  normalizeBotTransport,
  releaseApprovalTokenClaim,
  updateChannelBotRuntimeStatus,
  type ChannelApprovalTokenRow,
  type PlatformBotRow,
} from './db.js';
import { getChannelPlugin } from './registry.js';
import {
  isAllowedByAllowlist,
  parseJsonStringArray,
  parseNotifyConfig,
  sanitizeChannelError,
} from './security.js';
import type { ServerChannelPluginContext } from './types.js';

function buildPluginContext(
  row: PlatformBotRow,
  encryptionKey: string,
  serverUrl: string,
  db: Database,
): ServerChannelPluginContext | null {
  try {
    const config = decryptBotConfig(row.config_encrypted, encryptionKey);
    return {
      bot: {
        botId: row.id,
        userId: row.user_id,
        platform: row.platform,
        config,
        transport: normalizeBotTransport(row.transport),
        enabled: row.enabled !== false,
        label: row.label,
        defaultServerId: row.default_server_id ?? null,
        defaultSessionName: row.default_session_name ?? null,
        allowedChannels: parseJsonStringArray(row.allowed_channels_json),
        allowedUsers: parseJsonStringArray(row.allowed_users_json),
        notifyConfig: parseNotifyConfig(row.notify_config_json),
      },
      serverUrl,
      db,
    };
  } catch {
    return null;
  }
}

export function extractAskQuestionOptions(payload: Record<string, unknown>): {
  question: string;
  options: string[];
  recommendedIndex?: number;
  toolUseId: string | null;
} | null {
  const questions = Array.isArray(payload.questions) ? payload.questions : null;
  const firstQ = questions && questions[0] && typeof questions[0] === 'object'
    ? (questions[0] as Record<string, unknown>)
    : null;
  const rawQuestion = typeof payload.question === 'string' && payload.question.trim()
    ? payload.question.trim()
    : (firstQ && typeof firstQ.question === 'string' && firstQ.question.trim() ? firstQ.question.trim() : '');
  const rawOptions = Array.isArray(payload.options)
    ? payload.options
    : (firstQ && Array.isArray(firstQ.options) ? firstQ.options : []);
  const options: string[] = [];
  let recommendedIndex: number | undefined;
  for (const opt of rawOptions) {
    if (typeof opt === 'string' && opt.trim()) {
      const label = opt.trim();
      if (recommendedIndex === undefined && /^\(recommended\)/i.test(label)) {
        recommendedIndex = options.length;
      }
      options.push(label);
    } else if (opt && typeof opt === 'object') {
      const rec = opt as Record<string, unknown>;
      const label = typeof rec.label === 'string' && rec.label.trim()
        ? rec.label.trim()
        : (typeof rec.value === 'string' ? rec.value.trim() : '');
      if (label) {
        if (recommendedIndex === undefined && (rec.recommended === true || /^\(recommended\)/i.test(label))) {
          recommendedIndex = options.length;
        }
        options.push(label);
      }
    }
  }
  const toolUseId = typeof payload.toolUseId === 'string' && payload.toolUseId.trim()
    ? payload.toolUseId.trim()
    : null;
  if (!rawQuestion && options.length === 0) return null;
  return {
    question: rawQuestion || '请选择一个操作：',
    options,
    recommendedIndex,
    toolUseId,
  };
}

async function resolveTargetChannelId(
  db: Database,
  botRow: PlatformBotRow,
  serverId: string,
  sessionName: string,
): Promise<string | null> {
  const notify = parseNotifyConfig(botRow.notify_config_json);
  if (notify.targetChannelId) return notify.targetChannelId;
  const bindings = await listBindingsForBot(db, botRow.id);
  // Strictly match exact (serverId, sessionName) binding — never leak session B cards to session A's channel.
  const exact = bindings.find((b) => b.server_id === serverId && b.target === sessionName);
  return exact?.channel_id ?? null;
}

export async function dispatchAskQuestionToChannels(
  db: Database,
  env: Env,
  params: {
    serverId: string;
    sessionName: string;
    eventId?: string;
    payload: Record<string, unknown>;
  },
): Promise<number> {
  if (!env.BOT_ENCRYPTION_KEY) return 0;
  const parsed = extractAskQuestionOptions(params.payload);
  if (!parsed) return 0;
  const serverRow = await db.queryOne<{ user_id: string }>('SELECT user_id FROM servers WHERE id = $1', [params.serverId]);
  if (!serverRow?.user_id) return 0;
  const bots = await listBotsForNotification(db, serverRow.user_id, 'askQuestion', params.serverId);
  if (bots.length === 0) return 0;

  let dispatched = 0;
  for (const botRow of bots) {
    try {
      const plugin = getChannelPlugin(botRow.platform);
      if (!plugin) continue;
      const transport = normalizeBotTransport(botRow.transport);
      const targetChannelId = await resolveTargetChannelId(db, botRow, params.serverId, params.sessionName);
      if (!targetChannelId && transport !== CHANNEL_TRANSPORTS.OUTBOUND_ONLY) continue;
      const channelId = targetChannelId ?? 'default';

      const { token, expiresAt } = await createApprovalToken(db, {
        userId: serverRow.user_id,
        botId: botRow.id,
        serverId: params.serverId,
        sessionName: params.sessionName,
        toolUseId: parsed.toolUseId,
        askQuestionEventId: params.eventId ?? null,
        channelId,
        options: parsed.options,
      });

      const card: ChannelApprovalCard = {
        token,
        pluginId: botRow.platform,
        botId: botRow.id,
        channelId,
        question: parsed.question,
        options: parsed.options,
        recommendedIndex: parsed.recommendedIndex,
        sessionLabel: params.sessionName,
        expiresAt,
      };

      if (transport === CHANNEL_TRANSPORTS.LONG_CONN) {
        const frame = JSON.stringify({ type: CHANNEL_WS_TYPES.ASK_CARD, card });
        const sent = await WsBridge.dispatchInboundRouteCluster(params.serverId, frame);
        if (sent) dispatched += 1;
        continue;
      }

      const ctx = buildPluginContext(botRow, env.BOT_ENCRYPTION_KEY, env.SERVER_URL ?? '', db);
      if (!ctx) continue;
      const res = plugin.sendApprovalCard
        ? await plugin.sendApprovalCard(card, ctx)
        : await plugin.sendOutbound({
            pluginId: botRow.platform,
            botId: botRow.id,
            channelId,
            text: formatChannelApprovalCardText(card),
          }, ctx);
      if (res.ok) dispatched += 1;
      else {
        logger.warn({ botId: botRow.id, pluginId: botRow.platform, err: res.error }, 'Channel approval card send failed');
      }
    } catch (err) {
      logger.warn(
        { botId: botRow.id, pluginId: botRow.platform, err: sanitizeChannelError(err) },
        'Channel ask.question dispatch failed',
      );
    }
  }
  return dispatched;
}

export async function dispatchChannelAskAnswer(
  row: ChannelApprovalTokenRow,
  answerText: string,
): Promise<{ status: string; error?: string; delivery?: string }> {
  const commandId = `chan_${row.token.slice(0, 24)}`;
  const toolUseId = row.tool_use_id || row.ask_question_event_id || '';
  const payload: Record<string, unknown> = {
    type: 'ask.answer',
    sessionName: row.session_name,
    commandId,
    answer: answerText,
    ...(toolUseId ? { toolUseId } : {}),
    // Match handleAskAnswer's canonical wire field `cmd.eventId` so ledger binds to the original question.
    ...(row.ask_question_event_id ? { eventId: row.ask_question_event_id } : {}),
  };
  return dispatchAskAnswerCluster(row.server_id, payload, { actorUserId: row.user_id });
}

function parseTokenOptions(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export async function handleChannelApprovalAction(
  db: Database,
  env: Env,
  botRow: PlatformBotRow,
  action: ChannelApprovalAction,
): Promise<{ handled: boolean; ok: boolean; reason?: string; answerText?: string }> {
  const allowedChannels = parseJsonStringArray(botRow.allowed_channels_json);
  const allowedUsers = parseJsonStringArray(botRow.allowed_users_json);
  if (!isAllowedByAllowlist(allowedChannels, action.channelId)) {
    return { handled: true, ok: false, reason: 'channel_not_allowed' };
  }
  if (!isAllowedByAllowlist(allowedUsers, action.senderId)) {
    return { handled: true, ok: false, reason: 'sender_not_allowed' };
  }

  let candidateToken = action.token;
  let resolvedOptionIndex = action.optionIndex;
  let targetRow: ChannelApprovalTokenRow | null = null;

  if (!candidateToken && action.answerText) {
    const latest = await findLatestActiveApprovalToken(db, botRow.id, action.channelId);
    if (!latest) return { handled: false, ok: false, reason: 'no_active_token' };
    const options = parseTokenOptions(latest.options_json);
    const numIdx = parseChannelNumericReply(action.answerText, options.length);
    if (numIdx === null) return { handled: false, ok: false, reason: 'not_numeric_reply' };
    candidateToken = latest.token;
    resolvedOptionIndex = numIdx;
    targetRow = latest;
  }

  if (!candidateToken) return { handled: false, ok: false, reason: 'missing_token' };

  if (!targetRow) {
    targetRow = await db.queryOne<ChannelApprovalTokenRow>(
      'SELECT * FROM channel_approval_tokens WHERE token = $1 AND bot_id = $2 AND channel_id = $3',
      [candidateToken, botRow.id, action.channelId],
    );
  }
  if (!targetRow) return { handled: true, ok: false, reason: 'token_not_found' };

  const options = parseTokenOptions(targetRow.options_json);
  let answerText = action.answerText?.trim() ?? '';
  if (resolvedOptionIndex !== undefined && options[resolvedOptionIndex] !== undefined) {
    answerText = options[resolvedOptionIndex]!;
  }
  if (!answerText) return { handled: true, ok: false, reason: 'empty_answer' };

  const claimedAt = Date.now();
  const claimed = await claimApprovalToken(db, {
    token: candidateToken,
    botId: botRow.id,
    channelId: action.channelId,
    answeredBy: action.senderName || action.senderId,
    answerText,
    now: claimedAt,
  });

  const plugin = getChannelPlugin(botRow.platform);
  const ctx = env.BOT_ENCRYPTION_KEY
    ? buildPluginContext(botRow, env.BOT_ENCRYPTION_KEY, env.SERVER_URL ?? '', db)
    : null;

  if (!claimed) {
    if (plugin?.acknowledgeAction && ctx) {
      await plugin.acknowledgeAction(action, '该审批已处理或已过期', ctx).catch(() => {});
    }
    return { handled: true, ok: false, reason: 'already_answered_or_expired' };
  }

  const dispatchRes = await dispatchChannelAskAnswer(claimed, answerText);
  if (
    dispatchRes.status === 'offline'
    || dispatchRes.status === 'timeout'
    || dispatchRes.status === 'send_failed'
  ) {
    // Release claim so a transient offline/timeout failure does not permanently burn the approval token.
    await releaseApprovalTokenClaim(db, claimed.token, claimedAt).catch(() => {});
  }
  const ackMsg = dispatchRes.status === 'accepted'
    ? `已确认：${answerText}`
    : `已记录，但回传状态为：${dispatchRes.status}`;
  if (plugin?.acknowledgeAction && ctx) {
    await plugin.acknowledgeAction(action, ackMsg, ctx).catch(() => {});
  }
  return {
    handled: true,
    ok: dispatchRes.status === 'accepted',
    reason: dispatchRes.status === 'accepted' ? undefined : dispatchRes.error ?? dispatchRes.status,
    answerText,
  };
}

/**
 * Thin WsBridge daemon-frame handler for `channel.status`, `channel.approval_action`, and `channel.bot.test_result`.
 * Returns true if the message belonged to the channel-plugins protocol.
 */
export function handleDaemonChannelWsMessage(
  db: Database,
  env: Env,
  _serverId: string,
  ownerUserId: string,
  msg: Record<string, unknown>,
): boolean {
  const type = msg.type;
  if (
    type !== CHANNEL_WS_TYPES.STATUS
    && type !== CHANNEL_WS_TYPES.APPROVAL_ACTION
    && type !== CHANNEL_WS_TYPES.TEST_RESULT
  ) {
    return false;
  }
  const botId = typeof msg.botId === 'string' ? msg.botId.trim() : '';
  if (!botId) return true;

  void (async () => {
    const botRow = await getChannelBotById(db, botId);
    if (!botRow || botRow.user_id !== ownerUserId) return;

    if (type === CHANNEL_WS_TYPES.TEST_RESULT) {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId.trim() : '';
      if (!requestId) return;
      resolveDaemonBotTestResult(botId, requestId, {
        ok: msg.ok === true,
        ...(typeof msg.message === 'string' ? { message: sanitizeChannelError(msg.message) } : {}),
        ...(msg.detail && typeof msg.detail === 'object' && !Array.isArray(msg.detail)
          ? { detail: msg.detail as Record<string, unknown> }
          : {}),
      });
      return;
    }

    if (type === CHANNEL_WS_TYPES.STATUS) {
      const rawStatus = typeof msg.status === 'string' ? msg.status : '';
      if (!isChannelRuntimeStatus(rawStatus)) return;
      const errMsg = typeof msg.error === 'string' ? sanitizeChannelError(msg.error) : null;
      const lastEventAt = typeof msg.lastEventAt === 'number' && Number.isFinite(msg.lastEventAt)
        ? msg.lastEventAt
        : undefined;
      await updateChannelBotRuntimeStatus(db, botId, rawStatus as ChannelRuntimeStatus, errMsg, lastEventAt);
      return;
    }

    if (type === CHANNEL_WS_TYPES.APPROVAL_ACTION && msg.action && typeof msg.action === 'object') {
      const action = msg.action as ChannelApprovalAction;
      await handleChannelApprovalAction(db, env, botRow, {
        ...action,
        pluginId: botRow.platform,
        botId: botRow.id,
      });
    }
  })().catch((err) => {
    logger.warn({ err: sanitizeChannelError(err), type, botId }, 'Daemon channel WS message failed');
  });

  return true;
}
