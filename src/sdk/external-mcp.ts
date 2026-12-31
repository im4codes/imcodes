/**
 * Public External MCP v1 registration, provider server, and standard MCP bridge SDK exports.
 *
 * Works identically on both remote controlled nodes (`imcodes-edge`) and local FULL daemons.
 */
export {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_DEFAULT_TIMEOUT_MS,
  EXTERNAL_MCP_ENV_DIR_OVERRIDE,
  EXTERNAL_MCP_LOCAL_METHOD,
  EXTERNAL_MCP_MAX_ALIASES_PER_GROUP,
  EXTERNAL_MCP_MAX_CATALOG_BYTES,
  EXTERNAL_MCP_MAX_CONCURRENT_INVOKES,
  EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES,
  EXTERNAL_MCP_MAX_REGISTRATION_BYTES,
  EXTERNAL_MCP_MAX_REQUEST_BYTES,
  EXTERNAL_MCP_MAX_RESPONSE_BYTES,
  EXTERNAL_MCP_MAX_SOURCES_PER_NODE,
  EXTERNAL_MCP_MAX_TIMEOUT_MS,
  EXTERNAL_MCP_MAX_TOOLS_PER_NODE,
  EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE,
  EXTERNAL_MCP_MIN_TIMEOUT_MS,
  EXTERNAL_MCP_PIPE_PREFIX,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_REGISTRATIONS_SUBDIR,
  EXTERNAL_MCP_SUBDIR_PARTS,
  EXTERNAL_MCP_TRANSPORT,
  normalizeDiscoveryDirPath,
  normalizeExternalMcpInputSchema,
  normalizeExternalMcpToolName,
  redactExternalMcpRegistration,
  resolveExternalMcpDescriptorPath,
  resolveExternalMcpDir,
  resolveExternalMcpDirFromInputs,
  resolveExternalMcpEndpoint,
  resolveExternalMcpRegistrationPath,
  resolveExternalMcpRegistrationsDir,
  validateExternalMcpDescriptor,
  validateExternalMcpRegistration,
  type ExternalMcpAccessClass,
  type ExternalMcpDescriptor,
  type ExternalMcpGroupMeta,
  type ExternalMcpHttpTransportConfig,
  type ExternalMcpLocalMethod,
  type ExternalMcpLocalRpcRequest,
  type ExternalMcpLocalRpcResponse,
  type ExternalMcpRedactedRegistration,
  type ExternalMcpRegistration,
  type ExternalMcpStdioTransportConfig,
  type ExternalMcpToolEntry,
  type ExternalMcpTransportConfig,
  type ExternalMcpTransportKind,
  type ExternalMcpValidationResult,
  type ResolveExternalMcpDirOptions,
} from '../../shared/external-mcp.js';

export {
  createExternalMcpProvider,
  type ExternalMcpProviderHandle,
  type ExternalMcpProviderOptions,
  type ExternalMcpProviderToolDefinition,
  type ExternalMcpToolCallContext,
  type ExternalMcpToolHandler,
} from '../external-mcp/provider-server.js';

export {
  createBridgeFromRegistration,
  createStandardMcpExternalBridge,
  type StandardMcpExternalBridgeHandle,
  type StandardMcpExternalBridgeOptions,
} from '../external-mcp/standard-mcp-bridge.js';

export {
  inspectLocalExternalMcpProviders,
  listExternalMcpRegistrations,
  registerExternalMcp,
  unregisterExternalMcp,
  type DiscoveredLocalProviderStatus,
  type ExternalMcpRegistryOptions,
} from '../external-mcp/registry.js';
