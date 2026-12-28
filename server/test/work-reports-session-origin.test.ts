import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  buildUpsertOriginInput,
  decodeSanitizedProjectSlug,
  extractReadableNameFromDir,
  fallbackSessionLabelFromName,
  isRawInternalSessionName,
  isRawSubSessionName,
  needsSessionOriginResolution,
  resolveReadableProjectLabel,
  resolveSessionOriginsBatch,
} from '../src/work-reports/session-origin.js';

describe('work-reports session-origin resolver', () => {
  it('decodes sanitized Unicode slugs safely without mangling ASCII or invalid code points', () => {
    expect(decodeSanitizedProjectSlug('u5bf9_u63a5')).toBe('对接');
    expect(decodeSanitizedProjectSlug('u44f')).toBe('я');
    expect(decodeSanitizedProjectSlug('udf')).toBe('ß');
    expect(decodeSanitizedProjectSlug('ai_u52a9_u624b')).toBe('ai_助手');
    expect(decodeSanitizedProjectSlug('my_app')).toBe('my_app');
    expect(decodeSanitizedProjectSlug('deck_tools')).toBe('deck_tools');
    expect(decodeSanitizedProjectSlug('cd')).toBe('cd');
    expect(decodeSanitizedProjectSlug('ubuntu_test')).toBe('ubuntu_test');
    expect(decodeSanitizedProjectSlug('u41')).toBe('u41');
    expect(decodeSanitizedProjectSlug('u80')).toBe('u80');
    expect(decodeSanitizedProjectSlug('u0041_u0042')).toBe('u0041_u0042');
    expect(decodeSanitizedProjectSlug('ud800')).toBe('ud800');
    expect(decodeSanitizedProjectSlug('u999999')).toBe('u999999');
    expect(decodeSanitizedProjectSlug('')).toBe('');
    expect(decodeSanitizedProjectSlug(null)).toBe('');
  });

  it('produces readable fallbacks for raw deck_* and deck_sub_* session names without mangling deck_tools', () => {
    expect(isRawInternalSessionName('deck_u5bf9_u63a5_brain')).toBe(true);
    expect(isRawInternalSessionName('deck_u5bf9_u63a5_w1')).toBe(true);
    expect(isRawInternalSessionName('deck_sub_pair_auto_123')).toBe(true);
    expect(isRawInternalSessionName('deck_tools')).toBe(false);
    expect(isRawInternalSessionName('Alpha Brain')).toBe(false);
    expect(isRawInternalSessionName('deck_proj_a', 'deck_proj_a')).toBe(true);
    expect(isRawSubSessionName('deck_sub_abc')).toBe(true);
    expect(isRawSubSessionName('deck_cd_brain')).toBe(false);

    expect(extractReadableNameFromDir('/home/k/codes/u5bf9_u63a5/')).toBe('对接');
    expect(extractReadableNameFromDir('/home/k/codes/my-project')).toBe('my-project');
    expect(extractReadableNameFromDir('~')).toBeNull();
    expect(extractReadableNameFromDir('/tmp/deck_sub_xyz')).toBeNull();

    // Missing label prefers directory basename over decoded slug and project_name
    expect(fallbackSessionLabelFromName('deck_u5bf9_u63a5_brain', '/home/k/codes/RealDir', 'IgnoredProj')).toBe('RealDir');
    expect(fallbackSessionLabelFromName('deck_u5bf9_u63a5_brain', null, 'IgnoredProj')).toBe('对接');
    expect(fallbackSessionLabelFromName('deck_u5bf9_u63a5_w1')).toBe('对接 · w1');
    expect(fallbackSessionLabelFromName('deck_cd_brain')).toBe('cd');
    expect(fallbackSessionLabelFromName('deck_deck_tools_brain')).toBe('deck_tools');
    expect(fallbackSessionLabelFromName('deck_sub_pair_auto_abc', '/home/k/codes/demo', 'IgnoredProj')).toBe('demo · sub');
    expect(fallbackSessionLabelFromName('deck_sub_pair_auto_abc', null, null)).toBe('Sub-session');
    expect(fallbackSessionLabelFromName('deck_sub_pair_auto_abc', null, null)?.startsWith('deck_')).toBe(false);
    expect(fallbackSessionLabelFromName(null)).toBeNull();

    expect(resolveReadableProjectLabel('deck_tools')).toBe('deck_tools');
    expect(resolveReadableProjectLabel('u5bf9_u63a5')).toBe('对接');
    expect(resolveReadableProjectLabel('deck_u5bf9_u63a5_brain')).toBe('对接');
    expect(resolveReadableProjectLabel(null, 'deck_u5bf9_u63a5_brain')).toBe('对接');
    expect(resolveReadableProjectLabel(null, null, 'Ops Console')).toBe('Ops Console');
    expect(resolveReadableProjectLabel(null, null, null)).toBe('General');
  });

  it('clears stale origin metadata on rebind/unbind while preserving same-binding partial updates', () => {
    const existing = {
      server_id: 'srv-1',
      server_name: 'AlphaBox',
      session_name: 'deck_alpha_brain',
      session_label: 'Alpha Label',
      project_name: 'alpha',
      project_dir: '/work/alpha',
    };

    // Same-binding partial update preserves existing metadata
    expect(buildUpsertOriginInput(existing, {}, 'srv-1', 'deck_alpha_brain')).toEqual({
      serverId: 'srv-1',
      serverName: 'AlphaBox',
      sessionName: 'deck_alpha_brain',
      sessionLabel: 'Alpha Label',
      projectName: 'alpha',
      projectDir: '/work/alpha',
    });

    // Rebinding serverId + sessionName drops stale serverName/sessionLabel/projectName/projectDir
    expect(buildUpsertOriginInput(existing, {}, 'srv-2', 'deck_beta_brain')).toEqual({
      serverId: 'srv-2',
      serverName: null,
      sessionName: 'deck_beta_brain',
      sessionLabel: null,
      projectName: null,
      projectDir: null,
    });

    // Unbinding sessionName clears sessionLabel while keeping unchanged serverName
    expect(buildUpsertOriginInput(existing, {}, 'srv-1', null)).toEqual({
      serverId: 'srv-1',
      serverName: 'AlphaBox',
      sessionName: null,
      sessionLabel: null,
      projectName: null,
      projectDir: null,
    });

    // Unbinding sessionName clears sessionLabel even when an explicit label is supplied
    expect(buildUpsertOriginInput(existing, { sessionLabel: '旧会话' }, 'srv-1', null)).toEqual({
      serverId: 'srv-1',
      serverName: 'AlphaBox',
      sessionName: null,
      sessionLabel: null,
      projectName: null,
      projectDir: null,
    });

    // Unbinding serverId clears serverName
    expect(buildUpsertOriginInput(existing, {}, null, null)).toEqual({
      serverId: null,
      serverName: null,
      sessionName: null,
      sessionLabel: null,
      projectName: null,
      projectDir: null,
    });
  });

  it('executes zero SQL queries when rows already carry clean serverName and non-deck sessionLabel', async () => {
    const queryMock = vi.fn(async () => []);
    const db = { query: queryMock } as unknown as Database;

    const cleanRow = {
      serverId: 'srv-1',
      serverName: 'AlphaBox',
      sessionName: 'deck_u5bf9_u63a5_brain',
      sessionLabel: '对接总控',
      projectName: '对接',
      projectDir: '/home/k/codes/对接',
    };
    expect(needsSessionOriginResolution(cleanRow)).toBe(false);

    const res = await resolveSessionOriginsBatch(db, [cleanRow]);
    expect(queryMock).not.toHaveBeenCalled();
    expect(res).toEqual([
      {
        serverName: 'AlphaBox',
        sessionLabel: '对接总控',
        projectName: '对接',
        projectDir: '/home/k/codes/对接',
      },
    ]);

    // Legacy row with sessionName=null and stale sessionLabel resolves to sessionLabel=null with zero SQL
    const nullSessionRes = await resolveSessionOriginsBatch(db, [
      {
        serverId: 'srv-1',
        serverName: 'AlphaBox',
        sessionName: null,
        sessionLabel: '旧会话',
        projectName: '对接',
        projectDir: null,
      },
    ]);
    expect(queryMock).not.toHaveBeenCalled();
    expect(nullSessionRes).toEqual([
      {
        serverName: 'AlphaBox',
        sessionLabel: null,
        projectName: '对接',
        projectDir: null,
      },
    ]);
  });

  it('batches lookups with tuple-scoped unnest joins for servers, sub_sessions parent tracing, sessions, and deleted fallback', async () => {
    const executedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const queryMock = vi.fn(async (sql: string, params: unknown[] = []) => {
      executedQueries.push({ sql, params });
      if (sql.includes('FROM servers')) {
        return [{ id: 'srv-1', name: 'k1-srv' }];
      }
      if (sql.includes('FROM sub_sessions')) {
        return [
          {
            server_id: 'srv-1',
            id: 'pair_1',
            label: null,
            type: 'claude-code',
            cwd: '/home/k/codes/subproj',
            parent_session: 'deck_u5bf9_u63a5_brain',
          },
          {
            server_id: 'srv-1',
            id: 'named_2',
            label: 'Release Bot',
            type: 'codex',
            cwd: '/home/k/codes/release',
            parent_session: null,
          },
        ];
      }
      if (sql.includes('FROM sessions')) {
        return [
          {
            server_id: 'srv-1',
            name: 'deck_u5bf9_u63a5_brain',
            label: '对接主控',
            project_name: '对接',
            project_dir: '/home/k/codes/对接',
          },
        ];
      }
      return [];
    });
    const db = { query: queryMock } as unknown as Database;

    const resolved = await resolveSessionOriginsBatch(db, [
      // Raw sub-session tracing back to parent session
      {
        serverId: 'srv-1',
        serverName: null,
        sessionName: 'deck_sub_pair_1',
        sessionLabel: 'deck_sub_pair_1',
        projectName: null,
        projectDir: null,
      },
      // Named sub-session keeps its explicit label
      {
        serverId: 'srv-1',
        serverName: 'k1-srv',
        sessionName: 'deck_sub_named_2',
        sessionLabel: null,
        projectName: null,
        projectDir: null,
      },
      // Direct main session with raw label in DB row
      {
        serverId: 'srv-1',
        serverName: null,
        sessionName: 'deck_u5bf9_u63a5_brain',
        sessionLabel: null,
        projectName: 'u5bf9_u63a5',
        projectDir: null,
      },
      // Deleted session falls back to decoded slug without deck_ prefix
      {
        serverId: 'srv-1',
        serverName: null,
        sessionName: 'deck_u5bf9_u63a5_w1',
        sessionLabel: 'deck_u5bf9_u63a5_w1',
        projectName: null,
        projectDir: null,
      },
    ]);

    // Exactly 1 tuple-scoped unnest batch query per table (servers, sub_sessions, sessions) — zero N+1!
    expect(executedQueries).toHaveLength(3);
    expect(executedQueries[1]!.sql).toContain('JOIN unnest($1::text[], $2::text[])');
    expect(executedQueries[2]!.sql).toContain('JOIN unnest($1::text[], $2::text[])');
    expect(resolved[0]).toEqual({
      serverName: 'k1-srv',
      sessionLabel: '对接主控 · claude-code',
      projectName: '对接',
      projectDir: '/home/k/codes/对接',
    });
    expect(resolved[1]).toEqual({
      serverName: 'k1-srv',
      sessionLabel: 'Release Bot',
      projectName: 'release',
      projectDir: '/home/k/codes/release',
    });
    expect(resolved[2]).toEqual({
      serverName: 'k1-srv',
      sessionLabel: '对接主控',
      projectName: '对接',
      projectDir: '/home/k/codes/对接',
    });
    expect(resolved[3]).toEqual({
      serverName: 'k1-srv',
      sessionLabel: '对接 · w1',
      projectName: '对接',
      projectDir: null,
    });
  });
});
