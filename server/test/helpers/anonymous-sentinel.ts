import { ANONYMOUS_USER_ID } from '../../../shared/anonymous-qr-auth.js';
import type { Database } from '../../src/db/client.js';

/**
 * Truncates `users` (with CASCADE) for integration-test isolation while immediately
 * restoring migration 147's non-loginable `__imcodes_anonymous__` sentinel so suites
 * executing later in the same shared PostgreSQL container never observe it missing.
 */
export async function truncateUsersPreservingAnonymous(db: Database): Promise<void> {
  await db.exec('TRUNCATE users CASCADE');
  await db.execute(
    `INSERT INTO users (id, created_at, status, is_admin, password_must_change)
     VALUES ($1, 0, 'disabled', FALSE, FALSE)
     ON CONFLICT (id) DO UPDATE SET
       status = 'disabled',
       is_admin = FALSE,
       username = NULL,
       password_hash = NULL,
       email = NULL,
       email_verified_at = NULL`,
    [ANONYMOUS_USER_ID],
  );
}
