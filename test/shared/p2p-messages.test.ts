import { describe, expect, it } from 'vitest';
import {
  P2P_BRIDGE_ERROR_CODES,
  P2P_CAPABILITY_FRESHNESS_TTL_MS,
  P2P_MESSAGE_REGISTRY,
  P2P_MSG,
  isP2pRequestId,
  parseP2pMessageType,
  requiresP2pRequestId,
} from '../../shared/p2p-messages.js';
import { P2P_CONFIG_MSG } from '../../shared/p2p-config-events.js';

describe('p2p messages protocol', () => {
  it('exposes stable bridge and freshness constants', () => {
    expect(P2P_CAPABILITY_FRESHNESS_TTL_MS).toBe(30_000);
    expect(P2P_BRIDGE_ERROR_CODES.PENDING_LIMIT_EXCEEDED).toBe('p2p_pending_limit_exceeded');
  });

  it('parses known p2p messages and drops unknown p2p.* and legacy p2p_workflow.* messages', () => {
    expect(parseP2pMessageType(P2P_MSG.STATUS)).toMatchObject({
      kind: 'known',
      descriptor: {
        allowedIngress: ['browser'],
        requestScoped: true,
        broadcastAllowed: false,
        expectedResponseType: P2P_MSG.STATUS_RESPONSE,
        serverHandling: 'forward_to_daemon',
      },
    });
    expect(parseP2pMessageType(P2P_MSG.RUN_COMPLETE)).toMatchObject({
      kind: 'known',
      descriptor: {
        allowedIngress: ['daemon'],
        serverHandling: 'persist_run_and_broadcast',
        browserDelivery: 'broadcast',
      },
    });
    expect(parseP2pMessageType('p2p.future_message')).toEqual({
      kind: 'drop',
      diagnosticCode: 'unknown_p2p_message',
      reason: 'unknown_p2p_message',
    });
    expect(parseP2pMessageType('p2p_workflow.legacy_event')).toEqual({
      kind: 'drop',
      diagnosticCode: 'unknown_p2p_message',
      reason: 'unknown_p2p_message',
    });
    expect(parseP2pMessageType('other.event')).toEqual({
      kind: 'drop',
      diagnosticCode: 'unknown_p2p_message',
      reason: 'not_p2p_message',
    });
  });

  it('requires bounded ascii request ids for request-scoped messages', () => {
    expect(requiresP2pRequestId(P2P_MSG.STATUS)).toBe(true);
    expect(requiresP2pRequestId(P2P_MSG.RUN_UPDATE)).toBe(false);
    expect(isP2pRequestId('req_123')).toBe(true);
    expect(isP2pRequestId('')).toBe(false);
    expect(isP2pRequestId('é')).toBe(false);
    expect(isP2pRequestId('x'.repeat(128))).toBe(true);
    expect(isP2pRequestId('x'.repeat(129))).toBe(false);
  });

  it('registers p2p.config.save and save_response under category config and discussion messages under category discussion', () => {
    expect(P2P_MESSAGE_REGISTRY[P2P_CONFIG_MSG.SAVE]).toBeDefined();
    expect(P2P_MESSAGE_REGISTRY[P2P_CONFIG_MSG.SAVE_RESPONSE]).toBeDefined();
    expect(parseP2pMessageType(P2P_CONFIG_MSG.SAVE)).toMatchObject({
      kind: 'known',
      descriptor: {
        type: P2P_CONFIG_MSG.SAVE,
        category: 'config',
        allowedIngress: ['browser'],
        serverHandling: 'forward_to_daemon',
        browserDelivery: 'none',
        expectedResponseType: P2P_CONFIG_MSG.SAVE_RESPONSE,
        requestScoped: true,
        response: false,
        broadcastAllowed: false,
      },
    });
    expect(parseP2pMessageType(P2P_CONFIG_MSG.SAVE_RESPONSE)).toMatchObject({
      kind: 'known',
      descriptor: {
        type: P2P_CONFIG_MSG.SAVE_RESPONSE,
        category: 'config',
        allowedIngress: ['daemon'],
        serverHandling: 'singlecast_response',
        browserDelivery: 'singlecast',
        responseTo: P2P_CONFIG_MSG.SAVE,
        requestScoped: true,
        response: true,
        broadcastAllowed: false,
      },
    });
    for (const descriptor of Object.values(P2P_MESSAGE_REGISTRY)) {
      expect(['discussion', 'config']).toContain(descriptor.category);
    }
    expect(P2P_MESSAGE_REGISTRY[P2P_CONFIG_MSG.SAVE].category).toBe('config');
    expect(P2P_MESSAGE_REGISTRY[P2P_CONFIG_MSG.SAVE_RESPONSE].category).toBe('config');
    expect(P2P_MESSAGE_REGISTRY[P2P_MSG.STATUS].category).toBe('discussion');
    expect(P2P_MESSAGE_REGISTRY[P2P_MSG.RUN_UPDATE].category).toBe('discussion');
    expect(P2P_MESSAGE_REGISTRY[P2P_MSG.DAEMON_HELLO].category).toBe('discussion');
    expect(requiresP2pRequestId(P2P_CONFIG_MSG.SAVE)).toBe(true);
    expect(requiresP2pRequestId(P2P_CONFIG_MSG.SAVE_RESPONSE)).toBe(true);
    expect(parseP2pMessageType('p2p.config.future_secret')).toEqual({
      kind: 'drop',
      diagnosticCode: 'unknown_p2p_message',
      reason: 'unknown_p2p_message',
    });
  });
});
