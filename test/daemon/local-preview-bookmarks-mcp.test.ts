import { describe, expect, it, vi } from 'vitest';
import {
  LOCAL_PREVIEW_BOOKMARKS_API_PATH,
  LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL,
  LOCAL_PREVIEW_UI_ENTRY_HINT,
  LOCAL_PREVIEW_UI_ENTRY_PHRASE,
} from '../../shared/local-preview-bookmarks.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import { MCP_ERROR_REASONS } from '../../shared/memory-mcp-errors.js';
import { createLocalPreviewBookmarksMcpToolHandler } from '../../src/daemon/local-preview-bookmarks-mcp-tools.js';

describe('local_preview_bookmarks_manage MCP tool', () => {
  it('lives in the port-forwarding lazy group with Chinese/English discovery aliases and stays out of default active bootstrap', () => {
    const group = MCP_TOOL_GROUPS.find((g) => g.id === 'port-forwarding');
    expect(group?.tools).toContain(LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL);
    expect(group?.aliases).toEqual(expect.arrayContaining(['bookmark', 'bookmarks', 'local preview', '收藏夹', '本地预览']));
    expect(group?.summary).toContain(LOCAL_PREVIEW_UI_ENTRY_PHRASE);
    expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(LOCAL_PREVIEW_BOOKMARKS_MCP_TOOL);
  });

  it('saves with caller serverId fallback, lists, deletes by id or port, and rejects participant turns', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url: String(url), method, body });
      return new Response(
        JSON.stringify({
          ok: true,
          bookmark: { id: 'lpb_1', title: 'Storybook', serverId: 'srv-main', serverNameSnapshot: 'Mini', port: 6006, path: '/', pinned: true, createdAt: 1, updatedAt: 2 },
          bookmarks: [],
          deleted: true,
          revision: 3,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const ownerHandler = createLocalPreviewBookmarksMcpToolHandler(
      { sessionName: 'deck_app_brain', serverId: 'srv-main', isParticipantTurn: false } as never,
      {
        localPreviewBookmarksClientOptions: {
          endpoint: { serverId: 'srv-main', workerUrl: 'https://app.im.codes', token: 'tok-1' },
          fetchImpl: fetchImpl as unknown as typeof fetch,
        },
      },
    );

    const saveRes = await ownerHandler({ action: 'save', title: 'Storybook', port: 6006, pinned: true });
    expect(saveRes).toMatchObject({ status: 'ok', revision: 3, uiEntry: LOCAL_PREVIEW_UI_ENTRY_HINT });
    expect(calls[0]).toEqual({
      url: `https://app.im.codes${LOCAL_PREVIEW_BOOKMARKS_API_PATH}`,
      method: 'POST',
      body: { serverId: 'srv-main', title: 'Storybook', port: 6006, pinned: true },
    });

    const listRes = await ownerHandler({ action: 'list', serverId: 'srv-main' });
    expect(listRes).toMatchObject({ status: 'ok', revision: 3, uiEntry: LOCAL_PREVIEW_UI_ENTRY_HINT });
    expect(calls[1]).toEqual({
      url: `https://app.im.codes${LOCAL_PREVIEW_BOOKMARKS_API_PATH}?serverId=srv-main`,
      method: 'GET',
      body: undefined,
    });

    const delByIdRes = await ownerHandler({ action: 'delete', id: 'lpb_1' });
    expect(delByIdRes).toMatchObject({ status: 'ok', deleted: true, revision: 3 });
    expect('uiEntry' in delByIdRes).toBe(false);
    expect(calls[2]?.url).toBe(`https://app.im.codes${LOCAL_PREVIEW_BOOKMARKS_API_PATH}/lpb_1`);
    expect(calls[2]?.method).toBe('DELETE');

    const delByPortRes = await ownerHandler({ action: 'delete', port: 6006, path: '/docs' });
    expect(delByPortRes).toMatchObject({ status: 'ok', deleted: true, revision: 3 });
    expect('uiEntry' in delByPortRes).toBe(false);
    expect(calls[3]).toEqual({
      url: `https://app.im.codes${LOCAL_PREVIEW_BOOKMARKS_API_PATH}`,
      method: 'DELETE',
      body: { serverId: 'srv-main', port: 6006, path: '/docs' },
    });

    // Participant turn must be denied before any HTTP call.
    const participantHandler = createLocalPreviewBookmarksMcpToolHandler(
      { sessionName: 'deck_shared_w1', serverId: 'srv-main', isParticipantTurn: true } as never,
      {
        localPreviewBookmarksClientOptions: {
          endpoint: { serverId: 'srv-main', workerUrl: 'https://app.im.codes', token: 'tok-1' },
          fetchImpl: fetchImpl as unknown as typeof fetch,
        },
      },
    );
    const denied = await participantHandler({ action: 'list' });
    expect(denied).toMatchObject({ status: 'error', reason: MCP_ERROR_REASONS.SCOPE_FORBIDDEN });
    expect('uiEntry' in denied).toBe(false);
    expect(calls).toHaveLength(4);
  });
});
