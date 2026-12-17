/** `type` claim of the web login JWT (older login tokens carry no `type` at all). */
export const ACCOUNT_SESSION_JWT_TYPE = 'web';

/** `type` claim of a short-lived companion-account access JWT minted from an active interactive session. */
export const COMPANION_ACCOUNT_SESSION_JWT_TYPE = 'companion_account_session';

/** `type` claim of a short-lived ephemeral bind JWT minted without creating an `api_keys` row. */
export const EPHEMERAL_BIND_JWT_TYPE = 'ephemeral_bind';

/** Lifetime of a minted companion-account access JWT (seconds). */
export const COMPANION_ACCOUNT_TOKEN_TTL_SECONDS = 5 * 60;
