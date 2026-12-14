import { describe, expect, it } from 'vitest';
import {
  sessionIdentityProjectKey,
  sessionIdentitySessionKey,
  sessionIdentityPairKey,
  SESSION_IDENTITY_BLOCK_CLOSE_TAG,
  SESSION_IDENTITY_BLOCK_OPEN_TAG,
  SESSION_IDENTITY_COMBINED_MAX_CHARS,
  SESSION_IDENTITY_MAX_CHARS,
  SESSION_IDENTITY_SOURCE_FILE_MAX_BYTES,
  SESSION_IDENTITY_PROJECT_MAX_CHARS,
  SESSION_IDENTITY_PAIR_MAX_CHARS,
  SESSION_IDENTITY_SCOPES,
  SESSION_IDENTITY_SESSION_MAX_CHARS,
  SESSION_IDENTITY_USER_MAX_CHARS,
  SESSION_IDENTITY_SCOPE_LIST,
  renderSessionIdentityProfiles,
  sessionIdentityContentError,
  sessionIdentityContentLength,
  sessionIdentityMaxChars,
  sessionIdentityScopeKeyError,
  encodeSessionIdentityDirectHandle,
  decodeSessionIdentityDirectHandle,
  truncateSessionIdentityForSync,
  isCanonicalProjectIdentityKey,
  sessionIdentityCanonicalProjectKey,
  sessionIdentityLocalProjectOverrideKey,
  parseLocalProjectIdentityOverrideKey,
  isLocalProjectIdentityOverrideKey,
  type SessionIdentityProfile,
} from '../../shared/session-identity.js';
import { MEMORY_MCP_TOOL_CONTRACTS, MEMORY_MCP_TOOL_NAMES } from '../../shared/memory-mcp-contracts.js';
import { sanitizeUploadFilename } from '../../shared/upload-filename.js';

function profile(scope: SessionIdentityProfile['scope'], content: string): SessionIdentityProfile {
  return {
    scope,
    scopeKey: scope === 'user' ? '' : `${scope}-key`,
    content,
    contentHash: `${scope}-hash`,
    revision: 1,
    updatedAt: 1,
    source: 'mcp',
  };
}

describe('session identity contracts', () => {
  it('renders user -> project -> pair -> session in deterministic override order', () => {
    const rendered = renderSessionIdentityProfiles([
      profile(SESSION_IDENTITY_SCOPES.SESSION, 'session rule'),
      profile(SESSION_IDENTITY_SCOPES.USER, 'user rule'),
      profile(SESSION_IDENTITY_SCOPES.PAIR, 'pair rule'),
      profile(SESSION_IDENTITY_SCOPES.PROJECT, 'project rule'),
    ])!;
    expect(rendered.indexOf('<user>')).toBeLessThan(rendered.indexOf('<project>'));
    expect(rendered.indexOf('<project>')).toBeLessThan(rendered.indexOf('<pair>'));
    expect(rendered.indexOf('<pair>')).toBeLessThan(rendered.indexOf('<session>'));
    expect(rendered).toContain('Later sections override');
    expect(rendered).toContain('latest explicit instruction overrides every conflicting identity section');
    expect(rendered).toContain('Platform system/developer instructions');
  });

  it('enforces unified 100k character limits across user, project, pair, and session scopes', () => {
    expect(SESSION_IDENTITY_USER_MAX_CHARS).toBe(100_000);
    expect(SESSION_IDENTITY_PROJECT_MAX_CHARS).toBe(100_000);
    expect(SESSION_IDENTITY_PAIR_MAX_CHARS).toBe(100_000);
    expect(SESSION_IDENTITY_SESSION_MAX_CHARS).toBe(100_000);
    expect(SESSION_IDENTITY_SOURCE_FILE_MAX_BYTES).toBe(SESSION_IDENTITY_SESSION_MAX_CHARS * 4 + 3);
    expect(SESSION_IDENTITY_MAX_CHARS).toBe(SESSION_IDENTITY_SESSION_MAX_CHARS);
    for (const [scope, limit] of [
      [SESSION_IDENTITY_SCOPES.USER, SESSION_IDENTITY_USER_MAX_CHARS],
      [SESSION_IDENTITY_SCOPES.PROJECT, SESSION_IDENTITY_PROJECT_MAX_CHARS],
      [SESSION_IDENTITY_SCOPES.PAIR, SESSION_IDENTITY_PAIR_MAX_CHARS],
      [SESSION_IDENTITY_SCOPES.SESSION, SESSION_IDENTITY_SESSION_MAX_CHARS],
    ] as const) {
      expect(sessionIdentityContentError('x'.repeat(limit), scope)).toBeNull();
      expect(sessionIdentityContentError('x'.repeat(limit + 1), scope)).toBe('identity_content_too_large');
    }
    expect(sessionIdentityContentError('😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS), 'session')).toBeNull();
    expect(sessionIdentityContentError('中'.repeat(49_323), 'session')).toBeNull();
    expect(sessionIdentityContentError('\0')).toBe('identity_content_invalid');
  });

  it('requires scope keys only for project, pair, and session profiles', () => {
    expect(sessionIdentityScopeKeyError('user', '')).toBeNull();
    expect(sessionIdentityScopeKeyError('user', 'unexpected')).toBe('identity_scope_key_forbidden');
    expect(sessionIdentityScopeKeyError('project', '')).toBe('identity_scope_key_required');
    expect(sessionIdentityScopeKeyError('pair', '')).toBe('identity_scope_key_required');
    expect(sessionIdentityScopeKeyError('pair', 'tsk_123')).toBeNull();
    expect(sessionIdentityScopeKeyError('session', 'srv:deck_proj_brain')).toBeNull();
  });
});

describe('identity limit propagation', () => {
  it('derives the combined ceiling from the four scopes', () => {
    expect(SESSION_IDENTITY_COMBINED_MAX_CHARS)
      .toBe(SESSION_IDENTITY_USER_MAX_CHARS + SESSION_IDENTITY_PROJECT_MAX_CHARS + SESSION_IDENTITY_PAIR_MAX_CHARS + SESSION_IDENTITY_SESSION_MAX_CHARS);
    expect(SESSION_IDENTITY_COMBINED_MAX_CHARS).toBe(400_000);
  });

  it('accepts every scope at exactly its limit in 4-byte code points and rejects one more', () => {
    // Code points, not UTF-16 units or bytes: an emoji is 2 UTF-16 units and 4
    // UTF-8 bytes but must count as one character toward the limit.
    for (const [scope, limit] of [
      [SESSION_IDENTITY_SCOPES.USER, SESSION_IDENTITY_USER_MAX_CHARS],
      [SESSION_IDENTITY_SCOPES.PROJECT, SESSION_IDENTITY_PROJECT_MAX_CHARS],
      [SESSION_IDENTITY_SCOPES.PAIR, SESSION_IDENTITY_PAIR_MAX_CHARS],
      [SESSION_IDENTITY_SCOPES.SESSION, SESSION_IDENTITY_SESSION_MAX_CHARS],
    ] as const) {
      expect(sessionIdentityContentError('😀'.repeat(limit), scope)).toBeNull();
      expect(sessionIdentityContentError('😀'.repeat(limit + 1), scope)).toBe('identity_content_too_large');
    }
  });

  it('enforces the 100k ceiling consistently across all scopes', () => {
    for (const scope of SESSION_IDENTITY_SCOPE_LIST) {
      expect(sessionIdentityContentError('x'.repeat(SESSION_IDENTITY_USER_MAX_CHARS + 1), scope))
        .toBe('identity_content_too_large');
    }
  });

  it('truncates legacy >100k content cleanly on code-point boundaries for sync paths', () => {
    const within = truncateSessionIdentityForSync('  hello  ', SESSION_IDENTITY_SCOPES.PROJECT);
    expect(within).toEqual({ content: 'hello', truncated: false });

    const asciiOver = truncateSessionIdentityForSync('a'.repeat(100_005), SESSION_IDENTITY_SCOPES.PROJECT);
    expect(asciiOver.truncated).toBe(true);
    expect(sessionIdentityContentLength(asciiOver.content)).toBe(100_000);

    const cjkOver = truncateSessionIdentityForSync('中'.repeat(100_010), SESSION_IDENTITY_SCOPES.USER);
    expect(cjkOver.truncated).toBe(true);
    expect(sessionIdentityContentLength(cjkOver.content)).toBe(100_000);

    // Ensure 4-byte emoji surrogate pairs are never split at the 100k boundary.
    const emojiOver = truncateSessionIdentityForSync(`${'a'.repeat(99_999)}😀😀`, SESSION_IDENTITY_SCOPES.PROJECT);
    expect(emojiOver.truncated).toBe(true);
    expect(sessionIdentityContentLength(emojiOver.content)).toBe(100_000);
    expect(emojiOver.content.endsWith('😀')).toBe(true);
    expect(emojiOver.content.isWellFormed()).toBe(true);
    expect(sessionIdentityContentError(emojiOver.content, SESSION_IDENTITY_SCOPES.PROJECT)).toBeNull();
  });

  it('renders the identity block with the exported delimiters providers cut against', () => {
    const rendered = renderSessionIdentityProfiles([
      { scope: 'user', scopeKey: '', content: 'u', contentHash: 'h', revision: 1, updatedAt: 1, source: 'web' },
    ]) ?? '';
    expect(rendered.startsWith(SESSION_IDENTITY_BLOCK_OPEN_TAG)).toBe(true);
    expect(rendered.endsWith(SESSION_IDENTITY_BLOCK_CLOSE_TAG)).toBe(true);
  });

  it('advertises the real limits in the MCP tool contract instead of stale literals', () => {
    const contract = MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.SESSION_IDENTITY_SET];
    const description = JSON.stringify(contract.inputSchema);
    expect(description).toContain(`user scope up to ${SESSION_IDENTITY_USER_MAX_CHARS.toLocaleString('en-US')} characters`);
    expect(description).toContain(`project up to ${SESSION_IDENTITY_PROJECT_MAX_CHARS.toLocaleString('en-US')}`);
    expect(description).toContain(`pair up to ${SESSION_IDENTITY_PAIR_MAX_CHARS.toLocaleString('en-US')}`);
    expect(description).toContain(`session up to ${SESSION_IDENTITY_SESSION_MAX_CHARS.toLocaleString('en-US')} characters`);
    // The previous description advertised limits the code no longer enforced.
    expect(description).not.toContain('40,000');
    expect(description).not.toContain('80,000');
  });
});

describe('identity limit boundaries and normalization', () => {
  const scopes = [
    [SESSION_IDENTITY_SCOPES.USER, SESSION_IDENTITY_USER_MAX_CHARS],
    [SESSION_IDENTITY_SCOPES.PROJECT, SESSION_IDENTITY_PROJECT_MAX_CHARS],
    [SESSION_IDENTITY_SCOPES.PAIR, SESSION_IDENTITY_PAIR_MAX_CHARS],
    [SESSION_IDENTITY_SCOPES.SESSION, SESSION_IDENTITY_SESSION_MAX_CHARS],
  ] as const;

  it.each(scopes)('%s accepts limit-1 and limit, and rejects limit+1', (scope, limit) => {
    expect(sessionIdentityContentError('a'.repeat(limit - 1), scope)).toBeNull();
    expect(sessionIdentityContentError('a'.repeat(limit), scope)).toBeNull();
    expect(sessionIdentityContentError('a'.repeat(limit + 1), scope)).toBe('identity_content_too_large');
  });

  it.each(scopes)('%s counts interior newlines as characters', (scope, limit) => {
    const lines = 'line\n'.repeat(Math.floor(limit / 5));
    const exact = `${lines}${'z'.repeat(limit - Array.from(lines).length)}`;
    expect(Array.from(exact)).toHaveLength(limit);
    expect(sessionIdentityContentError(exact, scope)).toBeNull();
    expect(sessionIdentityContentError(`${exact}\nz`, scope)).toBe('identity_content_too_large');
  });

  it.each(scopes)('%s counts after NFC composition, so decomposed input at the limit is accepted', (scope, limit) => {
    // 'e' + U+0301 is two code points raw but one after NFC.
    const decomposed = 'e\u0301'.repeat(limit);
    expect(Array.from(decomposed)).toHaveLength(limit * 2);
    expect(sessionIdentityContentError(decomposed, scope)).toBeNull();
    expect(sessionIdentityContentError(`${decomposed}e\u0301`, scope)).toBe('identity_content_too_large');
  });

  it.each(scopes)('%s trims surrounding whitespace before counting', (scope, limit) => {
    expect(sessionIdentityContentError(`\n   ${'q'.repeat(limit)}   \n`, scope)).toBeNull();
  });
});

describe('sessionIdentityContentLength is the single authoritative unit', () => {
  it.each([
    ['NFC-decomposed', 'e\u0301'.repeat(3), 3],
    ['surrounding whitespace', ' \n\tabc\n ', 3],
    ['emoji', '😀😀', 2],
    ['CJK with inner newline', '中\n文', 3],
    ['empty after trim', ' \n ', 0],
  ])('%s', (_label, value, expected) => {
    expect(sessionIdentityContentLength(value)).toBe(expected);
  });

  it('agrees with the write gate at limit and limit+1 for decomposed and padded input in every scope', () => {
    for (const scope of SESSION_IDENTITY_SCOPE_LIST) {
      const limit = sessionIdentityMaxChars(scope);
      for (const build of [(n: number) => 'e\u0301'.repeat(n), (n: number) => `  ${'a'.repeat(n)}\n`]) {
        expect(sessionIdentityContentLength(build(limit))).toBe(limit);
        expect(sessionIdentityContentError(build(limit), scope)).toBeNull();
        expect(sessionIdentityContentLength(build(limit + 1))).toBe(limit + 1);
        expect(sessionIdentityContentError(build(limit + 1), scope)).toBe('identity_content_too_large');
      }
    }
  });
});

describe('session identity scope keys', () => {
  it('keys a project identity by the canonical project id, falling back to the project name', () => {
    expect(sessionIdentityProjectKey({ contextNamespace: { projectId: ' github-org/repo ' }, project: 'repo' })).toBe('github-org/repo');
    expect(sessionIdentityProjectKey({ contextNamespace: { projectId: '  ' }, project: ' repo ' })).toBe('repo');
    expect(sessionIdentityProjectKey({ contextNamespace: null, project: 'repo' })).toBe('repo');
    expect(sessionIdentityProjectKey({})).toBe('');
  });

  it('keys a session identity by server and session name', () => {
    expect(sessionIdentitySessionKey('srv-1', 'deck_proj_brain')).toBe('srv-1:deck_proj_brain');
  });

  it('keys a pair identity by the trimmed task id', () => {
    expect(sessionIdentityPairKey('  tsk_abc123  ')).toBe('tsk_abc123');
  });
});

describe('identity-over-lease handle (phase 2)', () => {
  it('round-trips scope and scope key for project, pair, and session scope', () => {
    expect(decodeSessionIdentityDirectHandle(encodeSessionIdentityDirectHandle('project', 'repo-1')))
      .toEqual({ scope: 'project', scopeKey: 'repo-1' });
    expect(decodeSessionIdentityDirectHandle(encodeSessionIdentityDirectHandle('pair', 'tsk_abc123')))
      .toEqual({ scope: 'pair', scopeKey: 'tsk_abc123' });
    expect(decodeSessionIdentityDirectHandle(encodeSessionIdentityDirectHandle('session', 'srv-1:deck_proj_brain')))
      .toEqual({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain' });
  });

  it('round-trips a scope key containing the delimiter character itself, unicode, and an underscore', () => {
    for (const scopeKey of ['a_b_c', 'has:colons:too', '项目/仓库', 'trailing_']) {
      expect(decodeSessionIdentityDirectHandle(encodeSessionIdentityDirectHandle('project', scopeKey)))
        .toEqual({ scope: 'project', scopeKey });
    }
  });

  it('is unaffected by sanitizeUploadFilename -- the upload wire path runs the handle through it as a real filename', () => {
    const handle = encodeSessionIdentityDirectHandle('session', 'srv-1:deck_proj_brain');
    expect(sanitizeUploadFilename(handle)).toBe(handle);
    expect(decodeSessionIdentityDirectHandle(sanitizeUploadFilename(handle))).toEqual({
      scope: 'session', scopeKey: 'srv-1:deck_proj_brain',
    });
  });

  it('survives sanitizeUploadFilename for scope keys that would corrupt an encodeURIComponent-based handle', () => {
    // encodeURIComponent leaves `_`, `.`, `-` unescaped (its unreserved set).
    // sanitizeUploadFilename collapses runs of 2+ underscores, strips a
    // leading `.`/`-`, and strips a trailing `.`/space -- an entirely
    // ordinary scope key (a project id with a double underscore, or one
    // starting/ending with `.`/`-`) would silently decode to the WRONG key
    // after round-tripping through it under the old scheme. Hex output is
    // only 0-9a-f, which can never trigger any of those three rules.
    for (const scopeKey of ['my_app__staging', '.dotfile-project', '-leading-dash', 'trailing.period.']) {
      const handle = encodeSessionIdentityDirectHandle('project', scopeKey);
      const sanitized = sanitizeUploadFilename(handle);
      expect(sanitized).toBe(handle);
      expect(decodeSessionIdentityDirectHandle(sanitized)).toEqual({ scope: 'project', scopeKey });
    }
  });

  it('rejects a handle with no recognized prefix, an unknown scope, or malformed hex', () => {
    expect(decodeSessionIdentityDirectHandle('not-an-identity-handle')).toBeNull();
    expect(decodeSessionIdentityDirectHandle('imcodes-identity-user-')).toBeNull();
    expect(decodeSessionIdentityDirectHandle('imcodes-identity-project-zz')).toBeNull(); // not hex
    expect(decodeSessionIdentityDirectHandle('imcodes-identity-project-abc')).toBeNull(); // odd length
  });
});

describe('canonical vs local-override project identity keys', () => {
  it('distinguishes canonical repository keys from local fallbacks, bare names, and overrides', () => {
    expect(isCanonicalProjectIdentityKey('github.com/im4codes/imcodes')).toBe(true);
    expect(isCanonicalProjectIdentityKey('gitlab.com/group/sub/repo')).toBe(true);
    expect(isCanonicalProjectIdentityKey('local/abc123def456')).toBe(false);
    expect(isCanonicalProjectIdentityKey('local:srv-1:github.com/im4codes/imcodes')).toBe(false);
    expect(isCanonicalProjectIdentityKey('tmp')).toBe(false);
    expect(isCanonicalProjectIdentityKey('')).toBe(false);

    expect(sessionIdentityCanonicalProjectKey({ contextNamespace: { projectId: 'github.com/im4codes/imcodes' } })).toBe('github.com/im4codes/imcodes');
    expect(sessionIdentityCanonicalProjectKey({ contextNamespace: { projectId: 'local/abc123' } })).toBe('');
    expect(sessionIdentityCanonicalProjectKey({ contextNamespace: null })).toBe('');
  });

  it('builds and parses machine-local override keys unambiguously', () => {
    const key = sessionIdentityLocalProjectOverrideKey('srv-a', 'github.com/im4codes/imcodes');
    expect(key).toBe('local:srv-a:github.com/im4codes/imcodes');
    expect(isLocalProjectIdentityOverrideKey(key)).toBe(true);
    expect(isCanonicalProjectIdentityKey(key)).toBe(false);
    expect(parseLocalProjectIdentityOverrideKey(key)).toEqual({
      serverId: 'srv-a',
      projectKey: 'github.com/im4codes/imcodes',
    });
    expect(sessionIdentityLocalProjectOverrideKey('srv-a', key)).toBe(key);
    expect(parseLocalProjectIdentityOverrideKey('local:bad')).toBeNull();
    expect(parseLocalProjectIdentityOverrideKey('github.com/im4codes/imcodes')).toBeNull();
  });
});
