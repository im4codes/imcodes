import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LIVE_CONTROL_ACTIONS,
  LIVE_CONTROL_API_PATH,
  LIVE_CONTROL_AUDIT_SOURCE_ID,
  LIVE_CONTROL_COMPUTER_USE_PATH,
  LIVE_CONTROL_CONFIG_ERRORS,
  LIVE_CONTROL_CONFIG_PATH,
  LIVE_CONTROL_CONFIG_PREF_KEY,
  LIVE_CONTROL_MAX_ENDPOINT_URL_CHARS,
  LIVE_CONTROL_MAX_PROFILES,
  LIVE_CONTROL_PROVIDER_TYPES,
  LIVE_CONTROL_TARGET_HIGHLIGHT,
  LIVE_CONTROL_TOOL_LIST,
  LIVE_CONTROL_TOOLS,
  LIVE_CONTROL_VIEW_MODES,
  buildLiveControlToolSchemas,
  maskLiveControlApiKey,
  normalizeCoordinateToPhysical,
  parseStoredLiveControlConfig,
  physicalToNormalizedCoordinate,
  sanitizeLiveControlConfigUpdate,
  validateLiveControlEndpointUrl,
} from '../../shared/live-control.js';

describe('shared/live-control contracts and pure helpers', () => {
  it('uses strictly neutral live-control naming with zero omni references', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../shared/live-control.ts'), 'utf8');
    expect(source.toLowerCase()).not.toContain('omni');
    expect(LIVE_CONTROL_API_PATH).toBe('/api/live-control');
    expect(LIVE_CONTROL_COMPUTER_USE_PATH).toBe('/api/live-control/computer-use');
    expect(LIVE_CONTROL_CONFIG_PATH).toBe('/api/live-control/config');
    expect(LIVE_CONTROL_CONFIG_PREF_KEY).toBe('live_control_config_v1');
    expect(LIVE_CONTROL_AUDIT_SOURCE_ID).toBe('live-control-user');
    expect(LIVE_CONTROL_PROVIDER_TYPES).toEqual(['minicpm-o', 'openai-realtime', 'gemini-live', 'custom']);
    expect(LIVE_CONTROL_VIEW_MODES).toEqual(['local', 'single', 'wall_grid', 'carousel', 'chat']);
    expect(LIVE_CONTROL_TARGET_HIGHLIGHT).toEqual(['idle', 'viewing', 'acting']);
  });

  it('defines all 9 flat unified tool schemas strictly compatible with strict function-calling parsers', () => {
    const schemas = buildLiveControlToolSchemas();
    expect(schemas.map((s) => s.name)).toEqual([
      LIVE_CONTROL_TOOLS.LIST_MACHINES,
      LIVE_CONTROL_TOOLS.SWITCH_VIEW,
      LIVE_CONTROL_TOOLS.INSPECT_SCREEN,
      LIVE_CONTROL_TOOLS.OPERATE_MACHINE,
      LIVE_CONTROL_TOOLS.OPERATE_FLEET,
      LIVE_CONTROL_TOOLS.STOP_ACTIONS,
      LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN,
      LIVE_CONTROL_TOOLS.QUERY_TASK_STATUS,
      LIVE_CONTROL_TOOLS.STOP_TASK,
    ]);
    expect(LIVE_CONTROL_TOOL_LIST).toHaveLength(10);
    const chatSchemas = buildLiveControlToolSchemas({ mode: 'chat' });
    expect(chatSchemas.map((s) => s.name)).toEqual([
      LIVE_CONTROL_TOOLS.LIST_MACHINES,
      LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN,
      LIVE_CONTROL_TOOLS.QUERY_TASK_STATUS,
      LIVE_CONTROL_TOOLS.STOP_TASK,
      LIVE_CONTROL_TOOLS.GET_SESSION_HISTORY,
    ]);

    const assertStrictSchemaNode = (node: unknown, path: string, isRoot = false): void => {
      expect(node && typeof node === 'object' && !Array.isArray(node), `${path} must be object`).toBe(true);
      const rec = node as Record<string, unknown>;
      expect('const' in rec, `${path} must not use const`).toBe(false);
      expect('not' in rec, `${path} must not use not`).toBe(false);
      if (isRoot) {
        expect('oneOf' in rec, `${path} root must not use oneOf`).toBe(false);
      }
      if (Array.isArray(rec.oneOf)) {
        for (let i = 0; i < rec.oneOf.length; i += 1) {
          assertStrictSchemaNode(rec.oneOf[i], `${path}.oneOf[${i}]`, false);
        }
      } else {
        expect(typeof rec.type === 'string' && rec.type.length > 0, `${path} must declare type`).toBe(true);
      }
      if (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) {
        for (const [k, v] of Object.entries(rec.properties as Record<string, unknown>)) {
          assertStrictSchemaNode(v, `${path}.properties.${k}`, false);
        }
      }
      if (rec.items !== undefined) {
        assertStrictSchemaNode(rec.items, `${path}.items`, false);
      }
    };

    for (const schema of schemas) {
      assertStrictSchemaNode(schema.parameters, schema.name, true);
    }

    const inspect = schemas.find((s) => s.name === LIVE_CONTROL_TOOLS.INSPECT_SCREEN)!;
    const inspectProps = (inspect.parameters as { properties: Record<string, { type?: string }> }).properties;
    expect(inspectProps.include_ui_tree?.type).toBe('boolean');

    const operate = schemas.find((s) => s.name === LIVE_CONTROL_TOOLS.OPERATE_MACHINE)!;
    const props = (operate.parameters as { properties: Record<string, { type?: string; minimum?: number; maximum?: number; enum?: string[] }> }).properties;
    expect(props.action?.enum).toEqual([...LIVE_CONTROL_ACTIONS]);
    expect(props.x).toMatchObject({ minimum: 0, maximum: 1000 });
    expect(props.y).toMatchObject({ minimum: 0, maximum: 1000 });
    expect(props.end_x).toMatchObject({ minimum: 0, maximum: 1000 });
    expect(props.end_y).toMatchObject({ minimum: 0, maximum: 1000 });
    expect(props.target_text?.type).toBe('string');
    expect(props.element_id?.type).toBe('string');
    expect(props.use_ui_tree?.type).toBe('boolean');

    const fleet = schemas.find((s) => s.name === LIVE_CONTROL_TOOLS.OPERATE_FLEET)!;
    const fleetParams = fleet.parameters as {
      required?: string[];
      properties: {
        batch_steps?: { minItems?: number };
        targets?: { oneOf?: Array<Record<string, unknown>> };
        confirm_token?: unknown;
      };
    };
    expect(fleetParams.required).toEqual(['targets']);
    expect(fleetParams.properties.targets?.oneOf?.[0]).toEqual({ type: 'string', enum: ['all'] });
    expect(fleetParams.properties.batch_steps?.minItems).toBe(1);
    expect(fleetParams.properties.confirm_token).toBeTruthy();

    const dispatch = schemas.find((s) => s.name === LIVE_CONTROL_TOOLS.DISPATCH_TO_BRAIN)!;
    expect((dispatch.parameters as { required?: string[] }).required).toEqual(['instruction']);
  });

  it('converts coordinates bidirectionally across 4K, HiDPI, 1x1, and clamps extreme/non-finite inputs', () => {
    // Standard 4K edges & center
    expect(normalizeCoordinateToPhysical(0, 0, 3840, 2160)).toEqual({ x: 0, y: 0 });
    expect(normalizeCoordinateToPhysical(1000, 1000, 3840, 2160)).toEqual({ x: 3839, y: 2159 });
    const mid = normalizeCoordinateToPhysical(500, 250, 1920, 1080);
    expect(mid).toEqual({ x: 960, y: 270 });
    expect(physicalToNormalizedCoordinate(mid.x, mid.y, 1920, 1080)).toEqual({ x: 500, y: 250 });

    // Clamping extremes
    expect(normalizeCoordinateToPhysical(-1, 1001, 1920, 1080)).toEqual({ x: 0, y: 1079 });
    expect(physicalToNormalizedCoordinate(-50, 9999, 1920, 1080)).toEqual({ x: 0, y: 1000 });

    // Non-finite inputs and degenerate dimensions
    expect(normalizeCoordinateToPhysical(Number.NaN, Number.POSITIVE_INFINITY, 1920, 1080)).toEqual({ x: 0, y: 0 });
    expect(physicalToNormalizedCoordinate(Number.NEGATIVE_INFINITY, Number.NaN, 1920, 1080)).toEqual({ x: 0, y: 0 });
    expect(normalizeCoordinateToPhysical(500, 500, 0, 1080)).toEqual({ x: 0, y: 0 });
    expect(normalizeCoordinateToPhysical(500, 500, 1920, -10)).toEqual({ x: 0, y: 0 });
    expect(normalizeCoordinateToPhysical(500, 500, 1, 1)).toEqual({ x: 0, y: 0 });
    expect(physicalToNormalizedCoordinate(0, 0, 1, 1)).toEqual({ x: 0, y: 0 });
    expect(physicalToNormalizedCoordinate(500, 500, 0, 0)).toEqual({ x: 0, y: 0 });
  });

  it('validates endpoint URLs allowing loopback/LAN ws/wss/http/https while blocking unsafe protocols', () => {
    expect(validateLiveControlEndpointUrl('ws://127.0.0.1:8080/realtime')).toEqual({ ok: true, url: 'ws://127.0.0.1:8080/realtime' });
    expect(validateLiveControlEndpointUrl('ws://localhost:8090/stream')).toEqual({ ok: true, url: 'ws://localhost:8090/stream' });
    expect(validateLiveControlEndpointUrl('wss://192.168.2.71:8443/live')).toEqual({ ok: true, url: 'wss://192.168.2.71:8443/live' });
    expect(validateLiveControlEndpointUrl('http://10.5.0.1:8000/v1')).toEqual({ ok: true, url: 'http://10.5.0.1:8000/v1' });
    expect(validateLiveControlEndpointUrl('https://api.example.com/v1/realtime')).toEqual({ ok: true, url: 'https://api.example.com/v1/realtime' });

    expect(validateLiveControlEndpointUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateLiveControlEndpointUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateLiveControlEndpointUrl('data:text/html,hi').ok).toBe(false);
    expect(validateLiveControlEndpointUrl('ws://127.0.0.1:8080/a\nb').ok).toBe(false);
    expect(validateLiveControlEndpointUrl('').ok).toBe(false);
    expect(validateLiveControlEndpointUrl(`wss://example.com/${'a'.repeat(LIVE_CONTROL_MAX_ENDPOINT_URL_CHARS)}`).ok).toBe(false);
  });

  it('parses stored config defensively and enforces profile limits, preserve/clear API key semantics, and masking', () => {
    expect(parseStoredLiveControlConfig('{broken-json')).toEqual({ activeProfileId: null, profiles: [] });
    expect(parseStoredLiveControlConfig(null)).toEqual({ activeProfileId: null, profiles: [] });

    const existing = parseStoredLiveControlConfig(JSON.stringify({
      activeProfileId: 'p1',
      profiles: [{
        id: 'p1',
        name: 'Local Node',
        provider: 'minicpm-o',
        endpointUrl: 'ws://127.0.0.1:8080/ws',
        model: 'minicpm-o-5.5',
        voice: 'default',
        speed: 1.0,
        apiKeyEncrypted: 'enc:secret-blob',
      }],
    }));
    expect(existing.profiles).toHaveLength(1);
    expect(existing.activeProfileId).toBe('p1');

    // Omitting apiKey preserves existing ciphertext.
    const preserved = sanitizeLiveControlConfigUpdate({
      activeProfileId: 'p1',
      profiles: [{
        id: 'p1',
        name: 'Local Node Updated',
        provider: 'minicpm-o',
        endpointUrl: 'ws://192.168.2.71:8080/ws',
        model: 'minicpm-o-5.5',
      }],
    }, existing);
    expect(preserved.ok).toBe(true);
    if (preserved.ok) {
      expect(preserved.hasNewApiKey).toBe(false);
      expect(preserved.profiles[0]?.preservedApiKeyEncrypted).toBe('enc:secret-blob');
    }

    // clearApiKey wipes ciphertext.
    const cleared = sanitizeLiveControlConfigUpdate({
      profiles: [{
        id: 'p1',
        name: 'Local Node',
        provider: 'minicpm-o',
        endpointUrl: 'ws://127.0.0.1:8080/ws',
        model: 'minicpm-o-5.5',
        clearApiKey: true,
      }],
    }, existing);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.profiles[0]?.preservedApiKeyEncrypted).toBeNull();
      expect(cleared.profiles[0]?.clearApiKey).toBe(true);
    }

    // Submitting a new key marks hasNewApiKey.
    const withNewKey = sanitizeLiveControlConfigUpdate({
      profiles: [{
        id: 'p2',
        name: 'Cloud Realtime',
        provider: 'openai-realtime',
        endpointUrl: 'wss://api.openai.com/v1/realtime',
        model: 'gpt-realtime',
        apiKey: 'sk-test-1234567890',
      }],
    }, existing);
    expect(withNewKey.ok).toBe(true);
    if (withNewKey.ok) {
      expect(withNewKey.hasNewApiKey).toBe(true);
      expect(withNewKey.profiles[0]?.apiKeyToEncrypt).toBe('sk-test-1234567890');
    }

    // Too many profiles rejected.
    const tooMany = sanitizeLiveControlConfigUpdate({
      profiles: Array.from({ length: LIVE_CONTROL_MAX_PROFILES + 1 }, (_, i) => ({
        id: `p-${i}`,
        name: `Profile ${i}`,
        provider: 'custom',
        endpointUrl: `ws://127.0.0.1:${8000 + i}`,
        model: 'custom-model',
      })),
    }, { activeProfileId: null, profiles: [] });
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error).toBe(LIVE_CONTROL_CONFIG_ERRORS.TOO_MANY_PROFILES);

    // Masking never leaks full API key.
    const masked = maskLiveControlApiKey('sk-supersecretvalue9876');
    expect(masked).toBeTruthy();
    expect(masked).not.toContain('supersecretvalue');
  });
});
