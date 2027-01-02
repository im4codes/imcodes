import { Hono } from 'hono';
import type { Env } from '../env.js';
import { requireAuth } from '../security/authorization.js';
import {
  listSessionIdentityProfiles,
} from '../db/session-identity-queries.js';
import {
  handleSessionIdentityDelete,
  handleSessionIdentityGet,
  handleSessionIdentityHistoryGet,
  handleSessionIdentityPut,
  handleSessionIdentityRestore,
} from './session-identity-http.js';
import { SERVER_ID_HEADER } from '../../../shared/http-header-names.js';

export const sessionIdentityRoutes = new Hono<{ Bindings: Env; Variables: { userId: string } }>();
sessionIdentityRoutes.use('/*', requireAuth());

/** A bounded snapshot lets one daemon synchronize only its live sessions. */
sessionIdentityRoutes.get('/all', async (c) => {
  const serverId = c.req.query('serverId') || c.req.header(SERVER_ID_HEADER) || undefined;
  const snapshot = await listSessionIdentityProfiles(
    c.env.DB,
    c.get('userId' as never) as string,
    serverId,
  );
  return c.json(snapshot);
});

/**
 * PROJECT/SESSION scope needs `serverId` to route to the owning daemon (the
 * ingress pod-sticky-routes any request carrying it -- CLAUDE.md's
 * convention going forward). USER scope ignores it (content lives here).
 */
function requestServerId(c: { req: { query: (name: string) => string | undefined; header: (name: string) => string | undefined } }): string | undefined {
  return c.req.query('serverId') || c.req.header(SERVER_ID_HEADER) || undefined;
}

sessionIdentityRoutes.get('/', async (c) => {
  return handleSessionIdentityGet(c, c.get('userId' as never) as string, undefined, requestServerId(c));
});

sessionIdentityRoutes.put('/', async (c) => {
  return handleSessionIdentityPut(c, c.get('userId' as never) as string, undefined, requestServerId(c));
});

sessionIdentityRoutes.delete('/', async (c) => {
  return handleSessionIdentityDelete(c, c.get('userId' as never) as string, undefined, requestServerId(c));
});

sessionIdentityRoutes.get('/history', async (c) => {
  return handleSessionIdentityHistoryGet(c, c.get('userId' as never) as string, requestServerId(c));
});

sessionIdentityRoutes.post('/restore', async (c) => {
  return handleSessionIdentityRestore(c, c.get('userId' as never) as string, requestServerId(c));
});
