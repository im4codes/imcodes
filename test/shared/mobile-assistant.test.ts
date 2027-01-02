import { describe, expect, it } from 'vitest';
import {
  MOBILE_ASSISTANT_ALARM_FALLBACK_ERROR_CODES,
  MOBILE_ASSISTANT_ALARM_FALLBACK_KIND,
  MOBILE_ASSISTANT_API_PATH,
  MOBILE_ASSISTANT_COMMAND,
  MOBILE_ASSISTANT_COMMAND_CAPABILITY,
  MOBILE_ASSISTANT_COMMAND_LIST,
  MOBILE_ASSISTANT_ERROR,
  MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION,
  MOBILE_ASSISTANT_LIMITS,
  MOBILE_ASSISTANT_MCP_GROUP_ID,
  MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST,
  MOBILE_ASSISTANT_PUBSUB_CHANNEL,
  MOBILE_ASSISTANT_SYSTEM_GUIDANCE,
  MOBILE_ASSISTANT_WAKE_PUBSUB_CHANNEL,
  MOBILE_ASSISTANT_WAKE_PUSH_TYPE,
  MOBILE_ASSISTANT_WS_MSG,
  buildAlarmFallbackCalendarEventPayload,
  buildAlarmFallbackReminderPayload,
  buildMobileAssistantSessionDeepLink,
  clampMobileAssistantListLimit,
  clampMobileAssistantTimeoutMs,
  exceedsJsonByteLimit,
  isIosVersionBelowAlarmKit,
  isMobileAssistantAlarmFallbackError,
  isMobileAssistantCommand,
  isMobileAssistantCommandPendingWsMessage,
  mergeCachedLocationSameFix,
  normalizeCachedLocation,
  normalizeMobileAssistantPermissionKey,
  normalizeCapabilities,
  normalizeCommandId,
  normalizeDeviceId,
  normalizeMobileAssistantDeepLinkUrl,
  normalizePlatform,
  resolveMobileAssistantAlarmTargetMs,
  resolveMobileAssistantPlace,
  validateMobileAssistantCommandPayload,
} from '../../shared/mobile-assistant.js';
import { MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE, MCP_TOOL_GROUPS } from '../../shared/mcp-tool-discovery.js';
import { DAEMON_TOKEN_ROUTES } from '../../shared/daemon-token-routes.js';
import { formatGeofenceDistanceLabel } from '../../shared/mobile-assistant-geofences.js';
import { MOBILE_ASSISTANT_SMS_API_PATH } from '../../shared/mobile-assistant-sms.js';

describe('shared/mobile-assistant contract', () => {
  it('maps every command to a valid capability and keeps MCP tools lazy-discoverable', () => {
    for (const cmd of MOBILE_ASSISTANT_COMMAND_LIST) {
      expect(isMobileAssistantCommand(cmd)).toBe(true);
      expect(typeof MOBILE_ASSISTANT_COMMAND_CAPABILITY[cmd]).toBe('string');
    }
    expect(isMobileAssistantCommand('unknown.command')).toBe(false);

    const group = MCP_TOOL_GROUPS.find((g) => g.id === MOBILE_ASSISTANT_MCP_GROUP_ID);
    expect(group).toBeDefined();
    expect(group?.tools).toEqual(MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST);
    expect(group?.aliases).toEqual(expect.arrayContaining(['mobile assistant', 'location', 'alarm', 'calendar', 'reminders', '闹钟', '定位', '日历', '提醒事项']));
    for (const toolName of MOBILE_ASSISTANT_MCP_TOOL_NAME_LIST) {
      expect(MCP_TOOL_DISCOVERY_DEFAULT_ACTIVE).not.toContain(toolName);
    }

    // Only devices list and invoke are admitted for FULL daemon tokens; device-side endpoints stay human-only.
    const daemonPaths = DAEMON_TOKEN_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(daemonPaths).toContain(`GET ${MOBILE_ASSISTANT_API_PATH.DEVICES}`);
    expect(daemonPaths).toContain(`POST ${MOBILE_ASSISTANT_API_PATH.INVOKE}`);
    expect(daemonPaths).toContain(`GET ${MOBILE_ASSISTANT_SMS_API_PATH.MESSAGES}`);
    expect(daemonPaths).not.toContain(`POST ${MOBILE_ASSISTANT_SMS_API_PATH.INGEST}`);
    expect(daemonPaths).not.toContain(`POST ${MOBILE_ASSISTANT_SMS_API_PATH.WEBHOOKS}`);
    expect(daemonPaths).not.toContain(`PUT ${MOBILE_ASSISTANT_SMS_API_PATH.FILTER}`);
    expect(daemonPaths).not.toContain(`POST ${MOBILE_ASSISTANT_API_PATH.DEVICES_REGISTER}`);
    expect(daemonPaths).not.toContain(`POST ${MOBILE_ASSISTANT_API_PATH.DEVICES_LOCATION}`);
    expect(daemonPaths).not.toContain(`GET ${MOBILE_ASSISTANT_API_PATH.COMMANDS_PENDING}`);
    expect(MOBILE_ASSISTANT_WAKE_PUSH_TYPE).toBe('mobile_assistant.command');
    expect(MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING).toBe('mobile_assistant.command_pending');
    expect(MOBILE_ASSISTANT_PUBSUB_CHANNEL).toBe('imcodes_mobile_assistant_result');
    expect(MOBILE_ASSISTANT_WAKE_PUBSUB_CHANNEL).toBe('imcodes_mobile_assistant_wake');
  });

  it('clamps timeouts, limits, and validates IDs, platforms, capabilities, and coordinates', () => {
    expect(clampMobileAssistantTimeoutMs(undefined)).toBe(MOBILE_ASSISTANT_LIMITS.DEFAULT_TIMEOUT_MS);
    expect(clampMobileAssistantTimeoutMs(100)).toBe(MOBILE_ASSISTANT_LIMITS.MIN_TIMEOUT_MS);
    expect(clampMobileAssistantTimeoutMs(999_999)).toBe(MOBILE_ASSISTANT_LIMITS.MAX_TIMEOUT_MS);
    expect(clampMobileAssistantTimeoutMs(8_500)).toBe(8_500);

    expect(clampMobileAssistantListLimit(undefined)).toBe(MOBILE_ASSISTANT_LIMITS.DEFAULT_LIST_LIMIT);
    expect(clampMobileAssistantListLimit(0)).toBe(1);
    expect(clampMobileAssistantListLimit(500)).toBe(MOBILE_ASSISTANT_LIMITS.MAX_LIST_LIMIT);
    expect(clampMobileAssistantListLimit(Number.NaN)).toBe(MOBILE_ASSISTANT_LIMITS.DEFAULT_LIST_LIMIT);

    expect(normalizeDeviceId('iphone-16_pro:1')).toBe('iphone-16_pro:1');
    expect(normalizeDeviceId('bad id with spaces')).toBeNull();
    expect(normalizeDeviceId('x'.repeat(MOBILE_ASSISTANT_LIMITS.MAX_DEVICE_ID_CHARS + 1))).toBeNull();
    expect(normalizeCommandId('macmd_abc-123')).toBe('macmd_abc-123');
    expect(normalizeCommandId('../escape')).toBeNull();

    expect(normalizePlatform('iOS')).toBe('ios');
    expect(normalizePlatform('android')).toBe('android');
    expect(normalizePlatform('other')).toBe('other');
    expect(normalizePlatform('windows')).toBeNull();

    // Backward skew: older 5-key payloads omitting newer keys normalize safely to false.
    expect(normalizeCapabilities({ location: true, alarm: true })).toEqual({
      location: true,
      backgroundLocation: false,
      alarm: true,
      calendar: false,
      reminders: false,
      sms: false,
      appNotifications: false,
      actions: false,
    });
    expect(normalizeCapabilities({
      location: true,
      backgroundLocation: true,
      alarm: true,
      calendar: true,
      reminders: true,
    })).toEqual({
      location: true,
      backgroundLocation: true,
      alarm: true,
      calendar: true,
      reminders: true,
      sms: false,
      appNotifications: false,
      actions: false,
    });
    expect(normalizeCapabilities({ location: 'yes' })).toBeNull();

    expect(normalizeCachedLocation({ latitude: 31.2, longitude: 121.5, timestampMs: 1_000 })).toEqual({
      latitude: 31.2,
      longitude: 121.5,
      timestampMs: 1_000,
    });
    expect(normalizeCachedLocation({
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 1_000,
      locality: '  Hangzhou  ',
      address: '  浙江省杭州市西湖区文一西路969号  ',
    })).toEqual({
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 1_000,
      locality: 'Hangzhou',
      address: '浙江省杭州市西湖区文一西路969号',
    });
    // Empty, non-string, or >300-char place strings never reject valid coordinates.
    const longAddr = 'A'.repeat(MOBILE_ASSISTANT_LIMITS.MAX_LOCATION_TEXT_CHARS + 50);
    expect(normalizeCachedLocation({
      latitude: 30.2,
      longitude: 120.1,
      timestampMs: 2_000,
      locality: 12345,
      address: longAddr,
    })).toEqual({
      latitude: 30.2,
      longitude: 120.1,
      timestampMs: 2_000,
      address: 'A'.repeat(MOBILE_ASSISTANT_LIMITS.MAX_LOCATION_TEXT_CHARS),
    });
    expect(normalizeCachedLocation({
      latitude: 30.2,
      longitude: 120.1,
      timestampMs: 2_000,
      locality: '   ',
      address: '',
    })).toEqual({
      latitude: 30.2,
      longitude: 120.1,
      timestampMs: 2_000,
    });
    expect(resolveMobileAssistantPlace({ locality: 'Hangzhou', address: '浙江省杭州市西湖区文一西路969号' })).toBe('浙江省杭州市西湖区文一西路969号');
    expect(resolveMobileAssistantPlace({ locality: 'Hangzhou', address: '  ' })).toBe('Hangzhou');
    expect(resolveMobileAssistantPlace({ locality: null, address: null })).toBeUndefined();
    expect(normalizeCachedLocation({ latitude: 91, longitude: 0 })).toBeNull();
    expect(normalizeCachedLocation({ latitude: 0, longitude: -181 })).toBeNull();
    expect(exceedsJsonByteLimit({ a: 'x'.repeat(100) }, 50)).toBe(true);
    expect(exceedsJsonByteLimit({ a: 'ok' }, 50)).toBe(false);
  });

  it('validates command payloads and WS pending message shapes', () => {
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.LOCATION_GET_CURRENT, {})).toEqual({ ok: true, payload: {} });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { hour: 7, minute: 30, weekdays: [1, 2, 1] })).toEqual({
      ok: true,
      payload: { hour: 7, minute: 30, weekdays: [1, 2] },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { hour: 7 }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { label: 'missing time' }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { durationSeconds: 0.5 }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { durationSeconds: 0 }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { durationSeconds: -5 }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, { durationSeconds: 1 })).toEqual({
      ok: true,
      payload: { durationSeconds: 1 },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CANCEL, {}).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT, {
      title: 'Standup',
      startIso: '2026-12-31T09:00:00Z',
      endIso: '2026-12-31T08:00:00Z',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT, {
      title: 'Standup',
      startIso: '2026-12-31T09:00:00Z',
      endIso: '2026-12-31T09:30:00Z',
      alarmOffsetMinutes: -10,
    }).ok).toBe(true);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-42',
      title: 'Updated Standup',
    })).toEqual({ ok: true, payload: { id: 'ev-42', title: 'Updated Standup' } });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-42',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-42',
      startIso: '2026-12-31T10:00:00Z',
      endIso: '2026-12-31T09:00:00Z',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_COMPLETE, { id: 'rem-1' })).toEqual({
      ok: true,
      payload: { id: 'rem-1', completed: true },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE, { title: 'Buy milk', priority: 5 }).ok).toBe(true);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE, { title: 'Bad priority', priority: 10 }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.SMS_LIST, {
      sinceId: 'sms-10',
      sinceMs: 1_000,
      untilMs: 2_000,
      sender: '95555',
      query: '入账',
      limit: 50,
      includeOtp: false,
    })).toEqual({
      ok: true,
      payload: {
        limit: 50,
        sinceId: 'sms-10',
        sinceMs: 1_000,
        untilMs: 2_000,
        sender: '95555',
        query: '入账',
        includeOtp: false,
      },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.SMS_LIST, {
      sinceMs: 5_000,
      untilMs: 4_000,
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.SMS_LIST, {
      includeOtp: 'yes',
    }).ok).toBe(false);

    expect(isMobileAssistantCommandPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'macmd_1',
      deviceId: 'dev_1',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 5_000,
    })).toBe(true);
    expect(isMobileAssistantCommandPendingWsMessage({
      type: MOBILE_ASSISTANT_WS_MSG.COMMAND_PENDING,
      commandId: 'bad id',
      deviceId: 'dev_1',
      command: MOBILE_ASSISTANT_COMMAND.ALARM_LIST,
      expiresAt: Date.now() + 5_000,
    })).toBe(false);
  });

  it('builds and strictly validates deep-link URLs for calendar events and reminders', () => {
    expect(buildMobileAssistantSessionDeepLink({
      serverId: 'srv-1',
      sessionName: 'deck_proj_brain',
    })).toBe('imcodes://session/deck_proj_brain?serverId=srv-1');

    // Special chars, Chinese, spaces, and slashes are URI-encoded cleanly.
    const special = buildMobileAssistantSessionDeepLink({
      serverId: 'srv 北京/1',
      sessionName: '会话 A+B&C',
    });
    expect(special).toBe(
      `imcodes://session/${encodeURIComponent('会话 A+B&C')}?serverId=${encodeURIComponent('srv 北京/1')}`,
    );

    // Missing, whitespace-padded, >256, path-normalizing, lone-surrogate, or control-char inputs return null.
    expect(buildMobileAssistantSessionDeepLink({ serverId: '', sessionName: 'deck_a' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: '  ' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: ' srv-1', sessionName: 'deck_a' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: 'deck_a ' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv\n1', sessionName: 'deck_a' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: '.' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: '..' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: 'bad\ud800' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 's'.repeat(257), sessionName: 'deck_a' })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 'srv-1', sessionName: 'a'.repeat(257) })).toBeNull();
    expect(buildMobileAssistantSessionDeepLink({ serverId: 's'.repeat(256), sessionName: 'a'.repeat(20) })).toBeTruthy();

    // Allowlist permits only hierarchical imcodes:// and https:// with no implicit trimming.
    expect(normalizeMobileAssistantDeepLinkUrl('imcodes://session/deck_a?serverId=srv-1')).toBe(
      'imcodes://session/deck_a?serverId=srv-1',
    );
    expect(normalizeMobileAssistantDeepLinkUrl('https://app.im.codes/open?session=deck_a&serverId=srv-1')).toBe(
      'https://app.im.codes/open?session=deck_a&serverId=srv-1',
    );
    for (const bad of [
      'http://app.im.codes/open?session=deck_a',
      'https:example.org',
      'imcodes:session/not-hierarchical',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'intent://scan/#Intent;scheme=zxing;end',
      'https://user:pass@app.im.codes/open',
      'https://@app.im.codes/open',
      'imcodes://session/a\r\nb',
      'https://example.org/\r\n',
      '\nhttps://example.org/',
      ' https://example.org/',
      'https://example.org/ ',
      'imcodes://session/has space',
      '\r\n',
      '   ',
      `https://app.im.codes/${'a'.repeat(MOBILE_ASSISTANT_LIMITS.MAX_URL_CHARS)}`,
      '',
    ]) {
      expect(normalizeMobileAssistantDeepLinkUrl(bad)).toBeNull();
    }

    // Payload validation accepts valid url, rejects invalid/CRLF url, and allows explicit "" or null clear on update_event.
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT, {
      title: 'Sync',
      startIso: '2026-12-31T09:00:00Z',
      endIso: '2026-12-31T09:30:00Z',
      url: 'imcodes://session/deck_a?serverId=srv-1',
    })).toEqual({
      ok: true,
      payload: {
        title: 'Sync',
        startIso: '2026-12-31T09:00:00Z',
        endIso: '2026-12-31T09:30:00Z',
        url: 'imcodes://session/deck_a?serverId=srv-1',
      },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT, {
      title: 'Sync',
      startIso: '2026-12-31T09:00:00Z',
      endIso: '2026-12-31T09:30:00Z',
      url: 'javascript:alert(1)',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT, {
      title: 'Sync',
      startIso: '2026-12-31T09:00:00Z',
      endIso: '2026-12-31T09:30:00Z',
      url: 'https://example.org/\r\n',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-1',
      url: 'https://app.im.codes/open?session=deck_b',
    })).toEqual({
      ok: true,
      payload: { id: 'ev-1', url: 'https://app.im.codes/open?session=deck_b' },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-1',
      url: '',
    })).toEqual({
      ok: true,
      payload: { id: 'ev-1', url: '' },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-1',
      url: null,
    })).toEqual({
      ok: true,
      payload: { id: 'ev-1', url: '' },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-1',
      url: '\r\n',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_UPDATE_EVENT, {
      id: 'ev-1',
      url: '   ',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE, {
      title: 'Check deploy',
      url: 'imcodes://session/deck_a?serverId=srv-1',
    })).toEqual({
      ok: true,
      payload: { title: 'Check deploy', url: 'imcodes://session/deck_a?serverId=srv-1' },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE, {
      title: 'Bad url',
      url: 'file:///tmp/x',
    }).ok).toBe(false);
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE, {
      title: 'CRLF url',
      url: '\nhttps://example.org/',
    }).ok).toBe(false);

    // Alarm create accepts valid deep links and rejects invalid/malformed URLs.
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, {
      durationSeconds: 300,
      label: 'Check deploy',
      url: 'imcodes://session/deck_a?serverId=srv-1',
    })).toEqual({
      ok: true,
      payload: {
        durationSeconds: 300,
        label: 'Check deploy',
        url: 'imcodes://session/deck_a?serverId=srv-1',
      },
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, {
      hour: 9,
      minute: 0,
      url: 'https://app.im.codes/open?session=deck_a',
    }).ok).toBe(true);
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'https://u:p@example.com', 'https://example.com/\r\n', '   ', 123]) {
      expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.ALARM_CREATE, {
        durationSeconds: 60,
        url: bad,
      }).ok).toBe(false);
    }

    // System prompt guidance clearly distinguishes AI cron vs user calendar/reminders vs loud alarm.
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('cron_create');
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('mobile_calendar_manage');
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('mobile_alarm_manage');
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('mobile_sms_read');
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('group:mobile-assistant');
  });

  it('merges cached location place metadata only for the exact same fix', () => {
    const existing = {
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 1_000,
      locality: 'Hangzhou',
      address: '浙江省杭州市西湖区文一西路969号',
    };

    // Pure coordinates or blank/invalid address on the exact same fix keep existing place metadata.
    expect(mergeCachedLocationSameFix(existing, {
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 1_000,
    })).toEqual(existing);

    // City-only update on the exact same fix keeps existing full street address while updating locality.
    expect(mergeCachedLocationSameFix(existing, {
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 1_000,
      locality: '杭州市',
      address: '   ',
    })).toEqual({
      ...existing,
      locality: '杭州市',
    });

    // Different coordinates at the same timestamp never inherit old place metadata.
    expect(mergeCachedLocationSameFix(existing, {
      latitude: 31.2304,
      longitude: 121.4737,
      timestampMs: 1_000,
    })).toEqual({
      latitude: 31.2304,
      longitude: 121.4737,
      timestampMs: 1_000,
    });

    // Newer timestamp never inherits old place metadata.
    expect(mergeCachedLocationSameFix(existing, {
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 2_000,
      locality: 'Shanghai',
    })).toEqual({
      latitude: 30.2741,
      longitude: 120.1551,
      timestampMs: 2_000,
      locality: 'Shanghai',
    });

    // iOS snake_case permission keys normalize to canonical camelCase locale/readiness keys.
    expect(normalizeMobileAssistantPermissionKey('authorized_always')).toBe('authorizedAlways');
    expect(normalizeMobileAssistantPermissionKey('authorized_when_in_use')).toBe('authorizedWhenInUse');
    expect(normalizeMobileAssistantPermissionKey('write_only')).toBe('writeOnly');
    expect(normalizeMobileAssistantPermissionKey('not_determined')).toBe('notDetermined');
    expect(normalizeMobileAssistantPermissionKey('granted')).toBe('granted');
    expect(normalizeMobileAssistantPermissionKey(undefined)).toBe('');

    // Distance formatter handles meters, rounding boundary, km, and invalid inputs cleanly.
    expect(formatGeofenceDistanceLabel(0)).toBe('0m');
    expect(formatGeofenceDistanceLabel(300)).toBe('300m');
    expect(formatGeofenceDistanceLabel(999.6)).toBe('1.0km');
    expect(formatGeofenceDistanceLabel(1_240)).toBe('1.2km');
    expect(formatGeofenceDistanceLabel(125_400)).toBe('125km');
    expect(formatGeofenceDistanceLabel(-1)).toBe('');
    expect(formatGeofenceDistanceLabel(Number.NaN)).toBe('');
  });

  it('detects iOS < 26 AlarmKit unavailability and builds validated reminder/calendar fallback payloads', () => {
    expect(MOBILE_ASSISTANT_IOS_ALARMKIT_MIN_MAJOR_VERSION).toBe(26);
    expect(MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE).toBe('alarmkit_unavailable');
    expect(MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED).toBe('permission_denied');
    expect(MOBILE_ASSISTANT_ALARM_FALLBACK_KIND).toEqual({
      REMINDER: 'reminder',
      CALENDAR_EVENT: 'calendar_event',
    });

    // iOS version detection.
    expect(isIosVersionBelowAlarmKit('ios', '18.5')).toBe(true);
    expect(isIosVersionBelowAlarmKit('iOS', '17.4.1')).toBe(true);
    expect(isIosVersionBelowAlarmKit('ios', '18')).toBe(true);
    expect(isIosVersionBelowAlarmKit('ios', '25.9')).toBe(true);
    expect(isIosVersionBelowAlarmKit('ios', '26.0')).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', '26.1')).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', '27')).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', '0.9')).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', '')).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', null)).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', 'abc')).toBe(false);
    expect(isIosVersionBelowAlarmKit('ios', 'iOS 18.5')).toBe(false);
    expect(isIosVersionBelowAlarmKit('android', '15')).toBe(false);
    expect(isIosVersionBelowAlarmKit('other', '12.0')).toBe(false);

    // Fallback error classification.
    expect(MOBILE_ASSISTANT_ALARM_FALLBACK_ERROR_CODES).toEqual([
      MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE,
      MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED,
      MOBILE_ASSISTANT_ERROR.UNSUPPORTED_PLATFORM,
      MOBILE_ASSISTANT_ERROR.PERMISSION_DENIED,
    ]);
    for (const code of MOBILE_ASSISTANT_ALARM_FALLBACK_ERROR_CODES) {
      expect(isMobileAssistantAlarmFallbackError(code)).toBe(true);
    }
    for (const code of [
      MOBILE_ASSISTANT_ERROR.DEVICE_TIMEOUT,
      MOBILE_ASSISTANT_ERROR.INVALID_REQUEST,
      MOBILE_ASSISTANT_ERROR.NO_DEVICE_REGISTERED,
      MOBILE_ASSISTANT_ERROR.COMMAND_EXPIRED,
      MOBILE_ASSISTANT_ERROR.FORBIDDEN,
      null,
      undefined,
    ]) {
      expect(isMobileAssistantAlarmFallbackError(code)).toBe(false);
    }

    // Target timestamp resolution across fixed, countdown, and relative edge cases.
    // 2027-01-06 02:30:00Z === 2027-01-06 10:30:00 Asia/Shanghai (Wednesday).
    const nowMs = Date.parse('2027-01-06T02:30:00.000Z');
    const shanghaiTz = 'Asia/Shanghai';
    expect(resolveMobileAssistantAlarmTargetMs({ fireAtMs: 1_800_000_000_123 }, nowMs)).toBe(1_800_000_000_123);
    expect(resolveMobileAssistantAlarmTargetMs({ durationSeconds: 300 }, nowMs)).toBe(nowMs + 300_000);
    expect(
      resolveMobileAssistantAlarmTargetMs({ durationSeconds: MOBILE_ASSISTANT_LIMITS.MAX_COUNTDOWN_SECONDS }, nowMs),
    ).toBe(nowMs + MOBILE_ASSISTANT_LIMITS.MAX_COUNTDOWN_SECONDS * 1_000);
    expect(
      resolveMobileAssistantAlarmTargetMs({ durationSeconds: MOBILE_ASSISTANT_LIMITS.MAX_COUNTDOWN_SECONDS + 1 }, nowMs),
    ).toBeNull();

    // Missing or invalid timezone never silently uses the daemon host's local timezone.
    expect(resolveMobileAssistantAlarmTargetMs({ hour: 23, minute: 59 }, nowMs)).toBeNull();
    expect(resolveMobileAssistantAlarmTargetMs({ hour: 23, minute: 59 }, nowMs, 'Not/A_Zone')).toBeNull();
    expect(buildAlarmFallbackReminderPayload({ hour: 23, minute: 59 }, { nowMs })).toBeNull();
    expect(buildAlarmFallbackCalendarEventPayload({ hour: 23, minute: 59 }, { nowMs })).toBeNull();

    // Same-day 23:59 Asia/Shanghai === 2027-01-06T15:59:00.000Z.
    expect(
      new Date(resolveMobileAssistantAlarmTargetMs({ hour: 23, minute: 59 }, nowMs, shanghaiTz)!).toISOString(),
    ).toBe('2027-01-06T15:59:00.000Z');

    // Next-day 00:00 Asia/Shanghai === 2027-01-06T16:00:00.000Z.
    expect(
      new Date(resolveMobileAssistantAlarmTargetMs({ hour: 0, minute: 0 }, nowMs, shanghaiTz)!).toISOString(),
    ).toBe('2027-01-06T16:00:00.000Z');

    // Weekdays wrap across week boundary (Wed -> Sun/Mon in Asia/Shanghai => Sun Jan 10 07:15+08 === Jan 9 23:15Z).
    expect(
      new Date(resolveMobileAssistantAlarmTargetMs({ hour: 7, minute: 15, weekdays: [0, 1] }, nowMs, shanghaiTz)!).toISOString(),
    ).toBe('2027-01-09T23:15:00.000Z');

    // Cross-weekday timezone boundary regression: 2027-01-02T22:00Z is Sat in UTC but Sun 06:00 in Asia/Shanghai.
    const crossDayNowMs = Date.parse('2027-01-02T22:00:00.000Z');
    const crossDayRem = buildAlarmFallbackReminderPayload(
      { label: 'Sunday Wake', hour: 7, minute: 0, weekdays: [0] },
      { nowMs: crossDayNowMs, timeZone: shanghaiTz, fallbackReason: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE },
    );
    const crossDayCal = buildAlarmFallbackCalendarEventPayload(
      { label: 'Sunday Wake', hour: 7, minute: 0, weekdays: [0] },
      { nowMs: crossDayNowMs, timeZone: shanghaiTz, fallbackReason: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE },
    );
    expect(crossDayRem?.dueIso).toBe('2027-01-02T23:00:00.000Z');
    expect(crossDayCal?.startIso).toBe('2027-01-02T23:00:00.000Z');
    expect(crossDayCal?.endIso).toBe('2027-01-02T23:15:00.000Z');

    // DST spring-forward gap (America/New_York 2027-03-14 jumps 02:00 EST -> 03:00 EDT).
    // 02:30 must shift forward to 03:30 EDT (07:30Z), never backward to 01:30 EST (06:30Z).
    const nyTz = 'America/New_York';
    const dstGapBefore = Date.parse('2027-03-14T05:30:00.000Z');
    const dstGapRem = buildAlarmFallbackReminderPayload(
      { label: 'DST Gap', hour: 2, minute: 30 },
      { nowMs: dstGapBefore, timeZone: nyTz, fallbackReason: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE },
    );
    const dstGapCal = buildAlarmFallbackCalendarEventPayload(
      { label: 'DST Gap', hour: 2, minute: 30 },
      { nowMs: dstGapBefore, timeZone: nyTz, fallbackReason: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE },
    );
    expect(dstGapRem?.dueIso).toBe('2027-03-14T07:30:00.000Z');
    expect(dstGapCal?.startIso).toBe('2027-03-14T07:30:00.000Z');
    expect(dstGapCal?.endIso).toBe('2027-03-14T07:45:00.000Z');
    expect(new Date(resolveMobileAssistantAlarmTargetMs({ hour: 2, minute: 30 }, Date.parse('2027-03-14T07:15:00.000Z'), nyTz)!).toISOString()).toBe('2027-03-14T07:30:00.000Z');
    expect(new Date(resolveMobileAssistantAlarmTargetMs({ hour: 2, minute: 30 }, Date.parse('2027-03-14T08:00:00.000Z'), nyTz)!).toISOString()).toBe('2027-03-15T06:30:00.000Z');

    // DST fall-back ambiguous hour (America/New_York 2027-11-07 01:30 occurs at 05:30Z EDT and 06:30Z EST).
    expect(new Date(resolveMobileAssistantAlarmTargetMs({ hour: 1, minute: 30 }, Date.parse('2027-11-07T04:00:00.000Z'), nyTz)!).toISOString()).toBe('2027-11-07T05:30:00.000Z');
    expect(new Date(resolveMobileAssistantAlarmTargetMs({ hour: 1, minute: 30 }, Date.parse('2027-11-07T06:00:00.000Z'), nyTz)!).toISOString()).toBe('2027-11-07T06:30:00.000Z');

    // Out-of-range Date timestamps never throw RangeError.
    const maxDateMs = 8_640_000_000_000_000;
    for (const badMs of [maxDateMs + 1, Number.MAX_SAFE_INTEGER, -1]) {
      expect(resolveMobileAssistantAlarmTargetMs({ fireAtMs: badMs }, nowMs)).toBeNull();
      expect(buildAlarmFallbackReminderPayload({ fireAtMs: badMs }, { nowMs })).toBeNull();
      expect(buildAlarmFallbackCalendarEventPayload({ fireAtMs: badMs }, { nowMs })).toBeNull();
    }
    // Exact maxDateMs can construct a reminder, while calendar endIso (+15m) exceeds Date bounds and returns null.
    expect(buildAlarmFallbackReminderPayload({ fireAtMs: maxDateMs }, { nowMs })?.dueIso).toBe(new Date(maxDateMs).toISOString());
    expect(buildAlarmFallbackCalendarEventPayload({ fireAtMs: maxDateMs }, { nowMs })).toBeNull();
    expect(resolveMobileAssistantAlarmTargetMs({ durationSeconds: 60 }, maxDateMs - 30_000)).toBeNull();

    expect(resolveMobileAssistantAlarmTargetMs({ hour: 7, minute: 15, weekdays: [99] }, nowMs, shanghaiTz)).toBeNull();
    expect(resolveMobileAssistantAlarmTargetMs({ label: 'No schedule' }, nowMs, shanghaiTz)).toBeNull();

    // Validated reminder and calendar fallback payloads preserve deep links and stay bounded.
    const url = 'imcodes://session/deck_proj_brain?serverId=srv-1';
    const remPayload = buildAlarmFallbackReminderPayload(
      { label: 'Morning Standup', hour: 9, minute: 0, weekdays: [1, 3, 5], url },
      { nowMs, timeZone: shanghaiTz, fallbackReason: MOBILE_ASSISTANT_ERROR.ALARMKIT_UNAVAILABLE },
    );
    expect(remPayload).not.toBeNull();
    expect(remPayload).toMatchObject({
      title: 'Morning Standup',
      priority: 1,
      url,
    });
    expect(String(remPayload?.notes)).toContain('alarmkit_unavailable');
    expect(String(remPayload?.notes)).toContain('Asia/Shanghai');
    expect(String(remPayload?.notes)).toContain('Mon, Wed, Fri');
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.REMINDERS_CREATE, remPayload).ok).toBe(true);

    const calPayload = buildAlarmFallbackCalendarEventPayload(
      { durationSeconds: 600, url },
      { nowMs, fallbackReason: MOBILE_ASSISTANT_ERROR.CAPABILITY_DISABLED },
    );
    expect(calPayload).not.toBeNull();
    expect(calPayload).toMatchObject({
      title: 'Alarm Reminder',
      startIso: new Date(nowMs + 600_000).toISOString(),
      endIso: new Date(nowMs + 600_000 + 15 * 60_000).toISOString(),
      alarmOffsetMinutes: 0,
      url,
    });
    expect(validateMobileAssistantCommandPayload(MOBILE_ASSISTANT_COMMAND.CALENDAR_CREATE_EVENT, calPayload).ok).toBe(true);

    // Guidance notes AlarmKit fallback and avoids misleading iOS < 26 users.
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('AlarmKit');
    expect(MOBILE_ASSISTANT_SYSTEM_GUIDANCE).toContain('iOS < 26');
  });
});
