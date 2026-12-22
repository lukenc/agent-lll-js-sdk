export { Agent } from './agent.js'
export { defineTool, formatToolsForOpenAI, parseToolCalls, formatToolResult } from './tool.js'
export { SlidingWindowMemory, SummarizingMemory, TokenAwareMemory } from './memory.js'
export { RuntimeHistory } from './runtime-history.js'
export {
  SlidingWindowPolicy,
  TokenBudgetPolicy,
  SummaryPolicy,
  estimateMessageTokens,
} from './memory-policy.js'
export { resolveProviderUrl, registerProvider } from './providers.js'
export { IntentRecognizer, defaultIntentResult } from './intent-recognizer.js'
export {
  ToolFilter,
  BASE_TOOLS,
  INITIAL_BASE_TOOLS,
  registerBaseTool,
  unregisterBaseTool,
  setBaseTools,
  clearBaseTools,
  resetBaseTools,
  isBaseTool,
  getBaseTools,
} from './tool-filter.js'
export { KnowledgeBase, createKnowledgeEntry } from './knowledge-base.js'
export {
  ContextManager, defaultTokenBudget, estimateTokens,
  // token 计量：结构开销计价 + 信封指纹。
  // estimateMessageTokens 由 memory-policy 侧统一导出，此处不重复。
  estimateToolsTokens, headerFingerprint, ROLE_OVERHEAD, BLOCK_OVERHEAD,
} from './context-manager.js'
export { streamChat, syncChat, streamChatIter, LlmApiError, LlmStreamIncompleteError, withRetry, isRetryableError, computeRetryDelayMs } from './llm-client.js'
export {
  OPENAI_CHAT_COMPLETIONS_PROTOCOL,
  ANTHROPIC_MESSAGES_PROTOCOL,
  OPENAI_RESPONSES_PROTOCOL,
  DEFAULT_ANTHROPIC_VERSION,
  LLM_PROTOCOLS,
  LlmProtocolAdaptationError,
} from './protocols/index.js'
export { PlanAndExecuteStrategy, PlanStep, StepStatus, parsePlan } from './plan-and-execute.js'
export { TelemetryBus, newTraceId, newSpanId, childContext, extractUsage, utf8ByteLength } from './telemetry.js'
export {
  createMCPClient,
  registerTransport,
  MCP_Client,
  UnsupportedTransportError,
  MCPClosedError,
  MCPRequestError,
  MCPProtocolError,
  MCP_TOOL_METADATA_KEYS,
  attachMcpToolMetadata,
  describeMcpToolForModel,
  formatMcpToolSummary,
  readMcpToolMetadata,
  serializeMcpToolForBrowser,
  summarizeMcpOutputSchema,
  MCPAuthRequiredError,
  MCPConfigError,
  SUPPORTED_PROTOCOL_VERSIONS,
  MCP_ERROR_CODES,
  MCP_LOG_LEVELS,
  finishMcpAuth,
  MCPManager,
  MCP_RESOURCE_TOOL_NAMES,
  parseMcpConfig,
  expandVariables,
  createLlmSamplingHandler,
  createLoopbackOAuthCallback,
  createFileAuthStorage,
  createOAuthProvider,
  createMemoryAuthStorage,
  MCP_AUTH_STORAGE_KEYS,
  MCP_AUTH_KEY_PREFIX,
  assertMCPAuthStorage,
  createLocalStorageAuthStorage,
  createIndexedDBAuthStorage,
  createIpcAuthStorage,
  createSafeStorageAuthStorage,
  runMCPAuthStorageConformance,
  OAuthError,
  parseWWWAuthenticate,
  parseAuthorizationCallback,
} from './mcp/index.js'
export {
  createSkillRegistry,
  registerSkillProvider,
  createLocalSkillProvider,
  createHttpSkillProvider,
  SkillFilter,
  SkillLoadError,
  SkillParseError,
  SkillMaterializeError,
  SkillProviderError,
} from './skills/index.js'
export {
  createSubagentRuntime,
  registerAgentType,
  getAgentType,
  listAgentTypes,
  unregisterAgentType,
  resetAgentTypes,
  AGENT_TYPE_NAME_RE,
  INITIAL_AGENT_TYPES,
  registerA2ATransport,
  RESERVED_A2A_TRANSPORTS,
  SUBAGENT_TOOL_NAMES,
  SubagentError,
  AgentTypeError,
  AgentGraphError,
  A2AError,
  WorktreeIsolationError,
} from './agents/index.js'

// ---- Spill：工具输出限长 + 转存取回 ----
export {
  TextRetainer,
  ItemRetainer,
  describeOmitted,
  formatRetentionNotice,
} from './output-retention.js'
export {
  MemorySpillStore,
  createNodeSpillStore,
  createIndexedDBSpillStore,
  createDefaultSpillStore,
  encodeSegment,
  utf8Bytes,
  SpillError,
} from './spill/index.js'
export { createSpillPolicy, SPILL_READ_TOOL_NAME, SPILL_SEARCH_TOOL_NAME } from './spill/policy.js'

// ---- 多模态（图片输入）----
// 内部消息沿用 OpenAI content parts；无图时 content 仍是字符串。见 docs/design/multimodal.md。
export {
  imagePart,
  contentResult,
  isContentResult,
  contentText,
  UnsupportedContentError,
  InvalidContentError,
} from './content/index.js'

// 上下文控制：窗口注册表与预算推导
export {
  registerModel,
  registerModels,
  unregisterModel,
  getModelInfo,
  setDefaultContextWindow,
  getDefaultContextWindow,
} from './model-registry.js'
export { resolveContextConfig, estimatePressure } from './context-window.js'

// 思考型模型：思考字段各家名字不同（reasoning_content / reasoning），读 memory 时经 reasoningText 取文本。
export { reasoningText, REASONING_FIELDS } from './reasoning.js'
