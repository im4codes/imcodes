import type { Database } from '../db/client.js';

/** Persist a validated per-conversation service URL for cross-replica channel routing (e.g. Teams). */
export async function upsertChannelConversationServiceUrl(
  db: Database,
  botId: string,
  channelId: string,
  serviceUrl: string,
  now = Date.now(),
): Promise<void> {
  if (!botId || !channelId || !serviceUrl) return;
  await db.execute(
    `INSERT INTO channel_conversation_routes (bot_id, channel_id, service_url, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (bot_id, channel_id) DO UPDATE
       SET service_url = EXCLUDED.service_url,
           updated_at = EXCLUDED.updated_at`,
    [botId, channelId, serviceUrl, now],
  );
}

/** Look up the last validated per-conversation service URL from shared DB storage. */
export async function getChannelConversationServiceUrl(
  db: Database,
  botId: string,
  channelId: string,
): Promise<string | null> {
  if (!botId || !channelId) return null;
  const row = await db.queryOne<{ service_url: string }>(
    `SELECT service_url
       FROM channel_conversation_routes
      WHERE bot_id = $1 AND channel_id = $2`,
    [botId, channelId],
  );
  return row?.service_url ?? null;
}
