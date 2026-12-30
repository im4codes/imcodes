import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_MCP_MAX_ALIASES_PER_GROUP,
  EXTERNAL_MCP_PIPE_PREFIX,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_TRANSPORT,
  normalizeDiscoveryDirPath,
  normalizeExternalMcpInputSchema,
  normalizeExternalMcpToolName,
  redactExternalMcpRegistration,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDirFromInputs,
  resolveExternalMcpEndpoint,
  resolveExternalMcpRegistrationPath,
  validateExternalMcpDescriptor,
  validateExternalMcpRegistration,
} from '../../shared/external-mcp.js';

describe('shared external-mcp-local contract', () => {
  it('resolves discovery dirs across env override, empty disable, Windows, XDG, and HOME', () => {
    expect(resolveExternalMcpDirFromInputs({
      envOverride: '  ',
      homeDir: '/home/alice',
      platform: 'linux',
    })).toBeNull();

    expect(resolveExternalMcpDirFromInputs({
      envOverride: '/tmp/custom-ext///./',
      platform: 'linux',
    })).toBe('/tmp/custom-ext');

    expect(resolveExternalMcpDirFromInputs({
      windowsLocalAppData: 'C:\\Users\\alice\\AppData\\Local',
      platform: 'win32',
    })).toBe('C:\\Users\\alice\\AppData\\Local\\imcodes\\external-mcp');

    expect(resolveExternalMcpDirFromInputs({
      xdgDataHome: '/var/lib/xdg',
      homeDir: '/home/alice',
      platform: 'linux',
    })).toBe('/var/lib/xdg/imcodes/external-mcp');

    expect(resolveExternalMcpDirFromInputs({
      homeDir: '/home/alice',
      platform: 'darwin',
    })).toBe('/home/alice/.local/share/imcodes/external-mcp');

    expect(normalizeDiscoveryDirPath('/tmp/link/.')).toBe('/tmp/link');
    expect(normalizeDiscoveryDirPath('/tmp/link/')).toBe('/tmp/link');
  });

  it('derives endpoints and paths strictly from validated sourceId (blocks traversal)', () => {
    expect(resolveExternalMcpEndpoint('/tmp/ext/', 'demo_1', 'linux')).toBe('/tmp/ext/demo_1.sock');
    expect(resolveExternalMcpEndpoint('C:\\ext', 'demo_1', 'win32')).toBe(`${EXTERNAL_MCP_PIPE_PREFIX}demo_1`);
    expect(resolveExternalMcpDescriptorPath('/tmp/ext', 'demo_1', 'linux')).toBe('/tmp/ext/demo_1.json');
    expect(resolveExternalMcpRegistrationPath('/tmp/ext', 'demo_1', 'linux')).toBe('/tmp/ext/registrations/demo_1.json');

    for (const badId of ['', '../evil', 'a/b', 'UPPER', 'a'.repeat(49), 'foo.bar']) {
      expect(resolveExternalMcpEndpoint('/tmp/ext', badId, 'linux')).toBeNull();
      expect(resolveExternalMcpDescriptorPath('/tmp/ext', badId, 'linux')).toBeNull();
      expect(resolveExternalMcpRegistrationPath('/tmp/ext', badId, 'linux')).toBeNull();
    }
  });

  it('validates descriptor schema matching Rust v1 limits including 12 group aliases', () => {
    const twelveAliases = Array.from({ length: EXTERNAL_MCP_MAX_ALIASES_PER_GROUP }, (_, i) => `alias-${i}`);
    const valid = validateExternalMcpDescriptor({
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sourceId: 'sample_src',
      pid: 12345,
      groupId: 'sample_grp',
      groupSummary: 'Sample tools',
      groupAliases: twelveAliases,
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.groupAliases).toHaveLength(12);
    }

    // Deduplicates aliases case-insensitively and rejects >12 aliases.
    const dedup = validateExternalMcpDescriptor({
      version: 1,
      sourceId: 'sample_src',
      pid: 12345,
      groupId: 'sample_grp',
      groupSummary: 'Sample tools',
      groupAliases: ['Alpha', 'alpha', 'Beta'],
    });
    expect(dedup.ok).toBe(true);
    if (dedup.ok) {
      expect(dedup.value.groupAliases).toEqual(['Alpha', 'Beta']);
    }

    expect(validateExternalMcpDescriptor({
      version: 1,
      sourceId: 'sample_src',
      pid: 12345,
      groupId: 'sample_grp',
      groupSummary: 'Sample tools',
      groupAliases: [...twelveAliases, 'extra'],
    }).ok).toBe(false);

    // Rejects unknown fields (e.g. endpoint injected into descriptor JSON).
    expect(validateExternalMcpDescriptor({
      version: 1,
      sourceId: 'sample_src',
      pid: 12345,
      groupId: 'sample_grp',
      groupSummary: 'Sample tools',
      endpoint: '/tmp/evil.sock',
    }).ok).toBe(false);

    expect(validateExternalMcpDescriptor({
      version: 1,
      sourceId: 'sample_src',
      pid: 0,
      groupId: 'sample_grp',
      groupSummary: 'Sample tools',
    }).ok).toBe(false);
  });

  it('validates declarative stdio/http registrations and redacts all secrets', () => {
    const stdio = validateExternalMcpRegistration({
      version: 1,
      sourceId: 'my_stdio',
      groupId: 'my_group',
      groupSummary: 'Stdio server',
      accessClass: 'view',
      timeoutMs: 15_000,
      transport: {
        type: EXTERNAL_MCP_TRANSPORT.STDIO,
        command: 'node',
        args: ['server.js'],
        env: { API_TOKEN: 'super-secret-value', CUSTOM_KEY: 'abc' },
      },
    });
    expect(stdio.ok).toBe(true);
    if (stdio.ok) {
      const redacted = redactExternalMcpRegistration(stdio.value);
      expect(redacted.transport.type).toBe('stdio');
      if (redacted.transport.type === 'stdio') {
        expect(redacted.transport.env).toEqual({
          API_TOKEN: '[redacted]',
          CUSTOM_KEY: '[redacted]',
        });
      }
      expect(JSON.stringify(redacted)).not.toContain('super-secret-value');
    }

    const http = validateExternalMcpRegistration({
      version: 1,
      sourceId: 'my_http',
      groupId: 'my_group',
      groupSummary: 'HTTP server',
      transport: {
        type: EXTERNAL_MCP_TRANSPORT.HTTP,
        url: 'https://example.invalid/mcp',
        headers: { Authorization: 'Bearer top-secret' },
      },
    });
    expect(http.ok).toBe(true);
    if (http.ok) {
      const redacted = redactExternalMcpRegistration(http.value);
      expect(JSON.stringify(redacted)).not.toContain('top-secret');
      if (redacted.transport.type === 'http') {
        expect(redacted.transport.headers).toEqual({ Authorization: '[redacted]' });
      }
    }

    // Rejects non-http(s) URLs.
    expect(validateExternalMcpRegistration({
      version: 1,
      sourceId: 'bad_url',
      groupId: 'grp',
      groupSummary: 'Bad',
      transport: { type: 'http', url: 'file:///etc/passwd' },
    }).ok).toBe(false);
  });

  it('normalizes arbitrary tool names and input schemas to v1 rules', () => {
    expect(normalizeExternalMcpToolName('valid_name_1')).toBe('valid_name_1');
    expect(normalizeExternalMcpToolName('My-Tool.V2')).toBe('my_tool_v2');
    expect(normalizeExternalMcpToolName('A')).toBe('a_op');
    expect(normalizeExternalMcpToolName(`a${'_'.repeat(70)}`)).toBe('a_op');
    expect(normalizeExternalMcpToolName('123')).toBe('t_123');

    expect(normalizeExternalMcpInputSchema(undefined)).toEqual({ type: 'object', properties: {} });
    expect(normalizeExternalMcpInputSchema({ properties: { x: { type: 'string' } } })).toEqual({
      type: 'object',
      properties: { x: { type: 'string' } },
    });
  });
});
