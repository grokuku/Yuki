/**
 * Domaine `llm` — fournisseurs, modèles, politique d'outils, disponibilité.
 *
 * AUCUN import du SDK Pi ni de typebox : ce domaine ne connaît que des données
 * et de la logique pures, testables sans réseau.
 */

export {
  HEAVY_PROVIDER,
  LIGHT_PROVIDER,
  LLM_ENV,
  LLM_ENV_ALIAS,
  LLM_ENV_VISION,
  LLM_ROLES,
  PROVIDERS,
  VISION_PROVIDER,
  providerForRole,
  readEnvString,
  resolveProviders,
} from "./providers.js";
export type { LlmApi, LlmRole, ProviderSpec, RoleEnvNames } from "./providers.js";

export {
  buildModelsConfig,
  buildModelsConfigFrom,
  DEFAULT_EFFECTIVE_LLM_CONFIG,
  HEAVY_MODEL,
  HEAVY_THINKING_LEVEL_MAP,
  LIGHT_MODEL,
  MODELS,
  modelForRole,
  resolveModels,
  resolveModelsFrom,
  resolveProvidersFrom,
  resolveVisionFrom,
  VISION_MODEL,
  visionConfigured,
} from "./models.js";
export type {
  EffectiveLlmConfig,
  EffectiveLlmRole,
  EffectiveVisionConfig,
  ModelSpec,
  ModelsConfig,
  ThinkingLevelMap,
  ThinkingLevelName,
} from "./models.js";

export {
  AGENT_DIRECTORY_TOOLS,
  CONVERSATION_ARCHIVE_TOOLS,
  containsForbiddenTool,
  DELEGATE_TOOLS,
  EXECUTION_TOOLS,
  FILE_LIST_TOOLS,
  FILE_READ_TOOLS,
  FORBIDDEN_TOOLS,
  HERITAGE_TOOLS,
  LIBRARIAN_TOOLS,
  READ_ONLY_TOOLS,
  SECRET_DIRECTORY_TOOLS,
  SECRET_REQUEST_TOOLS,
  APPROVAL_REQUIRED_TOOLS,
  approvalRequiredTools,
  // ⚠️ OUTILS LONGS (lot 23) : la liste MESURÉE et le refus actionnable sont
  // publics — c'est ce qui permet de les verrouiller par test et de les exposer
  // au run de canal (`src/pi/sdk/long-tool-guard.ts`).
  LONG_RUNNING_TOOLS,
  longRunningTool,
  longToolInlineRefusal,
  REMOTE_AGENTS_TOOLS,
  REMOTE_ALWAYS_TOOLS,
  REMOTE_NEVER_TOOLS,
  REMOTE_SAFE_TOOLS,
  REMOTE_TOOL_GROUP_OF,
  REMOTE_TOOLS,
  remoteToolGroup,
  // ⚠️ CAPACITÉS D'UN BOT (lot 35h) : la table capacité → outils et l'intersection
  // sont publiques — c'est la SEULE règle qui décide de ce qu'un bot peut faire, et
  // les tests la vérifient exhaustivement (capacité × outil).
  OUTILS_DES_CAPACITES,
  // ⚠️ Lecture INVERSE de la table des capacités : elle sert aux messages de refus
  // (« le bot n'a pas la capacité … ») — publique depuis le lot 2 (outils MCP).
  capaciteDeLOutil,
  filtrerSelonCapacites,
  toolAllowlist,
  toolAllowlistForChat,
  TOOL_POLICY,
  // ⚠️ PRÉFIXES des outils MCP (lot 2) : publics, ce sont eux qui décident de ce
  // que la capacité `mcp` ouvre — `mcp_<serveur>_<outil>` (serveur exposé
  // directement) et `agent_mcp_<serveur>` (serveur en « agent dédié »).
  PREFIXE_OUTIL_MCP,
  PREFIXE_AGENT_MCP,
} from "./tool-policy.js";
export type {
  AgentDirectoryToolName,
  BuiltinToolName,
  ChatOriginMode,
  ChatToolPolicyOptions,
  ConversationArchiveToolName,
  CustomToolName,
  CustomToolNameFixe,
  McpToolName,
  DelegateToolName,
  ExecutionToolName,
  FileListToolName,
  HeritageToolName,
  LibrarianToolName,
  CapaciteOutils,
  LongRunningTool,
  RemoteToolGroup,
  SecretToolName,
  ToolAllowlistOptions,
  ToolPolicyEntry,
} from "./tool-policy.js";

export {
  evaluateMissingKeyPolicy,
  resolveAvailability,
  resolveLlmConfig,
} from "./availability.js";
export type {
  LlmAvailability,
  LlmConfig,
  LlmMissingKeyMode,
  LlmRoleState,
  LlmRoleStatus,
  MissingKeyDecision,
} from "./availability.js";

export {
  appendVoiceInstruction,
  avertirSiPromptLegerIncomplet,
  avertirSiPromptsASurveiller,
  NOM_HISTORIQUE_EN_DUR,
  promptNommeEnDur,
  type OriginesPrompts,
  type PromptsEffectifs,
  consigneEnvoiProgrammeAbsente,
  DELEGATION_INSTRUCTION,
  diagnostiquerPromptLeger,
  promptVide,
  DELEGATION_MARKER,
  HEAVY_NO_USER_MARKER,
  HEAVY_SECRET_MARKER,
  HEAVY_SYSTEM_PROMPT_FALLBACK,
  PERSONNALITE_FALLBACK,
  PROMPT_LIGHT_RESET_HINT,
  SCHEDULED_SEND_MARKER,
  SCHEDULED_SEND_REMINDER_MARKER,
  SECRET_REQUEST_MARKER,
  VOICE_SPEECH_INSTRUCTION,
} from "./prompts.js";

export {
  blocIdentite,
  blocOutils,
  blocPersonnalite,
  composerPromptSysteme,
  IDENTITY_TAG,
  PERSONALITY_TAG,
  personnaliteDejaDansPrompt,
  PHRASE_OUTIL_INCONNU,
  PHRASES_OUTILS,
  phraseOutil,
  TOOLS_TAG,
  type CompositionPromptSysteme,
  type RolePromptSysteme,
} from "./prompt-systeme.js";

export {
  promptDuTour,
  type PortPromptDuTour,
  type SourcesPromptDuTour,
} from "./prompt-du-tour.js";
