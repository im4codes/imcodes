import { P2P_CONFIG_MSG, type P2pConfigMsgType } from './p2p-config-events.js';

export const P2P_CAPABILITY_FRESHNESS_TTL_MS = 30_000 as const;

export const P2P_REQUEST_ID_MAX_BYTES = 128 as const;
export const P2P_REQUEST_ID_ASCII_PATTERN = /^[\x21-\x7e]{1,128}$/;

export const P2P_BRIDGE_PENDING_REQUEST_TIMEOUT_MS = 30_000 as const;
export const P2P_BRIDGE_PENDING_REQUESTS_PER_SOCKET = 16 as const;
export const P2P_BRIDGE_PENDING_REQUESTS_GLOBAL = 512 as const;
export const P2P_BRIDGE_ERROR_CODES = {
  INVALID_REQUEST_ID: 'invalid_request_id',
  DUPLICATE_REQUEST_ID: 'duplicate_request_id',
  WRONG_PEER: 'p2p_wrong_peer',
  ROUTE_POLICY_ERROR: 'p2p_route_policy_error',
  PENDING_LIMIT_EXCEEDED: 'p2p_pending_limit_exceeded',
} as const;

export const P2P_MSG = {
  STATUS: 'p2p.status',
  STATUS_RESPONSE: 'p2p.status_response',
  LIST_DISCUSSIONS: 'p2p.list_discussions',
  LIST_DISCUSSIONS_RESPONSE: 'p2p.list_discussions_response',
  READ_DISCUSSION: 'p2p.read_discussion',
  READ_DISCUSSION_RESPONSE: 'p2p.read_discussion_response',
  RUN_START: 'p2p.run_start',
  RUN_STARTED: 'p2p.run_started',
  RUN_UPDATE: 'p2p.run_update',
  RUN_SAVE: 'p2p.run_save',
  RUN_COMPLETE: 'p2p.run_complete',
  RUN_ERROR: 'p2p.run_error',
  CANCEL: 'p2p.cancel',
  CANCEL_RESPONSE: 'p2p.cancel_response',
  CONFLICT: 'p2p.conflict',
  DAEMON_HELLO: 'daemon.hello',
} as const;

export type P2pProtocolCategory = 'discussion' | 'config';

export type P2pMessageType =
  | (typeof P2P_MSG)[keyof typeof P2P_MSG]
  | P2pConfigMsgType;

export type P2pIngressPeer = 'browser' | 'daemon';
export type P2pServerHandling =
  | 'forward_to_daemon'
  | 'singlecast_response'
  | 'broadcast_to_browsers'
  | 'persist_run_and_broadcast'
  | 'cache_daemon_capabilities';
export type P2pBrowserDelivery = 'none' | 'singlecast' | 'broadcast';

export interface P2pMessageDescriptor {
  type: P2pMessageType;
  category: P2pProtocolCategory;
  direction: 'browser_to_server' | 'server_to_browser' | 'daemon_to_server' | 'server_to_daemon' | 'bidirectional';
  allowedIngress: readonly P2pIngressPeer[];
  serverHandling: P2pServerHandling;
  browserDelivery: P2pBrowserDelivery;
  responseTo?: P2pMessageType;
  expectedResponseType?: P2pMessageType;
  requestScoped: boolean;
  response: boolean;
  broadcastAllowed: boolean;
}

export const P2P_MESSAGE_REGISTRY: Record<P2pMessageType, P2pMessageDescriptor> = {
  [P2P_MSG.STATUS]: {
    type: P2P_MSG.STATUS,
    category: 'discussion',
    direction: 'browser_to_server',
    allowedIngress: ['browser'],
    serverHandling: 'forward_to_daemon',
    browserDelivery: 'none',
    expectedResponseType: P2P_MSG.STATUS_RESPONSE,
    requestScoped: true,
    response: false,
    broadcastAllowed: false,
  },
  [P2P_MSG.STATUS_RESPONSE]: {
    type: P2P_MSG.STATUS_RESPONSE,
    category: 'discussion',
    direction: 'server_to_browser',
    allowedIngress: ['daemon'],
    serverHandling: 'singlecast_response',
    browserDelivery: 'singlecast',
    responseTo: P2P_MSG.STATUS,
    requestScoped: true,
    response: true,
    broadcastAllowed: false,
  },
  [P2P_MSG.LIST_DISCUSSIONS]: {
    type: P2P_MSG.LIST_DISCUSSIONS,
    category: 'discussion',
    direction: 'browser_to_server',
    allowedIngress: ['browser'],
    serverHandling: 'forward_to_daemon',
    browserDelivery: 'none',
    expectedResponseType: P2P_MSG.LIST_DISCUSSIONS_RESPONSE,
    requestScoped: true,
    response: false,
    broadcastAllowed: false,
  },
  [P2P_MSG.LIST_DISCUSSIONS_RESPONSE]: {
    type: P2P_MSG.LIST_DISCUSSIONS_RESPONSE,
    category: 'discussion',
    direction: 'server_to_browser',
    allowedIngress: ['daemon'],
    serverHandling: 'singlecast_response',
    browserDelivery: 'singlecast',
    responseTo: P2P_MSG.LIST_DISCUSSIONS,
    requestScoped: true,
    response: true,
    broadcastAllowed: false,
  },
  [P2P_MSG.READ_DISCUSSION]: {
    type: P2P_MSG.READ_DISCUSSION,
    category: 'discussion',
    direction: 'browser_to_server',
    allowedIngress: ['browser'],
    serverHandling: 'forward_to_daemon',
    browserDelivery: 'none',
    expectedResponseType: P2P_MSG.READ_DISCUSSION_RESPONSE,
    requestScoped: true,
    response: false,
    broadcastAllowed: false,
  },
  [P2P_MSG.READ_DISCUSSION_RESPONSE]: {
    type: P2P_MSG.READ_DISCUSSION_RESPONSE,
    category: 'discussion',
    direction: 'server_to_browser',
    allowedIngress: ['daemon'],
    serverHandling: 'singlecast_response',
    browserDelivery: 'singlecast',
    responseTo: P2P_MSG.READ_DISCUSSION,
    requestScoped: true,
    response: true,
    broadcastAllowed: false,
  },
  [P2P_MSG.RUN_START]: {
    type: P2P_MSG.RUN_START,
    category: 'discussion',
    direction: 'browser_to_server',
    allowedIngress: ['browser'],
    serverHandling: 'forward_to_daemon',
    browserDelivery: 'none',
    requestScoped: false,
    response: false,
    broadcastAllowed: false,
  },
  [P2P_MSG.RUN_STARTED]: {
    type: P2P_MSG.RUN_STARTED,
    category: 'discussion',
    direction: 'server_to_browser',
    allowedIngress: ['daemon'],
    serverHandling: 'broadcast_to_browsers',
    browserDelivery: 'broadcast',
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_MSG.RUN_UPDATE]: {
    type: P2P_MSG.RUN_UPDATE,
    category: 'discussion',
    direction: 'daemon_to_server',
    allowedIngress: ['daemon'],
    serverHandling: 'persist_run_and_broadcast',
    browserDelivery: 'broadcast',
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_MSG.RUN_SAVE]: {
    type: P2P_MSG.RUN_SAVE,
    category: 'discussion',
    direction: 'daemon_to_server',
    allowedIngress: ['daemon'],
    serverHandling: 'persist_run_and_broadcast',
    browserDelivery: 'broadcast',
    expectedResponseType: P2P_MSG.RUN_UPDATE,
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_MSG.RUN_COMPLETE]: {
    type: P2P_MSG.RUN_COMPLETE,
    category: 'discussion',
    direction: 'daemon_to_server',
    allowedIngress: ['daemon'],
    serverHandling: 'persist_run_and_broadcast',
    browserDelivery: 'broadcast',
    expectedResponseType: P2P_MSG.RUN_UPDATE,
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_MSG.RUN_ERROR]: {
    type: P2P_MSG.RUN_ERROR,
    category: 'discussion',
    direction: 'daemon_to_server',
    allowedIngress: ['daemon'],
    serverHandling: 'persist_run_and_broadcast',
    browserDelivery: 'broadcast',
    expectedResponseType: P2P_MSG.RUN_UPDATE,
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_MSG.CANCEL]: {
    type: P2P_MSG.CANCEL,
    category: 'discussion',
    direction: 'browser_to_server',
    allowedIngress: ['browser'],
    serverHandling: 'forward_to_daemon',
    browserDelivery: 'none',
    requestScoped: false,
    response: false,
    broadcastAllowed: false,
  },
  [P2P_MSG.CANCEL_RESPONSE]: {
    type: P2P_MSG.CANCEL_RESPONSE,
    category: 'discussion',
    direction: 'server_to_browser',
    allowedIngress: ['daemon'],
    serverHandling: 'broadcast_to_browsers',
    browserDelivery: 'broadcast',
    responseTo: P2P_MSG.CANCEL,
    requestScoped: false,
    response: true,
    broadcastAllowed: true,
  },
  [P2P_MSG.CONFLICT]: {
    type: P2P_MSG.CONFLICT,
    category: 'discussion',
    direction: 'daemon_to_server',
    allowedIngress: ['daemon'],
    serverHandling: 'broadcast_to_browsers',
    browserDelivery: 'broadcast',
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_MSG.DAEMON_HELLO]: {
    type: P2P_MSG.DAEMON_HELLO,
    category: 'discussion',
    direction: 'daemon_to_server',
    allowedIngress: ['daemon'],
    serverHandling: 'cache_daemon_capabilities',
    browserDelivery: 'broadcast',
    requestScoped: false,
    response: false,
    broadcastAllowed: true,
  },
  [P2P_CONFIG_MSG.SAVE]: {
    type: P2P_CONFIG_MSG.SAVE,
    category: 'config',
    direction: 'browser_to_server',
    allowedIngress: ['browser'],
    serverHandling: 'forward_to_daemon',
    browserDelivery: 'none',
    expectedResponseType: P2P_CONFIG_MSG.SAVE_RESPONSE,
    requestScoped: true,
    response: false,
    broadcastAllowed: false,
  },
  [P2P_CONFIG_MSG.SAVE_RESPONSE]: {
    type: P2P_CONFIG_MSG.SAVE_RESPONSE,
    category: 'config',
    direction: 'server_to_browser',
    allowedIngress: ['daemon'],
    serverHandling: 'singlecast_response',
    browserDelivery: 'singlecast',
    responseTo: P2P_CONFIG_MSG.SAVE,
    requestScoped: true,
    response: true,
    broadcastAllowed: false,
  },
};

export type P2pMessageParseResult =
  | { kind: 'known'; descriptor: P2pMessageDescriptor }
  | { kind: 'drop'; diagnosticCode: 'unknown_p2p_message'; reason: 'unknown_p2p_message' | 'not_p2p_message' };

export function parseP2pMessageType(type: unknown): P2pMessageParseResult {
  if (typeof type !== 'string') {
    return { kind: 'drop', diagnosticCode: 'unknown_p2p_message', reason: 'not_p2p_message' };
  }
  const descriptor = P2P_MESSAGE_REGISTRY[type as P2pMessageType];
  if (descriptor) return { kind: 'known', descriptor };
  if (type.startsWith('p2p.') || type.startsWith('p2p_workflow.')) {
    return { kind: 'drop', diagnosticCode: 'unknown_p2p_message', reason: 'unknown_p2p_message' };
  }
  return { kind: 'drop', diagnosticCode: 'unknown_p2p_message', reason: 'not_p2p_message' };
}

export function isP2pRequestId(value: unknown): value is string {
  return typeof value === 'string' && P2P_REQUEST_ID_ASCII_PATTERN.test(value) && value.length <= P2P_REQUEST_ID_MAX_BYTES;
}

export function requiresP2pRequestId(type: P2pMessageType): boolean {
  return P2P_MESSAGE_REGISTRY[type].requestScoped;
}
